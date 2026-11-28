/**
 * Bidirectional format conversion between OpenAI, Anthropic, and OpenAI
 * Responses APIs, plus the Gemini generateContent outbound section at the end
 * of the file (task 11-06-gemini-outbound-format): Gemini is a TARGET format
 * of the chat hub, never an inbound one — `openaiToGeminiRequest`,
 * `geminiToOpenaiResponse` and `createGeminiToOpenaiStreamTransform` are the
 * single-hop primitives, the responses / anthropic diagonals compose them
 * through the chat hub. The thought-signature carrier codec, collection,
 * replay and dummy fallback they rely on live in `gemini-thought-signature.ts`.
 */

import { extractReasoningEffort } from "../utils/reasoning";
import {
	applyThoughtSignatures,
	collectGeminiThoughtSignatures,
	decodeThoughtSignatureCarrier,
	encodeThoughtSignatureCarrier,
	type GeminiThoughtSignature,
	geminiToolCallId,
	injectDummyThoughtSignatures,
	readThoughtSignatureToken,
} from "./gemini-thought-signature";

type OpenAIMessage = {
	role: string;
	content:
		| string
		| Array<{ type: string; text?: string; [k: string]: unknown }>;
	/**
	 * Two-hop carrier for Gemini thought signatures (design D13). Only ever set
	 * by anthropicToGeminiRequest between its two hops and read by
	 * openaiToGeminiRequest; it never leaves the gateway and is never
	 * serialized to a client.
	 */
	thought_signature?: string;
	[k: string]: unknown;
};

type OpenAIChatRequest = {
	model?: string;
	messages?: OpenAIMessage[];
	stream?: boolean;
	max_tokens?: number;
	temperature?: number;
	top_p?: number;
	stop?: string | string[];
	[k: string]: unknown;
};

type AnthropicContentBlock = {
	type: string;
	text?: string;
	[k: string]: unknown;
};

type AnthropicMessage = {
	role: string;
	content: string | AnthropicContentBlock[];
};

type AnthropicRequest = {
	model?: string;
	messages?: AnthropicMessage[];
	system?: string | Array<{ type: string; text: string }>;
	max_tokens?: number;
	stream?: boolean;
	temperature?: number;
	top_p?: number;
	stop_sequences?: string[];
	[k: string]: unknown;
};

type ResponsesRequest = {
	model?: string;
	input?: Array<Record<string, unknown>>;
	instructions?: string;
	max_output_tokens?: number;
	temperature?: number;
	top_p?: number;
	stream?: boolean;
	parallel_tool_calls?: boolean;
	user?: string;
	tools?: Array<Record<string, unknown>>;
	tool_choice?: unknown;
	text?: { format: Record<string, unknown> };
	reasoning?: { effort: string };
	[k: string]: unknown;
};

type ResponsesOutputItem = {
	type?: string;
	id?: string;
	call_id?: string;
	name?: string;
	arguments?: string;
	content?: Array<Record<string, unknown>>;
	[k: string]: unknown;
};

type ResponsesResponseBody = {
	id?: string;
	model?: string;
	created_at?: number;
	status?: string;
	output?: ResponsesOutputItem[];
	incomplete_details?: { reason?: string } | null;
	usage?: Record<string, unknown>;
	[k: string]: unknown;
};

// --- Request converters ---

// Thinking budget ratio per reasoning effort level (OpenRouter-style public
// convention, research §2), applied against max_tokens and then clamped.
const EFFORT_BUDGET_RATIOS: Record<string, number> = {
	minimal: 0.1,
	low: 0.2,
	medium: 0.5,
	high: 0.8,
	xhigh: 0.95,
	max: 0.95,
};

// Client-provided thinking objects pass through only for these documented
// types; anything else falls back to effort mapping (invalid passthrough
// payloads surface as transparent upstream 400s, never silent rewrites).
const VALID_THINKING_TYPES = new Set(["enabled", "adaptive", "disabled"]);

// Anthropic image sources accept base64 data only for these media types.
const SUPPORTED_IMAGE_MEDIA_TYPES = new Set([
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
]);

/**
 * Clamps a thinking budget into Anthropic's constraints (>= 1024 and <
 * max_tokens). When the client-provided max_tokens is too small for both to
 * hold, the strict upper bound wins — max_tokens is never rewritten upward and
 * the request is left for upstream semantics to judge.
 */
function clampThinkingBudget(budget: number, maxTokens: number): number {
	return Math.min(Math.max(budget, 1024), maxTokens - 1);
}

/**
 * Maps a reasoning effort value to an Anthropic thinking budget, or null when
 * no thinking field should be sent: "none" explicitly disables reasoning,
 * unknown strings are dropped, numeric values count as explicit budgets.
 */
function resolveThinkingBudget(
	effort: string | number | null,
	maxTokens: number,
): number | null {
	if (typeof effort === "number") {
		return clampThinkingBudget(Math.floor(effort), maxTokens);
	}
	if (effort === null || effort === "none") {
		return null;
	}
	const ratio = EFFORT_BUDGET_RATIOS[effort];
	if (ratio === undefined) {
		return null;
	}
	return clampThinkingBudget(Math.floor(maxTokens * ratio), maxTokens);
}

/**
 * Parses a `data:<mime>;base64,<data>` URL into its media type and payload.
 */
function parseBase64DataUrl(
	value: string,
): { mediaType: string; data: string } | null {
	const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(value);
	if (!match) {
		return null;
	}
	return { mediaType: match[1] ?? "", data: match[2] ?? "" };
}

/**
 * Converts a chat user message content (string or part array) into Anthropic
 * content. Unusable parts are dropped with a warning (design D7) instead of
 * failing the whole request; a fully-dropped array falls back to an empty text
 * block so Anthropic never receives an empty content array.
 */
function convertUserContentToAnthropic(
	content: OpenAIMessage["content"],
): string | AnthropicContentBlock[] {
	if (typeof content === "string") {
		return content;
	}
	const blocks: AnthropicContentBlock[] = [];
	for (const part of Array.isArray(content) ? content : []) {
		const block = convertContentPartToAnthropic(part);
		if (block) {
			blocks.push(block);
		}
	}
	if (blocks.length === 0) {
		blocks.push({ type: "text", text: "" });
	}
	return blocks;
}

function convertContentPartToAnthropic(
	part: { type: string; text?: string; [k: string]: unknown } | undefined,
): AnthropicContentBlock | null {
	if (!part || typeof part !== "object") {
		return null;
	}
	switch (part.type) {
		case "text":
			// Non-string text degrades to an empty string instead of dropping the block
			return {
				type: "text",
				text: typeof part.text === "string" ? part.text : "",
			};
		case "image_url":
			return convertImageUrlPartToAnthropic(part);
		case "file":
			return convertFilePartToAnthropic(part);
		case "input_audio":
			// Anthropic has no audio input (research §3)
			console.warn("[format-converter] dropped unsupported content part", {
				partType: "input_audio",
				reason: "anthropic_has_no_audio_input",
			});
			return null;
		default:
			console.warn("[format-converter] dropped unknown content part", {
				partType: String(part.type),
			});
			return null;
	}
}

function convertImageUrlPartToAnthropic(
	part: Record<string, unknown>,
): AnthropicContentBlock | null {
	const imageUrl = part.image_url;
	const url =
		typeof imageUrl === "string"
			? imageUrl
			: ((imageUrl as Record<string, unknown> | undefined)?.url as
					| string
					| undefined);
	if (typeof url !== "string" || !url) {
		console.warn("[format-converter] dropped unusable image_url part", {
			reason: "missing_url",
		});
		return null;
	}
	if (/^https?:\/\//i.test(url)) {
		return { type: "image", source: { type: "url", url } };
	}
	const dataUrl = parseBase64DataUrl(url);
	if (dataUrl && SUPPORTED_IMAGE_MEDIA_TYPES.has(dataUrl.mediaType)) {
		return {
			type: "image",
			source: {
				type: "base64",
				media_type: dataUrl.mediaType,
				data: dataUrl.data,
			},
		};
	}
	// data: URIs in a url source are not documented as supported (research §8)
	console.warn("[format-converter] dropped unusable image_url part", {
		reason: "unsupported_url_scheme_or_media_type",
	});
	return null;
}

function convertFilePartToAnthropic(
	part: Record<string, unknown>,
): AnthropicContentBlock | null {
	const file = part.file as Record<string, unknown> | undefined;
	const fileData =
		typeof file?.file_data === "string" ? file.file_data : undefined;
	const filename = typeof file?.filename === "string" ? file.filename : "";
	if (fileData) {
		const dataUrl = parseBase64DataUrl(fileData);
		if (dataUrl && dataUrl.mediaType === "application/pdf") {
			return {
				type: "document",
				source: {
					type: "base64",
					media_type: "application/pdf",
					data: dataUrl.data,
				},
			};
		}
		if (
			!fileData.startsWith("data:") &&
			filename.toLowerCase().endsWith(".pdf")
		) {
			return {
				type: "document",
				source: {
					type: "base64",
					media_type: "application/pdf",
					data: fileData,
				},
			};
		}
	}
	// Only base64 PDF documents are supported (research §3)
	console.warn("[format-converter] dropped unusable file part", {
		reason: "only_base64_pdf_is_supported",
	});
	return null;
}

/**
 * Converts an OpenAI chat completion request body to an Anthropic Messages request body.
 */
export function openaiToAnthropicRequest(
	body: OpenAIChatRequest,
): AnthropicRequest {
	const result: AnthropicRequest = {};
	if (body.model) {
		result.model = body.model;
	}
	if (body.stream !== undefined) {
		result.stream = body.stream;
	}
	// max_tokens is required by Anthropic; max_completion_tokens wins when both
	// are present (same priority as the responses direction). Default raised to
	// 8192 — 4096 starves reasoning models (research §2).
	const maxTokens =
		(body.max_completion_tokens as number | undefined) ??
		body.max_tokens ??
		8192;
	result.max_tokens = maxTokens;
	if (body.temperature !== undefined) {
		result.temperature = body.temperature;
	}
	if (body.top_p !== undefined) {
		result.top_p = body.top_p;
	}
	if (body.stop) {
		result.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
	}

	// Convert OpenAI tools to Anthropic tools format
	if (body.tools) {
		result.tools = (body.tools as Array<Record<string, unknown>>).map(
			(tool) => {
				const fn = ((tool as Record<string, unknown>).function ??
					tool) as Record<string, unknown>;
				return {
					name: fn.name as string,
					description: (fn.description as string) ?? "",
					input_schema: (fn.parameters as Record<string, unknown>) ?? {
						type: "object",
					},
				};
			},
		);
	}

	// Convert tool_choice
	if (body.tool_choice) {
		if (body.tool_choice === "auto") {
			result.tool_choice = { type: "auto" };
		} else if (body.tool_choice === "required") {
			result.tool_choice = { type: "any" };
		} else if (body.tool_choice === "none") {
			// Native "none" value (2025+): tools stay declared, calls are forbidden
			result.tool_choice = { type: "none" };
		} else if (typeof body.tool_choice === "object") {
			const tc = body.tool_choice as Record<string, unknown>;
			const fn = tc.function as Record<string, unknown> | undefined;
			if (fn?.name) {
				result.tool_choice = { type: "tool", name: fn.name };
			}
		}
	}

	// thinking (FR1): a client-provided Anthropic-style thinking object passes
	// through with minimal validation (escape hatch covering adaptive and
	// explicit budgets); otherwise reasoning effort maps onto
	// {type:"enabled", budget_tokens}. "none" sends no thinking field at all.
	const clientThinking = body.thinking as Record<string, unknown> | undefined;
	if (
		clientThinking &&
		typeof clientThinking === "object" &&
		typeof clientThinking.type === "string" &&
		VALID_THINKING_TYPES.has(clientThinking.type)
	) {
		result.thinking = clientThinking;
	} else {
		const budget = resolveThinkingBudget(
			extractReasoningEffort(body),
			maxTokens,
		);
		if (budget !== null) {
			result.thinking = { type: "enabled", budget_tokens: budget };
		}
	}
	// Thinking requests must not carry sampling params (design D5): older model
	// generations reject temperature/top_p together with thinking and newer ones
	// reject non-default sampling outright — stripping is the common safe set.
	if (result.thinking !== undefined) {
		delete result.temperature;
		delete result.top_p;
	}

	const systemParts: string[] = [];
	const rawMessages: Array<{
		role: string;
		content: string | AnthropicContentBlock[];
	}> = [];

	for (const msg of body.messages ?? []) {
		if (msg.role === "system" || msg.role === "developer") {
			const text =
				typeof msg.content === "string"
					? msg.content
					: (msg.content as Array<{ text?: string }>)
							.map((c) => c.text ?? "")
							.join("\n");
			systemParts.push(text);
		} else if (msg.role === "assistant") {
			const contentBlocks: AnthropicContentBlock[] = [];
			if (typeof msg.content === "string") {
				if (msg.content) {
					contentBlocks.push({ type: "text", text: msg.content });
				}
			} else if (Array.isArray(msg.content)) {
				contentBlocks.push(...(msg.content as AnthropicContentBlock[]));
			}
			// Convert tool_calls to tool_use content blocks
			const toolCalls = msg.tool_calls as
				| Array<Record<string, unknown>>
				| undefined;
			if (toolCalls) {
				for (const tc of toolCalls) {
					const fn = tc.function as Record<string, unknown> | undefined;
					let input: unknown = {};
					if (fn?.arguments) {
						try {
							input = JSON.parse(fn.arguments as string);
						} catch {
							input = {};
						}
					}
					contentBlocks.push({
						type: "tool_use",
						id: (tc.id as string) ?? `toolu_${crypto.randomUUID()}`,
						name: (fn?.name as string) ?? "",
						input,
					});
				}
			}
			rawMessages.push({
				role: "assistant",
				content:
					contentBlocks.length === 1 && contentBlocks[0].type === "text"
						? (contentBlocks[0].text ?? "")
						: contentBlocks,
			});
		} else if (msg.role === "tool") {
			// Tool result → user message with tool_result block; array content
			// contributes its text parts joined together (was silently emptied)
			const toolCallId = msg.tool_call_id as string | undefined;
			const contentText =
				typeof msg.content === "string"
					? msg.content
					: Array.isArray(msg.content)
						? (msg.content as Array<{ text?: string }>)
								.map((c) => (typeof c?.text === "string" ? c.text : ""))
								.join("")
						: "";
			rawMessages.push({
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: toolCallId ?? "",
						content: contentText,
					},
				],
			});
		} else {
			// user (and any other role): convert multimodal parts conservatively —
			// unusable parts are dropped with a warning instead of a 400 (design D7)
			rawMessages.push({
				role: "user",
				content: convertUserContentToAnthropic(msg.content),
			});
		}
	}

	if (systemParts.length > 0) {
		result.system = systemParts.join("\n\n");
	}

	// Merge consecutive same-role messages (required by Anthropic API)
	const messages: AnthropicMessage[] = [];
	for (const msg of rawMessages) {
		const last = messages[messages.length - 1];
		if (last && last.role === msg.role) {
			const lastContent =
				typeof last.content === "string"
					? [{ type: "text", text: last.content } as AnthropicContentBlock]
					: last.content;
			const curContent =
				typeof msg.content === "string"
					? [{ type: "text", text: msg.content } as AnthropicContentBlock]
					: msg.content;
			last.content = [...lastContent, ...curContent];
		} else {
			messages.push({ ...msg });
		}
	}

	result.messages = messages;
	return result;
}

/**
 * Converts an Anthropic Messages request body to an OpenAI chat completion request body.
 */
export function anthropicToOpenaiRequest(
	body: AnthropicRequest,
): OpenAIChatRequest {
	const result: OpenAIChatRequest = {};
	if (body.model) {
		result.model = body.model;
	}
	if (body.stream !== undefined) {
		result.stream = body.stream;
	}
	if (body.max_tokens !== undefined) {
		result.max_tokens = body.max_tokens;
	}
	if (body.temperature !== undefined) {
		result.temperature = body.temperature;
	}
	if (body.top_p !== undefined) {
		result.top_p = body.top_p;
	}
	if (body.stop_sequences) {
		result.stop = body.stop_sequences;
	}

	// Convert Anthropic tools to OpenAI tools format
	if (body.tools) {
		result.tools = (body.tools as Array<Record<string, unknown>>).map(
			(tool) => ({
				type: "function" as const,
				function: {
					name: tool.name as string,
					description: (tool.description as string) ?? "",
					parameters: (tool.input_schema as Record<string, unknown>) ?? {},
				},
			}),
		);
	}

	// Convert tool_choice
	if (body.tool_choice) {
		const tc = body.tool_choice as Record<string, unknown>;
		if (tc.type === "auto") {
			result.tool_choice = "auto";
		} else if (tc.type === "any") {
			result.tool_choice = "required";
		} else if (tc.type === "tool") {
			result.tool_choice = {
				type: "function",
				function: { name: tc.name as string },
			};
		}
	}

	const messages: OpenAIMessage[] = [];

	if (body.system) {
		const systemText =
			typeof body.system === "string"
				? body.system
				: body.system.map((s) => s.text).join("\n\n");
		messages.push({ role: "system", content: systemText });
	}

	for (const msg of body.messages ?? []) {
		if (msg.role === "assistant") {
			if (typeof msg.content === "string") {
				messages.push({ role: "assistant", content: msg.content });
			} else {
				const blocks = msg.content as AnthropicContentBlock[];
				const textParts: string[] = [];
				const toolCalls: Array<Record<string, unknown>> = [];
				for (const block of blocks) {
					if (block.type === "text") {
						textParts.push(block.text ?? "");
					} else if (block.type === "tool_use") {
						toolCalls.push({
							id: block.id as string,
							type: "function",
							function: {
								name: block.name as string,
								arguments:
									typeof block.input === "string"
										? block.input
										: JSON.stringify(block.input ?? {}),
							},
						});
					}
					// Skip thinking blocks and other unknown types
				}
				const assistantMsg: OpenAIMessage = {
					role: "assistant",
					content: textParts.join("") || "",
				};
				if (toolCalls.length > 0) {
					assistantMsg.tool_calls = toolCalls;
				}
				messages.push(assistantMsg);
			}
		} else if (msg.role === "user") {
			if (typeof msg.content === "string") {
				messages.push({ role: "user", content: msg.content });
			} else {
				const blocks = msg.content as AnthropicContentBlock[];
				const toolResults: AnthropicContentBlock[] = [];
				const otherBlocks: AnthropicContentBlock[] = [];
				for (const block of blocks) {
					if (block.type === "tool_result") {
						toolResults.push(block);
					} else {
						otherBlocks.push(block);
					}
				}
				// Non-tool content as user message
				if (otherBlocks.length > 0) {
					const textContent = otherBlocks
						.filter((b) => b.type === "text")
						.map((b) => b.text ?? "")
						.join("");
					if (textContent) {
						messages.push({ role: "user", content: textContent });
					}
				}
				// Each tool_result becomes a separate tool message
				for (const tr of toolResults) {
					let trContent: string;
					if (typeof tr.content === "string") {
						trContent = tr.content;
					} else if (Array.isArray(tr.content)) {
						trContent = (tr.content as Array<Record<string, unknown>>)
							.map((b) => (b.type === "text" ? ((b.text as string) ?? "") : ""))
							.join("");
					} else {
						trContent = "";
					}
					messages.push({
						role: "tool",
						tool_call_id: tr.tool_use_id as string,
						content: trContent,
					});
				}
			}
		} else {
			// Other roles pass through
			const content =
				typeof msg.content === "string"
					? msg.content
					: (msg.content as AnthropicContentBlock[])
							.map((block) => (block.type === "text" ? (block.text ?? "") : ""))
							.join("");
			messages.push({ role: msg.role, content });
		}
	}

	result.messages = messages;
	return result;
}

// --- Response converters ---

/**
 * Maps an Anthropic stop_reason to an OpenAI finish_reason. Shared by both
 * conversion directions' call sites (the anthropic→chat response/stream path
 * and tests); the full seven-value enum is covered (research §5).
 */
export function mapStopReason(stopReason: string | null | undefined): string {
	if (!stopReason) return "stop";
	switch (stopReason) {
		case "end_turn":
		case "stop_sequence":
		case "pause_turn":
			return "stop";
		case "max_tokens":
		case "model_context_window_exceeded":
			return "length";
		case "tool_use":
			return "tool_calls";
		case "refusal":
			return "content_filter";
		default:
			return "stop";
	}
}

/**
 * Maps an OpenAI finish_reason to an Anthropic stop_reason. Shared by both
 * conversion directions' call sites (the chat→anthropic response/stream path
 * and tests).
 */
export function mapFinishReason(
	finishReason: string | null | undefined,
): string {
	if (!finishReason) return "end_turn";
	switch (finishReason) {
		case "stop":
			return "end_turn";
		case "length":
			return "max_tokens";
		case "tool_calls":
			return "tool_use";
		case "content_filter":
			return "refusal";
		default:
			return "end_turn";
	}
}

/**
 * Reads the thinking token count out of Anthropic's
 * `usage.output_tokens_details.thinking_tokens`, when present as a number.
 */
function readThinkingTokens(
	usage: Record<string, unknown> | undefined,
): number | undefined {
	const value = (
		usage?.output_tokens_details as Record<string, unknown> | undefined
	)?.thinking_tokens;
	return typeof value === "number" ? value : undefined;
}

/**
 * Converts Anthropic usage into OpenAI usage semantics (design D6): Anthropic
 * `input_tokens` excludes cached tokens while OpenAI `prompt_tokens` is the
 * total, so the cache_read/cache_creation counters are folded back in.
 */
function anthropicUsageToChat(
	inputTokens: number,
	cacheReadTokens: number,
	cacheCreationTokens: number,
	outputTokens: number,
	thinkingTokens?: number,
): Record<string, unknown> {
	const promptTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
	const result: Record<string, unknown> = {
		prompt_tokens: promptTokens,
		completion_tokens: outputTokens,
		total_tokens: promptTokens + outputTokens,
	};
	if (cacheReadTokens > 0) {
		result.prompt_tokens_details = { cached_tokens: cacheReadTokens };
	}
	if (thinkingTokens !== undefined) {
		result.completion_tokens_details = { reasoning_tokens: thinkingTokens };
	}
	return result;
}

/**
 * Converts an Anthropic Messages API response to an OpenAI chat completion response.
 */
export function anthropicToOpenaiResponse(
	anthropicBody: Record<string, unknown>,
): Record<string, unknown> {
	const content = anthropicBody.content as AnthropicContentBlock[] | undefined;
	const textParts = (content ?? [])
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "");
	const text = textParts.join("");

	// Convert tool_use content blocks to OpenAI tool_calls
	const toolUseBlocks = (content ?? []).filter((b) => b.type === "tool_use");
	const toolCalls =
		toolUseBlocks.length > 0
			? toolUseBlocks.map((b) => ({
					id: (b.id as string) ?? `call_${crypto.randomUUID()}`,
					type: "function" as const,
					function: {
						name: (b.name as string) ?? "",
						arguments:
							typeof b.input === "string"
								? b.input
								: JSON.stringify(b.input ?? {}),
					},
				}))
			: undefined;

	const usage = anthropicBody.usage as Record<string, unknown> | undefined;

	const message: Record<string, unknown> = {
		role: "assistant",
		content: text || null,
	};
	// Thinking blocks surface as reasoning_content (design D3, DeepSeek-style
	// convention), each block's payload being its `thinking` field (`text` as a
	// fallback for compat endpoints). redacted_thinking is never echoed back.
	const reasoningContent = (content ?? [])
		.filter((b) => b.type === "thinking")
		.map((b) => (b.thinking as string) ?? b.text ?? "")
		.filter((t) => t.length > 0)
		.join("\n\n");
	if (reasoningContent) {
		message.reasoning_content = reasoningContent;
	}
	if (toolCalls) {
		message.tool_calls = toolCalls;
	}

	return {
		id: `chatcmpl-${(anthropicBody.id as string) ?? crypto.randomUUID()}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: anthropicBody.model as string,
		choices: [
			{
				index: 0,
				message,
				finish_reason: mapStopReason(
					anthropicBody.stop_reason as string | undefined,
				),
			},
		],
		usage: usage
			? anthropicUsageToChat(
					(usage.input_tokens as number) ?? 0,
					(usage.cache_read_input_tokens as number) ?? 0,
					(usage.cache_creation_input_tokens as number) ?? 0,
					(usage.output_tokens as number) ?? 0,
					readThinkingTokens(usage),
				)
			: undefined,
	};
}

/**
 * Converts an OpenAI chat completion response to an Anthropic Messages API response.
 */
export function openaiToAnthropicResponse(
	openaiBody: Record<string, unknown>,
): Record<string, unknown> {
	const choices = openaiBody.choices as
		| Array<Record<string, unknown>>
		| undefined;
	const firstChoice = choices?.[0];
	const message = firstChoice?.message as Record<string, unknown> | undefined;
	const contentText = (message?.content as string) ?? "";
	const toolCalls = message?.tool_calls as
		| Array<Record<string, unknown>>
		| undefined;
	const usage = openaiBody.usage as Record<string, unknown> | undefined;

	const contentBlocks: AnthropicContentBlock[] = [];
	if (contentText) {
		contentBlocks.push({ type: "text", text: contentText });
	}
	if (toolCalls && toolCalls.length > 0) {
		for (const tc of toolCalls) {
			const fn = tc.function as Record<string, unknown> | undefined;
			let input: unknown = {};
			if (fn?.arguments) {
				try {
					input = JSON.parse(fn.arguments as string);
				} catch {
					input = {};
				}
			}
			contentBlocks.push({
				type: "tool_use",
				id: (tc.id as string) ?? `toolu_${crypto.randomUUID()}`,
				name: (fn?.name as string) ?? "",
				input,
			});
		}
	}
	if (contentBlocks.length === 0) {
		contentBlocks.push({ type: "text", text: "" });
	}

	let stopReason = mapFinishReason(
		firstChoice?.finish_reason as string | undefined,
	);
	if (toolCalls && toolCalls.length > 0) {
		stopReason = "tool_use";
	}

	return {
		id:
			((openaiBody.id as string) ?? "").replace("chatcmpl-", "msg_") ||
			`msg_${crypto.randomUUID()}`,
		type: "message",
		role: "assistant",
		model: openaiBody.model as string,
		content: contentBlocks,
		stop_reason: stopReason,
		usage: usage
			? {
					input_tokens: (usage.prompt_tokens as number) ?? 0,
					output_tokens: (usage.completion_tokens as number) ?? 0,
				}
			: { input_tokens: 0, output_tokens: 0 },
	};
}

// --- Stream converters ---

// Input-side usage cached from message_start and merged into the single
// terminal usage chunk (design D6). Anthropic input_tokens excludes cached
// tokens, so all three counters must be carried.
type AnthropicStartUsage = {
	inputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
};

/**
 * Creates a TransformStream that converts Anthropic SSE events to OpenAI SSE chunks.
 */
export function createAnthropicToOpenaiStreamTransform(): TransformStream<
	Uint8Array,
	Uint8Array
> {
	let buffer = "";
	let currentEventType = "";
	let messageId = "";
	let model = "";
	let toolCallIndex = -1;
	let startUsage: AnthropicStartUsage = {
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
	};
	let streamFinished = false;
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	return new TransformStream({
		transform(chunk, controller) {
			buffer += decoder.decode(chunk, { stream: true });
			let newlineIndex = buffer.indexOf("\n");

			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);

				if (line.startsWith("event:")) {
					currentEventType = line.slice(6).trim();
				} else if (line.startsWith("data:")) {
					const payload = line.slice(5).trim();
					if (!payload) {
						newlineIndex = buffer.indexOf("\n");
						continue;
					}

					try {
						const data = JSON.parse(payload);

						if (data.type === "message_start" && data.message) {
							messageId = data.message.id ?? messageId;
							model = data.message.model ?? model;
							const msgUsage = data.message.usage as
								| Record<string, unknown>
								| undefined;
							if (msgUsage) {
								startUsage = {
									inputTokens: (msgUsage.input_tokens as number) ?? 0,
									cacheReadTokens:
										(msgUsage.cache_read_input_tokens as number) ?? 0,
									cacheCreationTokens:
										(msgUsage.cache_creation_input_tokens as number) ?? 0,
								};
							}
						}

						// In-stream upstream error → one terminal chunk + warn (design D8).
						// The stream is already 200 and OpenAI SSE has no error event type,
						// so a terminal chunk is the only way not to leave the client
						// hanging; afterwards only [DONE] (from a trailing message_stop)
						// may still be emitted.
						if (data.type === "error" || currentEventType === "error") {
							const err = data.error as Record<string, unknown> | undefined;
							console.warn("[format-converter] upstream stream error", {
								error_type:
									typeof err?.type === "string"
										? err.type
										: String(data.type ?? "unknown"),
								error_message:
									typeof err?.message === "string" ? err.message : "",
							});
							if (!streamFinished) {
								streamFinished = true;
								controller.enqueue(
									encoder.encode(
										`data: ${JSON.stringify({
											id: `chatcmpl-${messageId || crypto.randomUUID()}`,
											object: "chat.completion.chunk",
											created: Math.floor(Date.now() / 1000),
											model,
											choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
										})}\n\n`,
									),
								);
							}
							newlineIndex = buffer.indexOf("\n");
							continue;
						}

						if (!streamFinished) {
							// Track tool_use content blocks for index mapping
							if (
								(currentEventType === "content_block_start" ||
									data.type === "content_block_start") &&
								data.content_block?.type === "tool_use"
							) {
								toolCallIndex++;
							}

							const openaiChunk = convertAnthropicEventToOpenaiChunk(
								currentEventType,
								data,
								messageId,
								model,
								toolCallIndex,
								startUsage,
							);

							if (openaiChunk) {
								controller.enqueue(
									encoder.encode(`data: ${JSON.stringify(openaiChunk)}\n\n`),
								);
							}
						}

						if (
							currentEventType === "message_stop" ||
							data.type === "message_stop"
						) {
							controller.enqueue(encoder.encode("data: [DONE]\n\n"));
						}
					} catch {
						// Skip invalid JSON
					}
				}

				newlineIndex = buffer.indexOf("\n");
			}
		},
		flush(controller) {
			if (buffer.trim()) {
				// Process any remaining data
				const line = buffer.trim();
				if (line.startsWith("data:")) {
					const payload = line.slice(5).trim();
					if (payload && payload !== "[DONE]") {
						try {
							const data = JSON.parse(payload);
							if (!streamFinished) {
								const openaiChunk = convertAnthropicEventToOpenaiChunk(
									currentEventType,
									data,
									messageId,
									model,
									toolCallIndex,
									startUsage,
								);
								if (openaiChunk) {
									controller.enqueue(
										encoder.encode(`data: ${JSON.stringify(openaiChunk)}\n\n`),
									);
								}
							}
						} catch {
							// Skip
						}
					}
				}
			}
			// No [DONE] here: the upstream message_stop event already emitted it.
			// (The old unconditional enqueue was the double-[DONE] defect.)
		},
	});
}

function convertAnthropicEventToOpenaiChunk(
	eventType: string,
	data: Record<string, unknown>,
	messageId: string,
	model: string,
	toolCallIndex: number,
	startUsage: AnthropicStartUsage,
): Record<string, unknown> | null {
	const id = `chatcmpl-${messageId || crypto.randomUUID()}`;
	const base = {
		id,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model,
	};

	switch (eventType) {
		case "message_start": {
			// Role chunk only: usage is cached in the transform and merged into the
			// single terminal usage chunk (design D6; OpenAI carries usage on the
			// final chunk, and splitting it made prompt_tokens record as 0).
			const msg = data.message as Record<string, unknown> | undefined;
			return {
				...base,
				model: (msg?.model as string) ?? model,
				choices: [
					{
						index: 0,
						delta: { role: "assistant", content: "" },
						finish_reason: null,
					},
				],
			};
		}
		case "content_block_start": {
			const contentBlock = data.content_block as
				| Record<string, unknown>
				| undefined;
			if (contentBlock?.type === "tool_use") {
				return {
					...base,
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: toolCallIndex,
										id: contentBlock.id as string,
										type: "function",
										function: {
											name: contentBlock.name as string,
											arguments: "",
										},
									},
								],
							},
							finish_reason: null,
						},
					],
				};
			}
			// text / thinking block starts produce no chunk
			return null;
		}
		case "content_block_delta": {
			const delta = data.delta as Record<string, unknown> | undefined;
			if (delta?.type === "text_delta") {
				return {
					...base,
					choices: [
						{
							index: 0,
							delta: { content: delta.text ?? "" },
							finish_reason: null,
						},
					],
				};
			}
			if (delta?.type === "input_json_delta") {
				return {
					...base,
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: toolCallIndex,
										function: {
											arguments: (delta.partial_json as string) ?? "",
										},
									},
								],
							},
							finish_reason: null,
						},
					],
				};
			}
			if (delta?.type === "thinking_delta") {
				// FR2 (design D3): thinking surfaces as reasoning_content increments
				return {
					...base,
					choices: [
						{
							index: 0,
							delta: { reasoning_content: (delta.thinking as string) ?? "" },
							finish_reason: null,
						},
					],
				};
			}
			// signature_delta / citations_delta are deliberately not forwarded (FR2)
			return null;
		}
		case "message_delta": {
			const delta = data.delta as Record<string, unknown> | undefined;
			const usage = data.usage as Record<string, unknown> | undefined;
			// The single complete usage chunk (design D6): the prompt side comes
			// from the message_start cache, completion from the cumulative
			// message_delta usage (documented as a running total, research §7).
			return {
				...base,
				choices: [
					{
						index: 0,
						delta: {},
						finish_reason: mapStopReason(
							delta?.stop_reason as string | undefined,
						),
					},
				],
				usage: usage
					? anthropicUsageToChat(
							startUsage.inputTokens,
							startUsage.cacheReadTokens,
							startUsage.cacheCreationTokens,
							(usage.output_tokens as number) ?? 0,
							readThinkingTokens(usage),
						)
					: undefined,
			};
		}
		default:
			return null;
	}
}

/**
 * Cached-read split of a chat usage object for the chat → anthropic legs
 * (design D11). The hub keeps OpenAI semantics — `prompt_tokens` is the TOTAL
 * input and its cached part sits in `prompt_tokens_details.cached_tokens` —
 * while Anthropic reports the two separately: `input_tokens` EXCLUDES the
 * cached tokens, which live in `cache_read_input_tokens`.
 *
 * Applicable only when both counters are finite numbers; `c` is clamped into
 * [0, prompt_tokens] and a reported 0 is emitted as 0. Returns undefined when
 * there is nothing to split (absent / non-numeric / malformed) — the callers
 * then write exactly what they wrote before this helper existed.
 */
function splitChatCachedTokens(
	usage: Record<string, unknown> | undefined,
): { inputTokens: number; cacheReadTokens: number } | undefined {
	const promptTokens = usage?.prompt_tokens;
	const details = usage?.prompt_tokens_details;
	const cachedTokens = isRecord(details) ? details.cached_tokens : undefined;
	if (
		typeof promptTokens !== "number" ||
		!Number.isFinite(promptTokens) ||
		typeof cachedTokens !== "number" ||
		!Number.isFinite(cachedTokens)
	) {
		return undefined;
	}
	const prompt = Math.max(promptTokens, 0);
	const cacheReadTokens = Math.min(Math.max(cachedTokens, 0), prompt);
	return { inputTokens: prompt - cacheReadTokens, cacheReadTokens };
}

/**
 * Creates a TransformStream that converts OpenAI SSE chunks to Anthropic SSE events.
 *
 * Thought-signature carrier (design D13 — additive, gated on a new chunk
 * field): a chunk carrying a top-level `thought_signature` field — emitted by
 * createGeminiToOpenaiStreamTransform({ emitThoughtSignatures: true }) — has
 * its token collected (`{ slot: "fc", id, value }` in arrival order, the last
 * `{ slot: "fin", value }` wins; a malformed field is ignored). While any is
 * pending, exactly ONE extra `thinking` content block goes out as the LAST
 * content block, before the terminal event: content_block_start → a single
 * signature_delta carrying the encoded carrier → content_block_stop, on the
 * next free content block index. It is emitted right before `message_delta`
 * on the finishReason chunk and, for a stream that never sends one, by
 * emitMessageStop ahead of `message_stop` — so neither `[DONE]` nor `flush()`
 * can put `message_stop` in front of it. A chunk that does not carry the
 * field changes no state: a stream without it is byte for byte the pre-D13
 * output (locked by tests/gemini-thought-signature.test.ts).
 *
 * Cached-read split (design D11, opt-in `opts.carryCachedTokens`): the hub's
 * usage is OpenAI semantics — `prompt_tokens` is the TOTAL input, cached part
 * included — and the transform used to forward just that total, so an
 * anthropic client never saw `cache_read_input_tokens` and the diagonal was
 * billed without the cache discount. With the option on, a usage object that
 * also carries `prompt_tokens_details.cached_tokens` is written with Anthropic
 * semantics wherever this transform writes usage (message_start and the
 * terminal message_delta): `input_tokens` = prompt − cached,
 * `cache_read_input_tokens` = cached (splitChatCachedTokens: finite numbers
 * only, clamped into range, a reported 0 emitted as 0; nothing to split → the
 * object is written exactly as without the option). The option is OFF by
 * default: only the gemini → anthropic diagonal turns it on, every other
 * caller of this transform keeps its output byte for byte.
 */
export function createOpenaiToAnthropicStreamTransform(
	model: string,
	opts: { carryCachedTokens?: boolean } = {},
): TransformStream<Uint8Array, Uint8Array> {
	let buffer = "";
	let sentMessageStart = false;
	let sentMessageStop = false;
	let contentBlockIndex = 0;
	let hasTextBlock = false;
	const activeToolIndices = new Map<number, number>(); // openai tool index → anthropic content block index
	// D13 carrier tokens read off the chunks' top-level `thought_signature`
	// field: the `fc` ones in arrival order and the last `fin`. All of them go
	// into the ONE thinking block emitSignatureBlock sends.
	const signatureTokens: GeminiThoughtSignature[] = [];
	let finalSignature: GeminiThoughtSignature | undefined;
	let sentSignatureBlock = false;
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	// D13 载体块（恰一）：有待发 token 且已发过 message_start 时，以递增的 content
	// block index 发出 thinking 块（start → signature_delta → stop），且必先于终止
	// 事件（finishReason 的 message_delta / emitMessageStop 的 message_stop）。
	// 无 `thought_signature` 字段的流没有任何 token，永不进入发送分支。
	const emitSignatureBlock = (
		controller: TransformStreamDefaultController<Uint8Array>,
	) => {
		if (
			!sentMessageStart ||
			sentSignatureBlock ||
			(signatureTokens.length === 0 && finalSignature === undefined)
		) {
			return;
		}
		sentSignatureBlock = true;
		const index = contentBlockIndex;
		contentBlockIndex++;
		const signature = encodeThoughtSignatureCarrier([
			...signatureTokens,
			...(finalSignature !== undefined ? [finalSignature] : []),
		]);
		controller.enqueue(
			encoder.encode(
				`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } })}\n\n`,
			),
		);
		controller.enqueue(
			encoder.encode(
				`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index, delta: { type: "signature_delta", signature } })}\n\n`,
			),
		);
		controller.enqueue(
			encoder.encode(
				`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index })}\n\n`,
			),
		);
	};

	// message_stop 恰一不变量：[DONE] 与 flush() 共享同一守卫——至多入队一次
	// message_stop，且必须有 message_start 前缀（空流不产孤儿 stop）。
	// 仍待发的 D13 载体块先行，message_stop 永不越过它。
	const emitMessageStop = (
		controller: TransformStreamDefaultController<Uint8Array>,
	) => {
		if (!sentMessageStart || sentMessageStop) {
			return;
		}
		emitSignatureBlock(controller);
		sentMessageStop = true;
		controller.enqueue(
			encoder.encode(`event: message_stop\ndata: {"type":"message_stop"}\n\n`),
		);
	};

	return new TransformStream({
		transform(chunk, controller) {
			buffer += decoder.decode(chunk, { stream: true });
			let newlineIndex = buffer.indexOf("\n");

			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);

				if (!line.startsWith("data:")) {
					newlineIndex = buffer.indexOf("\n");
					continue;
				}

				const payload = line.slice(5).trim();
				if (!payload || payload === "[DONE]") {
					if (payload === "[DONE]") {
						// 正常收尾：恰一次 message_stop（flush 不再补发）
						emitMessageStop(controller);
					}
					newlineIndex = buffer.indexOf("\n");
					continue;
				}

				try {
					const data = JSON.parse(payload);
					// D13 carrier — additive and gated on the field: without it no
					// state changes and nothing below behaves differently. Read before
					// the chunk is handled, so a token on the finishReason chunk
					// itself is still pending when the block is emitted.
					const signatureToken = readThoughtSignatureToken(
						isRecord(data) ? data.thought_signature : undefined,
					);
					if (signatureToken !== null) {
						if (signatureToken.slot === "fin") {
							finalSignature = signatureToken;
						} else {
							signatureTokens.push(signatureToken);
						}
					}
					const choices = data.choices as
						| Array<Record<string, unknown>>
						| undefined;
					const firstChoice = choices?.[0];
					const delta = firstChoice?.delta as
						| Record<string, unknown>
						| undefined;
					const finishReason = firstChoice?.finish_reason as
						| string
						| null
						| undefined;
					const usage = data.usage as Record<string, unknown> | undefined;

					// Emit message_start if not yet sent
					if (!sentMessageStart) {
						// D11: opt-in only — without the option the usage object
						// below is byte for byte the pre-option one.
						const startSplit = opts.carryCachedTokens
							? splitChatCachedTokens(usage)
							: undefined;
						const messageStart = {
							type: "message_start",
							message: {
								id: `msg_${crypto.randomUUID()}`,
								type: "message",
								role: "assistant",
								model: (data.model as string) ?? model,
								content: [],
								stop_reason: null,
								usage: startSplit
									? {
											input_tokens: startSplit.inputTokens,
											cache_read_input_tokens: startSplit.cacheReadTokens,
											output_tokens: 0,
										}
									: {
											input_tokens: (usage?.prompt_tokens as number) ?? 0,
											output_tokens: 0,
										},
							},
						};
						controller.enqueue(
							encoder.encode(
								`event: message_start\ndata: ${JSON.stringify(messageStart)}\n\n`,
							),
						);
						sentMessageStart = true;
					}

					// Handle text content delta
					if (delta?.content != null) {
						if (!hasTextBlock) {
							controller.enqueue(
								encoder.encode(
									`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: contentBlockIndex, content_block: { type: "text", text: "" } })}\n\n`,
								),
							);
							hasTextBlock = true;
							contentBlockIndex++;
						}
						const textDelta = {
							type: "content_block_delta",
							index: contentBlockIndex - 1,
							delta: { type: "text_delta", text: delta.content as string },
						};
						controller.enqueue(
							encoder.encode(
								`event: content_block_delta\ndata: ${JSON.stringify(textDelta)}\n\n`,
							),
						);
					}

					// Handle tool_calls delta
					const toolCallsArr = delta?.tool_calls as
						| Array<Record<string, unknown>>
						| undefined;
					if (toolCallsArr) {
						for (const tc of toolCallsArr) {
							const tcIndex = (tc.index as number) ?? 0;
							const fn = tc.function as Record<string, unknown> | undefined;

							if (tc.id && fn?.name != null) {
								// New tool call — close text block if open and no tool blocks yet
								if (hasTextBlock && activeToolIndices.size === 0) {
									controller.enqueue(
										encoder.encode(
											`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: contentBlockIndex - 1 })}\n\n`,
										),
									);
								}

								const blockIdx = contentBlockIndex;
								activeToolIndices.set(tcIndex, blockIdx);
								controller.enqueue(
									encoder.encode(
										`event: content_block_start\ndata: ${JSON.stringify({
											type: "content_block_start",
											index: blockIdx,
											content_block: {
												type: "tool_use",
												id: tc.id as string,
												name: fn.name as string,
												input: {},
											},
										})}\n\n`,
									),
								);
								contentBlockIndex++;

								// Send initial arguments if present
								if (fn.arguments && (fn.arguments as string).length > 0) {
									controller.enqueue(
										encoder.encode(
											`event: content_block_delta\ndata: ${JSON.stringify({
												type: "content_block_delta",
												index: blockIdx,
												delta: {
													type: "input_json_delta",
													partial_json: fn.arguments as string,
												},
											})}\n\n`,
										),
									);
								}
							} else if (fn?.arguments != null) {
								// Continuation of arguments for existing tool call
								const blockIdx = activeToolIndices.get(tcIndex);
								if (
									blockIdx !== undefined &&
									(fn.arguments as string).length > 0
								) {
									controller.enqueue(
										encoder.encode(
											`event: content_block_delta\ndata: ${JSON.stringify({
												type: "content_block_delta",
												index: blockIdx,
												delta: {
													type: "input_json_delta",
													partial_json: fn.arguments as string,
												},
											})}\n\n`,
										),
									);
								}
							}
						}
					}

					// Handle finish
					if (finishReason) {
						// Close any open tool blocks
						for (const [, blockIdx] of activeToolIndices) {
							controller.enqueue(
								encoder.encode(
									`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: blockIdx })}\n\n`,
								),
							);
						}
						// Close text block if still open and no tools were used
						if (hasTextBlock && activeToolIndices.size === 0) {
							controller.enqueue(
								encoder.encode(
									`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: contentBlockIndex - 1 })}\n\n`,
								),
							);
						}

						// Every open block is closed now: the D13 carrier block is
						// the last content block, ahead of message_delta.
						emitSignatureBlock(controller);

						const messageDeltaUsage: Record<string, unknown> = {
							output_tokens: (usage?.completion_tokens as number) ?? 0,
						};
						// D11: the opt-in split (gemini → anthropic diagonal) writes the
						// prompt side in Anthropic semantics. Everything else — option
						// off, or a usage without a splittable cached count — takes the
						// pre-option branch below, byte for byte.
						const deltaSplit = opts.carryCachedTokens
							? splitChatCachedTokens(usage)
							: undefined;
						if (deltaSplit) {
							messageDeltaUsage.input_tokens = deltaSplit.inputTokens;
							messageDeltaUsage.cache_read_input_tokens =
								deltaSplit.cacheReadTokens;
						} else {
							// Forward the prompt side when the terminal chunk carries it
							// (spec §3.1: the usage lives on the single terminal chunk —
							// message_start only saw the usage-free first chunk, so its
							// input_tokens baseline is 0; parseUsageFromSse's non-null
							// override then recovers the true prompt). Without this the
							// chat→anthropic pivot (anthropic-proxy responses target)
							// would bill prompt_tokens = 0.
							const promptTokens = usage?.prompt_tokens;
							if (typeof promptTokens === "number") {
								messageDeltaUsage.input_tokens = promptTokens;
							}
						}
						const messageDelta = {
							type: "message_delta",
							delta: { stop_reason: mapFinishReason(finishReason) },
							usage: messageDeltaUsage,
						};
						controller.enqueue(
							encoder.encode(
								`event: message_delta\ndata: ${JSON.stringify(messageDelta)}\n\n`,
							),
						);
					}
				} catch {
					// Skip invalid JSON
				}

				newlineIndex = buffer.indexOf("\n");
			}
		},
		flush(controller) {
			// 截断流（上游缺 [DONE]）或流内 error 后的兜底终止：同一守卫下
			// 至多一次 message_stop，且无 message_start 时不发。
			emitMessageStop(controller);
		},
	});
}

// --- Responses (OpenAI Responses API) converters ---

function chatContentText(
	content: OpenAIMessage["content"],
	joiner: string,
): string {
	if (typeof content === "string") {
		return content;
	}
	if (Array.isArray(content)) {
		return content
			.map((part) => (typeof part?.text === "string" ? part.text : ""))
			.join(joiner);
	}
	return "";
}

function responsesFinishReason(resp: ResponsesResponseBody): string {
	const output = resp.output ?? [];
	if (output.some((item) => item?.type === "function_call")) {
		return "tool_calls";
	}
	if (
		resp.status === "incomplete" &&
		resp.incomplete_details?.reason === "max_output_tokens"
	) {
		return "length";
	}
	return "stop";
}

function responsesUsageToChat(
	usage: Record<string, unknown> | undefined,
): Record<string, number> | undefined {
	if (!usage || typeof usage !== "object") {
		return undefined;
	}
	const promptTokens = (usage.input_tokens as number) ?? 0;
	const completionTokens = (usage.output_tokens as number) ?? 0;
	return {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens:
			(usage.total_tokens as number) ?? promptTokens + completionTokens,
	};
}

/**
 * Converts an OpenAI chat completion request body to an OpenAI Responses API
 * request body. Unknown / unsupported fields are conservatively dropped
 * (stop / n / logprobs / stream_options / non-function tools etc.).
 */
export function openaiToResponsesRequest(
	body: OpenAIChatRequest,
): ResponsesRequest {
	const result: ResponsesRequest = {};
	if (body.model) {
		result.model = body.model;
	}
	if (body.stream !== undefined) {
		result.stream = body.stream;
	}
	if (body.temperature !== undefined) {
		result.temperature = body.temperature;
	}
	if (body.top_p !== undefined) {
		result.top_p = body.top_p;
	}
	if (body.parallel_tool_calls !== undefined) {
		result.parallel_tool_calls = body.parallel_tool_calls as boolean;
	}
	if (body.user !== undefined) {
		result.user = body.user as string;
	}

	// max_output_tokens: max_completion_tokens wins when both are present
	const maxOutputTokens =
		(body.max_completion_tokens as number | undefined) ?? body.max_tokens;
	if (maxOutputTokens !== undefined) {
		result.max_output_tokens = maxOutputTokens;
	}

	// reasoning effort: direct field first, then reasoning.effort
	// (mirrors extractReasoningEffort's priority)
	const reasoning = body.reasoning as Record<string, unknown> | undefined;
	const effort =
		(body.reasoning_effort as string | number | undefined) ??
		(reasoning?.effort as string | number | undefined);
	if (typeof effort === "string") {
		result.reasoning = { effort };
	}

	// Flatten chat tools {type:"function", function:{...}} into Responses tools;
	// non-function tools are dropped
	const chatTools = body.tools as Array<Record<string, unknown>> | undefined;
	if (Array.isArray(chatTools)) {
		const tools: Array<Record<string, unknown>> = [];
		for (const tool of chatTools) {
			const fn = tool.function as Record<string, unknown> | undefined;
			if (!fn || typeof fn !== "object") {
				continue;
			}
			if (tool.type !== undefined && tool.type !== "function") {
				continue;
			}
			tools.push({
				type: "function",
				name: fn.name as string,
				description: (fn.description as string) ?? "",
				parameters: (fn.parameters as Record<string, unknown>) ?? {
					type: "object",
				},
			});
		}
		if (tools.length > 0) {
			result.tools = tools;
		}
	}

	// tool_choice: strings pass through; {type:"function",function:{name}} flattens
	if (typeof body.tool_choice === "string") {
		result.tool_choice = body.tool_choice;
	} else if (body.tool_choice && typeof body.tool_choice === "object") {
		const tc = body.tool_choice as Record<string, unknown>;
		const fn = tc.function as Record<string, unknown> | undefined;
		if (fn?.name) {
			result.tool_choice = { type: "function", name: fn.name as string };
		}
	}

	// response_format → text.format
	const responseFormat = body.response_format as
		| Record<string, unknown>
		| undefined;
	if (responseFormat && typeof responseFormat === "object") {
		if (responseFormat.type === "json_object") {
			result.text = { format: { type: "json_object" } };
		} else if (responseFormat.type === "json_schema") {
			const js = responseFormat.json_schema as
				| Record<string, unknown>
				| undefined;
			if (js && typeof js === "object") {
				const format: Record<string, unknown> = {
					type: "json_schema",
					name: (js.name as string) ?? "response",
					schema: (js.schema as Record<string, unknown>) ?? {},
				};
				if (js.strict !== undefined) {
					format.strict = js.strict;
				}
				result.text = { format };
			}
		}
	}

	const systemParts: string[] = [];
	const input: Array<Record<string, unknown>> = [];

	for (const msg of body.messages ?? []) {
		if (msg.role === "system" || msg.role === "developer") {
			const text = chatContentText(msg.content, "\n");
			if (text) {
				systemParts.push(text);
			}
			continue;
		}

		if (msg.role === "tool") {
			let output: string;
			if (typeof msg.content === "string") {
				output = msg.content;
			} else if (Array.isArray(msg.content)) {
				output = chatContentText(msg.content, "");
			} else if (msg.content && typeof msg.content === "object") {
				output = JSON.stringify(msg.content);
			} else {
				output = "";
			}
			input.push({
				type: "function_call_output",
				call_id: (msg.tool_call_id as string) ?? "",
				output,
			});
			continue;
		}

		if (msg.role === "assistant") {
			const text = chatContentText(msg.content, "");
			if (text) {
				input.push({
					role: "assistant",
					content: [{ type: "output_text", text }],
				});
			}
			const toolCalls = msg.tool_calls as
				| Array<Record<string, unknown>>
				| undefined;
			if (Array.isArray(toolCalls)) {
				for (const tc of toolCalls) {
					const fn = tc.function as Record<string, unknown> | undefined;
					input.push({
						type: "function_call",
						call_id: (tc.id as string) ?? `call_${crypto.randomUUID()}`,
						name: (fn?.name as string) ?? "",
						arguments: (fn?.arguments as string) ?? "",
					});
				}
			}
			continue;
		}

		// user (and any other role) becomes user input items
		if (typeof msg.content === "string") {
			input.push({
				role: "user",
				content: [{ type: "input_text", text: msg.content }],
			});
		} else if (Array.isArray(msg.content)) {
			const parts: Array<Record<string, unknown>> = [];
			for (const part of msg.content as Array<Record<string, unknown>>) {
				if (part?.type === "text") {
					parts.push({
						type: "input_text",
						text: (part.text as string) ?? "",
					});
				} else if (part?.type === "image_url") {
					// chat image_url is {url, detail?} (or a plain string);
					// Responses expects a string url
					const imageUrl = part.image_url;
					const url =
						typeof imageUrl === "string"
							? imageUrl
							: ((imageUrl as Record<string, unknown> | undefined)?.url as
									| string
									| undefined);
					if (url) {
						const imagePart: Record<string, unknown> = {
							type: "input_image",
							image_url: url,
						};
						const detail =
							typeof imageUrl === "object" && imageUrl !== null
								? (imageUrl as Record<string, unknown>).detail
								: undefined;
						if (detail !== undefined) {
							imagePart.detail = detail;
						}
						parts.push(imagePart);
					}
				}
				// audio and other part types are dropped
			}
			if (parts.length > 0) {
				input.push({ role: "user", content: parts });
			}
		}
	}

	if (systemParts.length > 0) {
		result.instructions = systemParts.join("\n\n");
	}
	result.input = input;
	return result;
}

/**
 * Converts an OpenAI Responses API response body to an OpenAI chat completion
 * response body.
 */
export function responsesToChatResponse(
	data: ResponsesResponseBody,
): Record<string, unknown> {
	const output = data.output ?? [];
	const textParts: string[] = [];
	let refusal: string | undefined;
	const toolCalls: Array<Record<string, unknown>> = [];

	for (const item of output) {
		if (item?.type === "message" && Array.isArray(item.content)) {
			for (const part of item.content) {
				if (part?.type === "output_text" && typeof part.text === "string") {
					textParts.push(part.text);
				} else if (
					part?.type === "refusal" &&
					typeof part.refusal === "string" &&
					part.refusal
				) {
					refusal = part.refusal;
				}
			}
		} else if (item?.type === "function_call") {
			toolCalls.push({
				id: item.call_id ?? item.id ?? `call_${crypto.randomUUID()}`,
				type: "function",
				function: {
					name: item.name ?? "",
					arguments: item.arguments ?? "",
				},
			});
		}
		// reasoning / web_search_call and other output types are ignored
	}

	const message: Record<string, unknown> = {
		role: "assistant",
		content: textParts.join("") || null,
	};
	if (refusal !== undefined) {
		message.refusal = refusal;
	}
	if (toolCalls.length > 0) {
		message.tool_calls = toolCalls;
	}

	const result: Record<string, unknown> = {
		id: data.id ?? `chatcmpl-${crypto.randomUUID()}`,
		object: "chat.completion",
		created: data.created_at ?? Math.floor(Date.now() / 1000),
		model: data.model,
		choices: [
			{
				index: 0,
				message,
				finish_reason: responsesFinishReason(data),
			},
		],
	};
	const usage = responsesUsageToChat(data.usage);
	if (usage) {
		result.usage = usage;
	}
	return result;
}

/**
 * Creates a TransformStream that converts OpenAI Responses API SSE events to
 * OpenAI chat completion SSE chunks.
 */
export function createResponsesToChatStreamTransform(): TransformStream<
	Uint8Array,
	Uint8Array
> {
	let buffer = "";
	let messageId = "";
	let model = "";
	let sentFirstChunk = false;
	let finished = false;
	let doneSent = false;
	let nextToolIndex = 0;
	const toolIndexByItem = new Map<string, number>();
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	const baseChunk = () => ({
		id: messageId,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model,
	});

	const emitFirstChunk = (
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		if (sentFirstChunk) {
			return;
		}
		sentFirstChunk = true;
		if (!messageId) {
			messageId = crypto.randomUUID();
		}
		controller.enqueue(
			encoder.encode(
				`data: ${JSON.stringify({
					...baseChunk(),
					choices: [
						{ index: 0, delta: { role: "assistant" }, finish_reason: null },
					],
				})}\n\n`,
			),
		);
	};

	const emitTerminalChunk = (
		controller: TransformStreamDefaultController<Uint8Array>,
		resp: ResponsesResponseBody,
	): void => {
		if (finished) {
			return;
		}
		finished = true;
		const chunk: Record<string, unknown> = {
			...baseChunk(),
			choices: [
				{
					index: 0,
					delta: {},
					finish_reason: responsesFinishReason(resp),
				},
			],
		};
		const usage = responsesUsageToChat(resp.usage);
		if (usage) {
			chunk.usage = usage;
		}
		controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
	};

	const emitDone = (
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		if (doneSent) {
			return;
		}
		doneSent = true;
		controller.enqueue(encoder.encode("data: [DONE]\n\n"));
	};

	const handleEvent = (
		data: Record<string, unknown>,
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		const resp = (
			data.response && typeof data.response === "object" ? data.response : {}
		) as ResponsesResponseBody;

		switch (data.type) {
			case "response.created": {
				if (resp.id) {
					messageId = resp.id;
				}
				if (resp.model) {
					model = resp.model;
				}
				emitFirstChunk(controller);
				break;
			}
			case "response.output_item.added": {
				const item = data.item as ResponsesOutputItem | undefined;
				if (item?.type === "function_call") {
					emitFirstChunk(controller);
					const toolIndex = nextToolIndex++;
					if (item.id) {
						toolIndexByItem.set(item.id, toolIndex);
					}
					if (item.call_id) {
						toolIndexByItem.set(item.call_id, toolIndex);
					}
					controller.enqueue(
						encoder.encode(
							`data: ${JSON.stringify({
								...baseChunk(),
								choices: [
									{
										index: 0,
										delta: {
											tool_calls: [
												{
													index: toolIndex,
													id: item.call_id ?? item.id,
													type: "function",
													function: {
														name: item.name ?? "",
														arguments: "",
													},
												},
											],
										},
										finish_reason: null,
									},
								],
							})}\n\n`,
						),
					);
				}
				break;
			}
			case "response.output_text.delta": {
				emitFirstChunk(controller);
				controller.enqueue(
					encoder.encode(
						`data: ${JSON.stringify({
							...baseChunk(),
							choices: [
								{
									index: 0,
									delta: {
										content: typeof data.delta === "string" ? data.delta : "",
									},
									finish_reason: null,
								},
							],
						})}\n\n`,
					),
				);
				break;
			}
			case "response.function_call_arguments.delta": {
				const itemKey = typeof data.item_id === "string" ? data.item_id : "";
				const toolIndex = itemKey ? toolIndexByItem.get(itemKey) : undefined;
				if (toolIndex !== undefined) {
					controller.enqueue(
						encoder.encode(
							`data: ${JSON.stringify({
								...baseChunk(),
								choices: [
									{
										index: 0,
										delta: {
											tool_calls: [
												{
													index: toolIndex,
													function: {
														arguments:
															typeof data.delta === "string" ? data.delta : "",
													},
												},
											],
										},
										finish_reason: null,
									},
								],
							})}\n\n`,
						),
					);
				}
				break;
			}
			case "response.completed":
			case "response.incomplete":
			case "response.failed": {
				if (resp.id && !messageId) {
					messageId = resp.id;
				}
				if (resp.model && !model) {
					model = resp.model;
				}
				emitFirstChunk(controller);
				emitTerminalChunk(controller, resp);
				emitDone(controller);
				break;
			}
			default:
				// message / reasoning / content_part events and unknown types
				// are swallowed
				break;
		}
	};

	return new TransformStream({
		transform(chunk, controller) {
			buffer += decoder.decode(chunk, { stream: true });
			let newlineIndex = buffer.indexOf("\n");

			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);

				if (!line.startsWith("data:")) {
					newlineIndex = buffer.indexOf("\n");
					continue;
				}

				const payload = line.slice(5).trim();
				if (payload && payload !== "[DONE]") {
					try {
						const data = JSON.parse(payload) as Record<string, unknown>;
						if (data && typeof data === "object") {
							handleEvent(data, controller);
						}
					} catch {
						// Skip invalid JSON
					}
				}

				newlineIndex = buffer.indexOf("\n");
			}
		},
		flush(controller) {
			emitDone(controller);
		},
	});
}

// --- Responses inbound (responses → chat) converters ---

type ChatContentPart = { type: string; text?: string; [k: string]: unknown };

// One Responses-side output item being assembled from chat stream deltas.
// `text` accumulates either the message text or the function arguments.
type ResponsesStreamItem = {
	kind: "message" | "reasoning" | "function_call";
	outputIndex: number;
	itemId: string;
	callId?: string;
	name?: string;
	text: string;
};

/**
 * Derives a Responses-style id from a chat completion id, preserving the
 * upstream suffix so repeated conversions stay deterministic.
 */
function toResponsesId(chatId: unknown, prefix: string): string {
	const stripped =
		typeof chatId === "string" ? chatId.replace(/^chatcmpl-/, "") : "";
	return `${prefix}_${stripped || crypto.randomUUID()}`;
}

/**
 * Converts chat completions usage into Responses usage semantics (inverse of
 * responsesUsageToChat). Missing counters degrade to zero — never fabricated.
 */
function chatUsageToResponses(
	usage: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const inputTokens = (usage?.prompt_tokens as number) ?? 0;
	const outputTokens = (usage?.completion_tokens as number) ?? 0;
	const result: Record<string, unknown> = {
		input_tokens: inputTokens,
		output_tokens: outputTokens,
		total_tokens: (usage?.total_tokens as number) ?? inputTokens + outputTokens,
	};
	const cachedTokens = (
		usage?.prompt_tokens_details as Record<string, unknown> | undefined
	)?.cached_tokens;
	if (typeof cachedTokens === "number") {
		result.input_tokens_details = { cached_tokens: cachedTokens };
	}
	const reasoningTokens = (
		usage?.completion_tokens_details as Record<string, unknown> | undefined
	)?.reasoning_tokens;
	if (typeof reasoningTokens === "number") {
		result.output_tokens_details = { reasoning_tokens: reasoningTokens };
	}
	return result;
}

/**
 * Converts a Responses message content (string or part array) into chat-style
 * content parts: input_text/output_text → text, input_image → image_url
 * (http and data URLs pass through untouched). Everything else is dropped
 * with a warning (fail-open, spec §3.4).
 */
function convertResponsesContentParts(content: unknown): ChatContentPart[] {
	if (typeof content === "string") {
		return [{ type: "text", text: content }];
	}
	const parts: ChatContentPart[] = [];
	if (!Array.isArray(content)) {
		return parts;
	}
	for (const part of content) {
		const p = part as Record<string, unknown>;
		if (p?.type === "input_text" || p?.type === "output_text") {
			parts.push({
				type: "text",
				text: typeof p.text === "string" ? p.text : "",
			});
			continue;
		}
		if (p?.type === "input_image") {
			if (typeof p.image_url === "string" && p.image_url) {
				parts.push({ type: "image_url", image_url: { url: p.image_url } });
				continue;
			}
			console.warn("[format-converter] dropped unusable input_image part", {
				reason: "missing_url",
			});
			continue;
		}
		console.warn(
			"[format-converter] dropped unsupported message content part",
			{
				partType: String(p?.type ?? "unknown"),
			},
		);
	}
	return parts;
}

/** Joins a Responses message content into plain text (system/assistant side). */
function responsesMessageContentText(content: unknown): string {
	return convertResponsesContentParts(content)
		.filter((p) => p.type === "text")
		.map((p) => (typeof p.text === "string" ? p.text : ""))
		.join("");
}

/** Chat-side user content: plain string when text-only, parts otherwise. */
function convertResponsesUserContent(
	content: unknown,
): string | ChatContentPart[] {
	const parts = convertResponsesContentParts(content);
	if (parts.every((p) => p.type === "text")) {
		return parts
			.map((p) => (typeof p.text === "string" ? p.text : ""))
			.join("");
	}
	return parts;
}

/**
 * Converts one Responses `input` array item into chat messages. Items with a
 * `role` but no `type` (SDK EasyInputMessage shape) count as messages;
 * system/developer texts are hoisted into systemParts (mirroring
 * openaiToAnthropicRequest); unknown item types are dropped with a warning.
 */
function convertResponsesInputItem(
	item: Record<string, unknown>,
	systemParts: string[],
	rawMessages: OpenAIMessage[],
): void {
	if (!item || typeof item !== "object") {
		return;
	}
	const itemType =
		(item.type as string | undefined) ??
		(item.role !== undefined ? "message" : undefined);

	if (itemType === "message") {
		const role = typeof item.role === "string" ? item.role : "user";
		if (role === "system" || role === "developer") {
			const text = responsesMessageContentText(item.content);
			if (text) {
				systemParts.push(text);
			}
			return;
		}
		if (role === "assistant") {
			rawMessages.push({
				role: "assistant",
				content: responsesMessageContentText(item.content),
			});
			return;
		}
		rawMessages.push({
			role: "user",
			content: convertResponsesUserContent(item.content),
		});
		return;
	}

	if (itemType === "function_call") {
		rawMessages.push({
			role: "assistant",
			content: "",
			tool_calls: [
				{
					id:
						(item.call_id as string) ??
						(item.id as string) ??
						`call_${crypto.randomUUID()}`,
					type: "function",
					function: {
						name: (item.name as string) ?? "",
						// Responses arguments are already a JSON string
						arguments:
							typeof item.arguments === "string"
								? item.arguments
								: JSON.stringify(item.arguments ?? {}),
					},
				},
			],
		});
		return;
	}

	if (itemType === "function_call_output") {
		rawMessages.push({
			role: "tool",
			tool_call_id: (item.call_id as string) ?? "",
			content:
				typeof item.output === "string"
					? item.output
					: JSON.stringify(item.output ?? ""),
		});
		return;
	}

	console.warn("[format-converter] dropped unsupported input item", {
		itemType: String(item.type ?? "unknown"),
	});
}

function toChatContentParts(
	content: OpenAIMessage["content"],
): ChatContentPart[] {
	if (typeof content === "string") {
		return content ? [{ type: "text", text: content }] : [];
	}
	return Array.isArray(content) ? (content as ChatContentPart[]) : [];
}

/**
 * Merges consecutive same-role chat messages (mirrors openaiToAnthropicRequest)
 * so parallel Responses function_call items collapse into one assistant
 * message carrying multiple tool_calls. role:"tool" never merges — each tool
 * message must pair with exactly one tool_call_id.
 */
function mergeConsecutiveMessages(
	rawMessages: OpenAIMessage[],
): OpenAIMessage[] {
	const messages: OpenAIMessage[] = [];
	for (const msg of rawMessages) {
		const last = messages[messages.length - 1];
		if (!last || last.role !== msg.role || msg.role === "tool") {
			messages.push({ ...msg });
			continue;
		}
		if (msg.role === "assistant") {
			const textParts = [
				typeof last.content === "string"
					? last.content
					: chatContentText(last.content, ""),
				typeof msg.content === "string"
					? msg.content
					: chatContentText(msg.content, ""),
			].filter((t) => t.length > 0);
			last.content = textParts.join("\n\n");
			const toolCalls = [
				...((last.tool_calls as ChatContentPart[] | undefined) ?? []),
				...((msg.tool_calls as ChatContentPart[] | undefined) ?? []),
			];
			if (toolCalls.length > 0) {
				last.tool_calls = toolCalls;
			}
			continue;
		}
		// system / user: concatenate as content parts, collapsing back to a
		// plain string when the result is text-only
		const parts = [
			...toChatContentParts(last.content),
			...toChatContentParts(msg.content),
		];
		last.content = parts.every((p) => p.type === "text")
			? parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("")
			: parts;
	}
	return messages;
}

/**
 * Converts an OpenAI Responses API request body into a chat completions
 * request body (responses inbound + openai target upstream). Whitelist
 * conversion: unknown input items and fields are dropped with a warning
 * (spec §3.4); stateful fields have no chat carrier and are reported once in
 * aggregate; client-side stream_options is not forwarded.
 */
export function responsesToOpenaiRequest(
	body: ResponsesRequest,
): OpenAIChatRequest {
	const result: OpenAIChatRequest = {};
	if (body.model) {
		result.model = body.model;
	}
	if (body.stream !== undefined) {
		result.stream = body.stream;
	}
	if (body.temperature !== undefined) {
		result.temperature = body.temperature;
	}
	if (body.top_p !== undefined) {
		result.top_p = body.top_p;
	}
	if (body.parallel_tool_calls !== undefined) {
		result.parallel_tool_calls = body.parallel_tool_calls as boolean;
	}
	if (body.user !== undefined) {
		result.user = body.user as string;
	}
	if (body.max_output_tokens !== undefined) {
		result.max_tokens = body.max_output_tokens;
	}

	// reasoning.effort carries over; summary etc. have no chat equivalent
	const reasoning = body.reasoning as Record<string, unknown> | undefined;
	if (reasoning && typeof reasoning === "object") {
		if (typeof reasoning.effort === "string") {
			result.reasoning_effort = reasoning.effort;
		}
		const dropped = Object.keys(reasoning).filter((key) => key !== "effort");
		if (dropped.length > 0) {
			console.warn("[format-converter] dropped unsupported reasoning fields", {
				fields: dropped,
			});
		}
	}

	// Flat Responses function tools → nested chat tools; other tool types dropped
	if (Array.isArray(body.tools)) {
		const tools: Array<Record<string, unknown>> = [];
		for (const tool of body.tools) {
			if (tool?.type !== "function") {
				console.warn("[format-converter] dropped unsupported tool", {
					toolType: String(tool?.type ?? "unknown"),
				});
				continue;
			}
			tools.push({
				type: "function",
				function: {
					name: tool.name as string,
					description: (tool.description as string) ?? "",
					parameters: (tool.parameters as Record<string, unknown>) ?? {
						type: "object",
					},
				},
			});
		}
		if (tools.length > 0) {
			result.tools = tools;
		}
	}

	// tool_choice: strings pass through; {type:"function", name} nests
	if (typeof body.tool_choice === "string") {
		result.tool_choice = body.tool_choice;
	} else if (body.tool_choice && typeof body.tool_choice === "object") {
		const tc = body.tool_choice as Record<string, unknown>;
		if (tc.type === "function" && typeof tc.name === "string") {
			result.tool_choice = { type: "function", function: { name: tc.name } };
		} else {
			console.warn("[format-converter] dropped unsupported tool_choice", {
				toolChoiceType: String(tc.type ?? "unknown"),
			});
		}
	}

	// text.format → response_format (exact inverse of the response_format →
	// text.format branch in openaiToResponsesRequest: same defaults and the
	// same conditional strict field)
	const format = body.text?.format;
	if (format && typeof format === "object") {
		if (format.type === "json_object") {
			result.response_format = { type: "json_object" };
		} else if (format.type === "json_schema") {
			const jsonSchema: Record<string, unknown> = {
				name: (format.name as string) ?? "response",
				schema: (format.schema as Record<string, unknown>) ?? {},
			};
			if (format.strict !== undefined) {
				jsonSchema.strict = format.strict;
			}
			result.response_format = {
				type: "json_schema",
				json_schema: jsonSchema,
			};
		} else if (format.type !== "text" && format.type !== undefined) {
			console.warn("[format-converter] dropped unsupported text format", {
				formatType: String(format.type),
			});
		}
	}

	// Stateful fields have no chat equivalent — one aggregate warning instead
	// of one per field (same state semantics as the chat→responses direction)
	const statefulFields = [
		"store",
		"previous_response_id",
		"conversation",
		"background",
	].filter((field) => body[field] !== undefined);
	if (statefulFields.length > 0) {
		console.warn(
			"[format-converter] dropped stateful responses fields (chat upstream is stateless)",
			{ fields: statefulFields },
		);
	}

	const systemParts: string[] = [];
	const rawMessages: OpenAIMessage[] = [];

	if (typeof body.instructions === "string" && body.instructions) {
		systemParts.push(body.instructions);
	}

	const rawInput = body.input as
		| string
		| Array<Record<string, unknown>>
		| undefined;
	if (typeof rawInput === "string") {
		rawMessages.push({ role: "user", content: rawInput });
	} else if (Array.isArray(rawInput)) {
		for (const item of rawInput) {
			convertResponsesInputItem(item, systemParts, rawMessages);
		}
	}

	if (systemParts.length > 0) {
		rawMessages.unshift({ role: "system", content: systemParts.join("\n\n") });
	}

	result.messages = mergeConsecutiveMessages(rawMessages);
	return result;
}

/**
 * Converts an OpenAI chat completion response body into a Responses API
 * response body (responses inbound + openai target, non-streaming). Shape is
 * the inverse of responsesToChatResponse and its fixtures.
 */
export function openaiToResponsesResponse(
	data: Record<string, unknown>,
): ResponsesResponseBody {
	const choices = data.choices as Array<Record<string, unknown>> | undefined;
	const firstChoice = choices?.[0];
	const message = firstChoice?.message as Record<string, unknown> | undefined;
	const finishReason = firstChoice?.finish_reason as string | null | undefined;

	const contentParts: Array<Record<string, unknown>> = [];
	const contentText = (message?.content as string) ?? "";
	if (contentText) {
		contentParts.push({
			type: "output_text",
			text: contentText,
			annotations: [],
		});
	}
	const refusal = message?.refusal;
	if (typeof refusal === "string" && refusal) {
		contentParts.push({ type: "refusal", refusal });
	}

	const output: ResponsesOutputItem[] = [];
	if (contentParts.length > 0) {
		output.push({
			type: "message",
			id: `msg_${crypto.randomUUID()}`,
			role: "assistant",
			status: "completed",
			content: contentParts,
		});
	}
	const toolCalls = message?.tool_calls as
		| Array<Record<string, unknown>>
		| undefined;
	if (Array.isArray(toolCalls)) {
		for (const tc of toolCalls) {
			const fn = tc.function as Record<string, unknown> | undefined;
			output.push({
				type: "function_call",
				id: `fc_${crypto.randomUUID()}`,
				call_id: (tc.id as string) ?? `call_${crypto.randomUUID()}`,
				name: (fn?.name as string) ?? "",
				arguments: (fn?.arguments as string) ?? "",
				status: "completed",
			});
		}
	}

	// finish → status semantics mirror responsesFinishReason in reverse:
	// only the max_tokens case has a Responses-side incomplete representation
	const stopReason = mapFinishReason(finishReason);
	const incomplete = stopReason === "max_tokens";

	const usage = data.usage as Record<string, unknown> | undefined;
	const result: ResponsesResponseBody = {
		id: toResponsesId(data.id, "resp"),
		object: "response",
		created_at: (data.created as number) ?? Math.floor(Date.now() / 1000),
		status: incomplete ? "incomplete" : "completed",
		model: data.model as string,
		output,
		incomplete_details: incomplete ? { reason: "max_output_tokens" } : null,
	};
	if (usage && typeof usage === "object") {
		result.usage = chatUsageToResponses(usage);
	}
	return result;
}

/**
 * Creates a TransformStream that converts OpenAI chat completion SSE chunks
 * into Responses API SSE events (responses inbound + openai target, streaming).
 *
 * - `data: [DONE]` is consumed as the end signal and never forwarded
 *   (Responses SSE terminates via response.completed).
 * - usage is emitted only on response.completed, with all three counters
 *   present (zeros when the upstream sent none — spec §3.1 last-wins).
 * - delta.reasoning_content surfaces as response.reasoning_summary_text.delta
 *   inside a reasoning output item.
 * - An in-stream upstream error payload emits response.failed and swallows
 *   the rest (spec §3.5 philosophy: explicit termination beats hanging).
 */
export function createOpenaiToResponsesStreamTransform(): TransformStream<
	Uint8Array,
	Uint8Array
> {
	let buffer = "";
	let sequenceNumber = 0;
	let responseId = "";
	let model = "";
	const createdAt = Math.floor(Date.now() / 1000);
	let sentCreated = false;
	let finished = false;
	let finishReason: string | null = null;
	let usage: Record<string, unknown> | undefined;
	const items: ResponsesStreamItem[] = [];
	const itemByChatToolIndex = new Map<number, ResponsesStreamItem>();
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	const emit = (
		controller: TransformStreamDefaultController<Uint8Array>,
		event: Record<string, unknown>,
	): void => {
		event.sequence_number = sequenceNumber++;
		controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
	};

	const ensureCreated = (
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		if (sentCreated) {
			return;
		}
		sentCreated = true;
		if (!responseId) {
			responseId = `resp_${crypto.randomUUID()}`;
		}
		emit(controller, {
			type: "response.created",
			response: {
				id: responseId,
				object: "response",
				created_at: createdAt,
				model,
				status: "in_progress",
				output: [],
			},
		});
	};

	const itemAddedEnvelope = (
		item: ResponsesStreamItem,
	): Record<string, unknown> => {
		if (item.kind === "message") {
			return {
				type: "message",
				id: item.itemId,
				status: "in_progress",
				role: "assistant",
				content: [],
			};
		}
		if (item.kind === "reasoning") {
			return { type: "reasoning", id: item.itemId, summary: [] };
		}
		return {
			type: "function_call",
			id: item.itemId,
			call_id: item.callId,
			name: item.name ?? "",
			arguments: "",
			status: "in_progress",
		};
	};

	const itemDoneEnvelope = (
		item: ResponsesStreamItem,
	): Record<string, unknown> => {
		if (item.kind === "message") {
			return {
				type: "message",
				id: item.itemId,
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", text: item.text, annotations: [] }],
			};
		}
		if (item.kind === "reasoning") {
			return {
				type: "reasoning",
				id: item.itemId,
				summary: item.text ? [{ type: "summary_text", text: item.text }] : [],
			};
		}
		return {
			type: "function_call",
			id: item.itemId,
			call_id: item.callId,
			name: item.name ?? "",
			arguments: item.text,
			status: "completed",
		};
	};

	const addItem = (
		controller: TransformStreamDefaultController<Uint8Array>,
		item: ResponsesStreamItem,
	): void => {
		item.outputIndex = items.length;
		items.push(item);
		emit(controller, {
			type: "response.output_item.added",
			output_index: item.outputIndex,
			item: itemAddedEnvelope(item),
		});
	};

	const emitTerminal = (
		controller: TransformStreamDefaultController<Uint8Array>,
		failed: { code: unknown; message: unknown } | null,
	): void => {
		if (finished) {
			return;
		}
		finished = true;
		ensureCreated(controller);
		for (const item of items) {
			emit(controller, {
				type: "response.output_item.done",
				output_index: item.outputIndex,
				item: itemDoneEnvelope(item),
			});
		}
		if (failed) {
			console.warn("[format-converter] upstream stream error", {
				error_type: typeof failed.code === "string" ? failed.code : "unknown",
				error_message: typeof failed.message === "string" ? failed.message : "",
			});
			emit(controller, {
				type: "response.failed",
				response: {
					id: responseId,
					object: "response",
					created_at: createdAt,
					model,
					status: "failed",
					error: {
						code: failed.code ?? "upstream_error",
						message: failed.message ?? "upstream stream error",
					},
					output: items.map(itemDoneEnvelope),
					usage: chatUsageToResponses(usage),
				},
			});
			return;
		}
		// mapFinishReason inverse of responsesFinishReason: only the max_tokens
		// case has a Responses-side incomplete representation
		const stopReason = mapFinishReason(finishReason);
		const incomplete = stopReason === "max_tokens";
		emit(controller, {
			type: "response.completed",
			response: {
				id: responseId,
				object: "response",
				created_at: createdAt,
				model,
				status: incomplete ? "incomplete" : "completed",
				incomplete_details: incomplete ? { reason: "max_output_tokens" } : null,
				output: items.map(itemDoneEnvelope),
				usage: chatUsageToResponses(usage),
			},
		});
	};

	const ensureMessageItem = (
		controller: TransformStreamDefaultController<Uint8Array>,
	): ResponsesStreamItem => {
		const existing = items.find((item) => item.kind === "message");
		if (existing) {
			return existing;
		}
		const item: ResponsesStreamItem = {
			kind: "message",
			outputIndex: -1,
			itemId: `msg_${crypto.randomUUID()}`,
			text: "",
		};
		addItem(controller, item);
		return item;
	};

	const ensureReasoningItem = (
		controller: TransformStreamDefaultController<Uint8Array>,
	): ResponsesStreamItem => {
		const existing = items.find((item) => item.kind === "reasoning");
		if (existing) {
			return existing;
		}
		const item: ResponsesStreamItem = {
			kind: "reasoning",
			outputIndex: -1,
			itemId: `rs_${crypto.randomUUID()}`,
			text: "",
		};
		addItem(controller, item);
		return item;
	};

	const handleChunk = (
		data: Record<string, unknown>,
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		// In-stream upstream error payload → response.failed, then swallow the rest
		if (data.error && typeof data.error === "object") {
			const err = data.error as Record<string, unknown>;
			emitTerminal(controller, { code: err.code, message: err.message });
			return;
		}
		if (finished) {
			return;
		}
		if (!responseId && typeof data.id === "string" && data.id) {
			responseId = toResponsesId(data.id, "resp");
		}
		if (!model && typeof data.model === "string") {
			model = data.model;
		}

		const choices = data.choices as Array<Record<string, unknown>> | undefined;
		const firstChoice = choices?.[0];
		const delta = firstChoice?.delta as Record<string, unknown> | undefined;
		const chunkFinish = firstChoice?.finish_reason;
		if (typeof chunkFinish === "string" && chunkFinish) {
			finishReason = chunkFinish;
		}
		const chunkUsage = data.usage as Record<string, unknown> | undefined;
		if (chunkUsage && typeof chunkUsage === "object") {
			usage = chunkUsage;
		}

		ensureCreated(controller);

		if (!delta) {
			// usage-only terminal chunk (choices: []) or otherwise empty
			return;
		}

		// reasoning increments surface as reasoning summary text deltas
		const reasoningDelta = delta.reasoning_content;
		if (typeof reasoningDelta === "string" && reasoningDelta) {
			const item = ensureReasoningItem(controller);
			item.text += reasoningDelta;
			emit(controller, {
				type: "response.reasoning_summary_text.delta",
				item_id: item.itemId,
				output_index: item.outputIndex,
				summary_index: 0,
				delta: reasoningDelta,
			});
		}

		const contentDelta = delta.content;
		if (typeof contentDelta === "string" && contentDelta) {
			const item = ensureMessageItem(controller);
			item.text += contentDelta;
			emit(controller, {
				type: "response.output_text.delta",
				item_id: item.itemId,
				output_index: item.outputIndex,
				content_index: 0,
				delta: contentDelta,
			});
		}

		// tool_calls increments (index-keyed) aggregate into distinct
		// function_call items
		const toolCalls = delta.tool_calls as
			| Array<Record<string, unknown>>
			| undefined;
		if (Array.isArray(toolCalls)) {
			for (const tc of toolCalls) {
				const chatIndex = (tc.index as number) ?? 0;
				const fn = tc.function as Record<string, unknown> | undefined;
				let item = itemByChatToolIndex.get(chatIndex);
				if (!item && tc.id && fn?.name != null) {
					item = {
						kind: "function_call",
						outputIndex: -1,
						itemId: `fc_${crypto.randomUUID()}`,
						callId: (tc.id as string) ?? `call_${crypto.randomUUID()}`,
						name: (fn.name as string) ?? "",
						text: "",
					};
					itemByChatToolIndex.set(chatIndex, item);
					addItem(controller, item);
				}
				if (!item) {
					continue;
				}
				const argsDelta = fn?.arguments;
				if (typeof argsDelta === "string" && argsDelta) {
					item.text += argsDelta;
					emit(controller, {
						type: "response.function_call_arguments.delta",
						item_id: item.itemId,
						output_index: item.outputIndex,
						delta: argsDelta,
					});
				}
			}
		}
	};

	return new TransformStream({
		transform(chunk, controller) {
			buffer += decoder.decode(chunk, { stream: true });
			let newlineIndex = buffer.indexOf("\n");

			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);

				if (!line.startsWith("data:")) {
					newlineIndex = buffer.indexOf("\n");
					continue;
				}

				const payload = line.slice(5).trim();
				if (!payload) {
					newlineIndex = buffer.indexOf("\n");
					continue;
				}
				if (payload === "[DONE]") {
					// End signal only — Responses SSE terminates via response.completed
					emitTerminal(controller, null);
					newlineIndex = buffer.indexOf("\n");
					continue;
				}

				try {
					const data = JSON.parse(payload) as Record<string, unknown>;
					if (data && typeof data === "object") {
						handleChunk(data, controller);
					}
				} catch {
					// Skip invalid JSON
				}

				newlineIndex = buffer.indexOf("\n");
			}
		},
		flush(controller) {
			// Upstream ended without [DONE]: terminate explicitly rather than
			// leaving the client hanging (spec §3.5 philosophy)
			emitTerminal(controller, null);
		},
	});
}

// --- Pivot: responses ↔ anthropic composed via the chat hub (2026-10-27) ---
//
// The two diagonal edges of the routing matrix are NOT new single-hop
// converters — each is a pure composition of the existing eight primitives
// above (design.md §1: zero new conversion logic). The intermediate chat
// shape is the contract both sides already honor (spec §3.1 single terminal
// usage chunk, §3.5 [DONE] exactly once, §3.6 [DONE] consumed as a bare end
// signal), which is what makes the two-hop composition lossless at the seam.
//
// Known lossy surfaces (declared, all inherited from the legs — never new):
// - anthropic cache_creation folds into the chat prompt total and is not
//   separately recoverable (responses clients see it only inside
//   input_tokens; usage_logs.cache_creation_tokens stays NULL on this path).
// - thinking signatures / redacted_thinking never round-trip (existing
//   chat↔anthropic limitation).
// - responses stateful fields (store / previous_response_id / …) are dropped
//   by responsesToOpenaiRequest as before.
// - chat→anthropic cannot split cache_read/creation back out of a chat total
//   (existing convention: "cannot split exactly, don't").

/**
 * Converts an OpenAI Responses API request body into an Anthropic Messages
 * request body (responses inbound + anthropic target, the pivot request leg):
 * `responsesToOpenaiRequest` → `openaiToAnthropicRequest`, so
 * `reasoning.effort` rides through as `reasoning_effort` and lands as a
 * thinking budget.
 */
export function responsesToAnthropicRequest(
	body: ResponsesRequest,
): AnthropicRequest {
	return openaiToAnthropicRequest(responsesToOpenaiRequest(body));
}

/**
 * Converts an Anthropic Messages request body into an OpenAI Responses API
 * request body (anthropic inbound + responses target, the pivot request leg):
 * `anthropicToOpenaiRequest` → `openaiToResponsesRequest`.
 */
export function anthropicToResponsesRequest(
	body: AnthropicRequest,
): ResponsesRequest {
	return openaiToResponsesRequest(anthropicToOpenaiRequest(body));
}

/**
 * Converts an Anthropic Messages API response body into an OpenAI Responses
 * API response body (responses inbound + anthropic target, non-streaming):
 * `anthropicToOpenaiResponse` → `openaiToResponsesResponse`. Cache_read
 * survives via prompt_tokens_details → input_tokens_details; cache_creation
 * stays folded into the totals (declared loss above).
 */
export function anthropicToResponsesResponse(
	anthropicBody: Record<string, unknown>,
): ResponsesResponseBody {
	return openaiToResponsesResponse(anthropicToOpenaiResponse(anthropicBody));
}

/**
 * Converts an OpenAI Responses API response body into an Anthropic Messages
 * API response body (anthropic inbound + responses target, non-streaming):
 * `responsesToChatResponse` → `openaiToAnthropicResponse`. Usage degrades to
 * {input_tokens, output_tokens} totals — cache details have no exact
 * chat→anthropic split (existing convention, no new accounting).
 */
export function responsesToAnthropicResponse(
	responsesBody: ResponsesResponseBody,
): Record<string, unknown> {
	return openaiToAnthropicResponse(responsesToChatResponse(responsesBody));
}

// Gemini diagonal (task 11-06-gemini-outbound-format, design D2): the same
// composition rule — responses inbound reaches the gemini spoke through the
// chat hub. The gemini primitives live at the end of this file (function
// declarations, so the order does not matter). Streaming is not a helper
// either: pipeThrough createGeminiToOpenaiStreamTransform →
// createOpenaiToResponsesStreamTransform at the wiring point.

/**
 * Converts an OpenAI Responses API request body into a Gemini generateContent
 * request body (responses inbound + gemini target, the two-hop request leg):
 * `responsesToOpenaiRequest` → `openaiToGeminiRequest`, so `reasoning.effort`
 * rides through as `reasoning_effort` and lands as a thinkingLevel.
 */
export function responsesToGeminiRequest(
	body: ResponsesRequest,
): Record<string, unknown> {
	return openaiToGeminiRequest(responsesToOpenaiRequest(body));
}

/**
 * Converts a Gemini GenerateContentResponse body into an OpenAI Responses API
 * response body (responses inbound + gemini target, non-streaming):
 * `geminiToOpenaiResponse` → `openaiToResponsesResponse`. cached survives via
 * prompt_tokens_details → input_tokens_details and thoughts via
 * completion_tokens_details → output_tokens_details. The chat-only
 * `finish_message` note has no Responses carrier and is dropped here — a
 * non-STOP / MAX_TOKENS finishReason reads as a plain completed response
 * (declared loss, design D6).
 */
export function geminiToResponsesResponse(
	geminiBody: Record<string, unknown>,
): ResponsesResponseBody {
	return openaiToResponsesResponse(geminiToOpenaiResponse(geminiBody));
}

/**
 * The `;`-joined string signatures of an anthropic assistant message's
 * `thinking` blocks, in block order. Only string signatures count — a
 * `redacted_thinking` block (it carries `data`, not a signature), a block with
 * a non-string or empty signature, and a message with string content
 * contribute nothing. Never throws.
 */
function joinThinkingSignatures(content: AnthropicMessage["content"]): string {
	if (typeof content === "string" || !Array.isArray(content)) {
		return "";
	}
	const signatures: string[] = [];
	for (const block of content) {
		if (
			isRecord(block) &&
			block.type === "thinking" &&
			typeof block.signature === "string" &&
			block.signature !== ""
		) {
			signatures.push(block.signature);
		}
	}
	return signatures.join(";");
}

/**
 * Converts an Anthropic Messages API request body into a Gemini generateContent
 * request body (anthropic inbound + gemini target, the two-hop request leg):
 * `anthropicToOpenaiRequest` → `openaiToGeminiRequest`, with the thought
 * signatures threaded through in between (design D13).
 *
 * The hub skips `thinking` blocks, so their `signature` fields — the only
 * carrier a client echoes back verbatim — must be re-attached. Every anthropic
 * assistant message yields exactly one chat assistant message (no merge, no
 * drop), so the two zip by position: the signatures of ALL `thinking` blocks
 * anywhere in an assistant content become that chat message's internal
 * `thought_signature`, which openaiToGeminiRequest decodes and replays onto the
 * matching functionCall / last part. Should the counts ever differ nothing is
 * attached (a guessed alignment could put a signature on the wrong part) and
 * one warning is logged. The field exists between the two hops only.
 *
 * Not read here, as everywhere in the hub: `body.thinking` — no thinkingLevel
 * is sent and the upstream thinks dynamically (design D5, declared gap).
 */
export function anthropicToGeminiRequest(
	body: AnthropicRequest,
): Record<string, unknown> {
	const chat = anthropicToOpenaiRequest(body);
	const anthropicAssistants = (body.messages ?? []).filter(
		(message) => message.role === "assistant",
	);
	const chatAssistants = (chat.messages ?? []).filter(
		(message) => message.role === "assistant",
	);
	if (anthropicAssistants.length !== chatAssistants.length) {
		console.warn("[format-converter] skipped thought signature carriers", {
			reason: "assistant_message_count_mismatch",
			anthropic: anthropicAssistants.length,
			chat: chatAssistants.length,
		});
	} else {
		for (const [index, message] of anthropicAssistants.entries()) {
			const carrier = joinThinkingSignatures(message.content);
			if (carrier !== "") {
				chatAssistants[index].thought_signature = carrier;
			}
		}
	}
	return openaiToGeminiRequest(chat);
}

/**
 * Converts a Gemini GenerateContentResponse body into an Anthropic Messages
 * API response body (anthropic inbound + gemini target, non-streaming): the
 * two hops `geminiToOpenaiResponse` → `openaiToAnthropicResponse`, then the
 * thought-signature carrier the hops cannot carry (design D13).
 *
 * The hub emits no thinking block and `thoughtSignature` never enters the
 * chat shape, so a client would have nothing to echo back. When the response
 * carries signatures, exactly ONE `thinking` block is prepended to the content:
 *   - `signature` — the carrier of every signature collected from the response
 *     (collectGeminiThoughtSignatures: one `fc` per signed call keyed by its
 *     chat tool call id, plus the last non-call signature as `fin`);
 *   - `thinking` — the response's reasoning_content, "" when it has none.
 * The block is the FIRST content block here and the LAST one in the stream
 * transform; the replay side scans an assistant content for thinking blocks
 * wherever they sit. No signatures → the hub's output, untouched: no block,
 * byte for byte the pre-D13 behavior.
 *
 * Usage (design D11): the hub's `openaiToAnthropicResponse` carries only the
 * OpenAI total (`input_tokens` = prompt_tokens), which would drop the cached
 * read — the diagonal would be billed without the cache discount. When the
 * chat usage carries a splittable `prompt_tokens_details.cached_tokens`
 * (splitChatCachedTokens: finite, clamped into range, a reported 0 emitted as
 * 0), `usage` is rewritten with Anthropic semantics: `input_tokens` = prompt −
 * cached, `cache_read_input_tokens` = cached, `output_tokens` unchanged. Gemini
 * has cache reads only, so the number is exact. Without a cached counter the
 * usage is the hub's, untouched.
 */
export function geminiToAnthropicResponse(
	geminiBody: Record<string, unknown>,
): Record<string, unknown> {
	const chat = geminiToOpenaiResponse(geminiBody);
	const result = openaiToAnthropicResponse(chat);
	const chatUsage = chat.usage as Record<string, unknown> | undefined;
	const split = splitChatCachedTokens(chatUsage);
	if (split) {
		result.usage = {
			input_tokens: split.inputTokens,
			cache_read_input_tokens: split.cacheReadTokens,
			output_tokens: (chatUsage?.completion_tokens as number) ?? 0,
		};
	}
	const tokens = collectGeminiThoughtSignatures(geminiBody);
	if (tokens.length === 0) {
		return result;
	}
	const choices = chat.choices as Array<Record<string, unknown>> | undefined;
	const message = choices?.[0]?.message as Record<string, unknown> | undefined;
	const reasoning =
		typeof message?.reasoning_content === "string"
			? message.reasoning_content
			: "";
	// openaiToAnthropicResponse always builds a non-empty content array.
	(result.content as AnthropicContentBlock[]).unshift({
		type: "thinking",
		thinking: reasoning,
		signature: encodeThoughtSignatureCarrier(tokens),
	});
	return result;
}

// Developer 角色透传归一化（settings 开关 normalize_developer_role）：
// 与 openaiToAnthropicRequest / convertResponsesInputItem 的既有 developer
// 处理语义刻意不同——那两处是「hoist + 拼接 + 消息消失」（为单 system 字段
// 协议设计：Anthropic 顶层 system / Responses instructions），多模态 part
// 会被压成纯文本、消息移出原位、多条合并。透传归一化是「原位改名」：
// 保序、保内容（含多模态 part 与空内容）、不移动位置、不合并——openai
// chat 协议允许多条 system，改名是最小侵入且对上游无损的兼容手段。
// 两者在各自的合法消费场景互不可替代，不复用。

/**
 * Chat completions 体：`messages` 数组中 `role === "developer"` 的消息原位
 * 改名为 `"system"`。内容零接触（不碰 content / 多模态 part，空内容保留），
 * 位置不动，不合并相邻 system，不触碰 `tool` 等其他角色；messages 缺失或
 * 非数组时 no-op。直接 mutate 传入对象（调用方总在 per-call 副本上操作，
 * 见 proxy.ts buildChannelRequest 的 bodyCopy 模式）。
 * 返回是否发生了修改——false 时调用方应回退字节级透传（不重序列化）。
 */
export function normalizeChatDeveloperRole(
	body: Record<string, unknown>,
): boolean {
	const messages = body.messages;
	if (!Array.isArray(messages)) {
		return false;
	}
	let changed = false;
	for (const msg of messages) {
		if (
			msg &&
			typeof msg === "object" &&
			(msg as Record<string, unknown>).role === "developer"
		) {
			(msg as Record<string, unknown>).role = "system";
			changed = true;
		}
	}
	return changed;
}

/**
 * Responses 体：`input` 数组中 `type === "message" && role === "developer"`
 * 的 item 原位改名为 `"system"`。`function_call` / `function_call_output` /
 * `reasoning` 等非 message item 不命中；input 缺失或非数组时原样 no-op
 * （不崩溃）。mutate 语义与返回值约定同 normalizeChatDeveloperRole。
 */
export function normalizeResponsesDeveloperRole(
	body: Record<string, unknown>,
): boolean {
	const input = body.input;
	if (!Array.isArray(input)) {
		return false;
	}
	let changed = false;
	for (const item of input) {
		if (
			item &&
			typeof item === "object" &&
			(item as Record<string, unknown>).type === "message" &&
			(item as Record<string, unknown>).role === "developer"
		) {
			(item as Record<string, unknown>).role = "system";
			changed = true;
		}
	}
	return changed;
}

// --- Gemini (native generateContent) outbound converters ---
//
// Target format `gemini` (task 11-06-gemini-outbound-format, design D5): the
// chat-hub request → Gemini generateContent body. Gemini is only ever a
// target — inbound stays chat / responses / anthropic, the latter two reach
// this section already flattened onto the chat hub — so everything below is a
// pure target converter over a chat-completions shaped body.
//
// Output contract:
//   { systemInstruction?, contents, tools?, toolConfig?, generationConfig? }
// lowerCamelCase keys only. The model is NOT part of the body (it goes into
// the URL path) and streaming is selected by the URL method, so neither `model`
// nor `stream` is emitted. Every field is whitelisted: one without a chat-side
// mapping is dropped rather than guessed, and an unusable part is dropped with
// a `[format-converter]` warning instead of failing the whole request (spec
// §3.4). The input body is never mutated — it is shared across retry rounds
// and channels.

type GeminiPart = Record<string, unknown>;

/** Gemini Content; `role` is only ever "user" or "model" (API reference Content.role). */
type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

/**
 * One assistant `tool_calls` entry, kept to pair a turn's tool results with
 * their function and to fix the functionResponse order.
 */
type GeminiToolCallRef = {
	id: string;
	name: string;
	/** Ordinal inside its assistant message — the functionResponse order. */
	order: number;
	/**
	 * Id replay (design D5, tightened 2026-11-26): true only when the id is not
	 * gateway-generated AND the assistant message decoded at least one valid
	 * thought-signature token (design D13). It is then written to BOTH the
	 * replayed functionCall.id and the matching functionResponse.id. Without a
	 * carrier the gateway cannot tell a Gemini id from an id another upstream
	 * produced before a channel switch (OpenAI `call_9KvJ…`, Anthropic
	 * `toolu_…`), so neither side gets one.
	 */
	writeId: boolean;
};

// reasoning_effort → generationConfig.thinkingConfig.thinkingLevel: a verbatim
// discrete mapping, NO clamping (design D5, 2026-11-25). The key set equals
// EFFORT_BUDGET_RATIOS; `max` shares `xhigh`. Values are the API-reference
// UPPER-CASE enum strings (research Q1.1) — the guide's REST examples spell
// them lower-case and whether both are accepted is undocumented, so the anchor
// tests pin the upper-case form. A level the model does not support is a
// transparent upstream 400 (request-level: no cooldown / retry / failover).
// thinkingBudget is never emitted (deprecated; 400 alongside thinkingLevel).
const GEMINI_THINKING_LEVELS: ReadonlyMap<string, string> = new Map([
	["minimal", "MINIMAL"],
	["low", "LOW"],
	["medium", "MEDIUM"],
	["high", "HIGH"],
	["xhigh", "XHIGH"],
	["max", "XHIGH"],
]);

// Tool-call ids the gateway's response converters generate when the upstream
// returned none. They are not upstream ids, so they are replayed on neither
// side. Every other id is only a CANDIDATE upstream functionCall.id: it is
// written when — and only when — the assistant message carries a decoded
// thought-signature carrier (design D5 / D13).
const GEMINI_GATEWAY_TOOL_CALL_ID = /^call_\d+$/;

// Fields of the Gemini request shape itself. Supplied inside a chat body they
// have no chat-side carrier and are neither merged nor passed through (design
// D5): dropped once in aggregate with a warning.
const GEMINI_SHAPED_REQUEST_KEYS = [
	"contents",
	"systemInstruction",
	"system_instruction",
	"generationConfig",
	"generation_config",
	"safetySettings",
	"safety_settings",
	"toolConfig",
	"tool_config",
	"cachedContent",
	"cached_content",
];

// Gemini Schema is JSON Schema with `type` as an UPPER-CASE enum (STRING,
// NUMBER, …) instead of the lower-case JSON-Schema keyword value.
const GEMINI_SCHEMA_TYPES: ReadonlyMap<string, string> = new Map([
	["string", "STRING"],
	["number", "NUMBER"],
	["integer", "INTEGER"],
	["boolean", "BOOLEAN"],
	["array", "ARRAY"],
	["object", "OBJECT"],
	["null", "NULL"],
]);

// Keywords whose value carries sub-schemas. Only these are walked; every
// other keyword (enum, const, default, examples, required, …) is copied
// verbatim and never descended into.
//   single — one sub-schema (items / additionalProperties may also be a bare
//            boolean, draft-07 items an array of sub-schemas)
//   array  — a list of sub-schemas
//   map    — name → sub-schema
const GEMINI_SCHEMA_SINGLE_KEYS = new Set([
	"items",
	"additionalProperties",
	"additionalItems",
	"unevaluatedProperties",
	"unevaluatedItems",
	"contains",
	"propertyNames",
	"not",
	"if",
	"then",
	"else",
]);
const GEMINI_SCHEMA_ARRAY_KEYS = new Set([
	"allOf",
	"anyOf",
	"oneOf",
	"prefixItems",
]);
const GEMINI_SCHEMA_MAP_KEYS = new Set([
	"properties",
	"patternProperties",
	"dependentSchemas",
	"definitions",
	"$defs",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A string `type` only. Array-typed `type` never reaches this helper: a
// non-empty one is a union and is rewritten by rewriteGeminiSchemaUnion
// before the plain walk, an empty one falls through verbatim.
function normalizeGeminiSchemaType(value: unknown): unknown {
	if (typeof value === "string") {
		return GEMINI_SCHEMA_TYPES.get(value.toLowerCase()) ?? value;
	}
	return value;
}

// Recursion guard (untrusted input): the walk is recursive while JSON.parse is
// not, so a client-supplied schema can nest arbitrarily deep. Without a bound
// the walk overflows the stack (RangeError at a few thousand levels) and
// buildChannelRequest — called outside the proxy route's try — lets it escape
// as a 500. Past this depth the sub-schema is copied through untouched (its
// `type` casing is left as sent) with one warning: fail-open, the upstream
// decides. No real tool schema comes near this depth.
const GEMINI_SCHEMA_MAX_DEPTH = 64;

function normalizeGeminiSchemaValue(value: unknown, depth: number): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => normalizeGeminiSchemaAt(item, depth + 1));
	}
	return isRecord(value) ? normalizeGeminiSchemaAt(value, depth + 1) : value;
}

/**
 * Walks one schema keyword's value by the rules of normalizeGeminiSchema
 * (sub-schema-bearing keywords are descended into, everything else is copied
 * verbatim). `type` and `nullable` are not handled here — the caller places
 * the former and the latter is never emitted.
 */
function normalizeGeminiSchemaKeyword(
	key: string,
	value: unknown,
	depth: number,
): unknown {
	if (GEMINI_SCHEMA_SINGLE_KEYS.has(key)) {
		return normalizeGeminiSchemaValue(value, depth);
	}
	if (GEMINI_SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
		return value.map((item) => normalizeGeminiSchemaAt(item, depth + 1));
	}
	if (GEMINI_SCHEMA_MAP_KEYS.has(key) && isRecord(value)) {
		const entries = Object.entries(value).map(
			([name, subSchema]): [string, unknown] => [
				name,
				normalizeGeminiSchemaAt(subSchema, depth + 1),
			],
		);
		return Object.fromEntries(entries);
	}
	return value;
}

/**
 * Rewrites a nullable schema onto Gemini's single-value `type` enum (design
 * D5, "可空类型改写"): an array-typed `type` (["string","null"]) is rejected
 * upstream, and Gemini has no `nullable` keyword. The result is
 * `anyOf: [{ type: <member>, …other keywords }, …one branch per further
 * non-null member, { type: "NULL" } when null is admitted]`. The other
 * keywords are walked by the keyword rules and attached to the first branch
 * only; a single branch is emitted inline (a one-member union is just that
 * type). With `nullable: true` and no `type` of its own, the schema itself is
 * the non-null branch.
 * Returns null when there is nothing to rewrite — a degenerate empty `type`
 * array without `nullable` — so the caller falls back to the plain walk.
 */
function rewriteGeminiSchemaUnion(
	schema: Record<string, unknown>,
	typeValue: unknown,
	nullable: boolean,
	depth: number,
): Record<string, unknown> | null {
	const typeIsUnion = typeof typeValue === "string" || Array.isArray(typeValue);
	const siblings: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (key === "nullable" || (key === "type" && typeIsUnion)) {
			continue;
		}
		siblings[key] =
			key === "type" ? value : normalizeGeminiSchemaKeyword(key, value, depth);
	}
	if (!typeIsUnion) {
		return { anyOf: [siblings, { type: "NULL" }] };
	}

	let admitsNull = nullable;
	const types: unknown[] = [];
	for (const member of Array.isArray(typeValue) ? typeValue : [typeValue]) {
		if (typeof member === "string" && member.toLowerCase() === "null") {
			admitsNull = true;
		} else {
			types.push(normalizeGeminiSchemaType(member));
		}
	}
	if (admitsNull) {
		types.push("NULL");
	}
	if (types.length === 0) {
		return null;
	}
	const branches = types.map((type, index) =>
		index === 0 ? { type, ...siblings } : { type },
	);
	return branches.length === 1 ? branches[0] : { anyOf: branches };
}

/**
 * Rewrites a JSON Schema into Gemini's Schema casing: every schema `type`
 * becomes the UPPER-CASE enum (string → STRING, integer → INTEGER, null →
 * NULL, …), recursively through the keywords that carry sub-schemas (items,
 * properties, anyOf / oneOf / allOf, $defs, additionalProperties, …). Any
 * other keyword — enum, const, default, examples, required, description — is
 * copied verbatim and never descended into, so a `type` key inside a default
 * value or an enum member stays data. A nullable type (array-typed `type` or
 * `nullable: true`) is rewritten into anyOf first — see
 * rewriteGeminiSchemaUnion; `nullable` itself is never emitted. The structure
 * is otherwise untouched.
 * Never mutates the input; a non-object input yields {}. Shared by
 * tools[].function.parameters and response_format json_schema.
 */
export function normalizeGeminiSchema(
	schema: unknown,
): Record<string, unknown> {
	return normalizeGeminiSchemaAt(schema, 0);
}

function normalizeGeminiSchemaAt(
	schema: unknown,
	depth: number,
): Record<string, unknown> {
	if (!isRecord(schema)) {
		return {};
	}
	if (depth >= GEMINI_SCHEMA_MAX_DEPTH) {
		console.warn("[format-converter] schema nesting too deep, copied as is", {
			maxDepth: GEMINI_SCHEMA_MAX_DEPTH,
		});
		return { ...schema };
	}
	if (Array.isArray(schema.type) || schema.nullable === true) {
		const rewritten = rewriteGeminiSchemaUnion(
			schema,
			schema.type,
			schema.nullable === true,
			depth,
		);
		if (rewritten) {
			return rewritten;
		}
	}
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (key === "nullable") {
			// No such Gemini keyword. `true` was already rewritten into anyOf
			// above; any other value carries no information (false is the
			// default) — the key is dropped either way.
			continue;
		}
		result[key] =
			key === "type"
				? normalizeGeminiSchemaType(value)
				: normalizeGeminiSchemaKeyword(key, value, depth);
	}
	return result;
}

/**
 * Maps an extracted reasoning effort onto a Gemini thinkingLevel, or null
 * when no thinkingConfig may be sent at all: "none", numeric budgets and
 * unknown strings have no Gemini level. Verbatim — never clamped.
 */
function resolveGeminiThinkingLevel(
	effort: string | number | null,
): string | null {
	if (typeof effort !== "string") {
		return null;
	}
	return GEMINI_THINKING_LEVELS.get(effort) ?? null;
}

/**
 * Joins a message's string or text-part content (Anthropic leg convention:
 * system parts with "\n", tool results with "").
 */
function joinGeminiText(content: unknown, separator: string): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.map((item) =>
			isRecord(item) && typeof item.text === "string" ? item.text : "",
		)
		.join(separator);
}

function convertContentPartToGemini(part: unknown): GeminiPart | null {
	if (!isRecord(part)) {
		return null;
	}
	switch (part.type) {
		case "text":
			// Non-string text degrades to an empty string instead of dropping the
			// part (same convention as the Anthropic leg)
			return { text: typeof part.text === "string" ? part.text : "" };
		case "image_url":
			return convertImageUrlPartToGemini(part);
		case "input_audio":
			return convertInputAudioPartToGemini(part);
		case "file":
			return convertFilePartToGemini(part);
		default:
			console.warn("[format-converter] dropped unknown content part", {
				partType: String(part.type),
			});
			return null;
	}
}

function convertImageUrlPartToGemini(
	part: Record<string, unknown>,
): GeminiPart | null {
	const imageUrl = part.image_url;
	let url: unknown;
	if (typeof imageUrl === "string") {
		url = imageUrl;
	} else if (isRecord(imageUrl)) {
		url = imageUrl.url;
	} else {
		url = undefined;
	}
	if (typeof url !== "string" || url === "") {
		console.warn("[format-converter] dropped unusable image_url part", {
			reason: "missing_url",
		});
		return null;
	}
	if (/^https?:\/\//i.test(url)) {
		// No mimeType: it cannot be derived from a URL without guessing (design
		// D5). Whether an upstream accepts an http(s) fileUri is upstream
		// behaviour (design risk #3) — the gateway only fixes the shape.
		return { fileData: { fileUri: url } };
	}
	const dataUrl = parseBase64DataUrl(url);
	if (
		dataUrl &&
		dataUrl.data !== "" &&
		dataUrl.mediaType.toLowerCase().startsWith("image/")
	) {
		return {
			inlineData: {
				mimeType: dataUrl.mediaType.toLowerCase(),
				data: dataUrl.data,
			},
		};
	}
	console.warn("[format-converter] dropped unusable image_url part", {
		reason: "unsupported_url_scheme_or_media_type",
	});
	return null;
}

function convertInputAudioPartToGemini(
	part: Record<string, unknown>,
): GeminiPart | null {
	const audio = part.input_audio;
	if (!isRecord(audio) || typeof audio.data !== "string" || audio.data === "") {
		console.warn("[format-converter] dropped unusable input_audio part", {
			reason: "missing_data",
		});
		return null;
	}
	// `data` is raw base64 with the codec in `format` ("wav" / "mp3"); a data
	// URL carries its own media type and wins.
	const dataUrl = /^data:/i.test(audio.data)
		? parseBase64DataUrl(audio.data)
		: null;
	let mimeType = dataUrl ? dataUrl.mediaType.toLowerCase() : "";
	const data = dataUrl ? dataUrl.data : audio.data;
	if (mimeType === "" && typeof audio.format === "string") {
		const format = audio.format.trim().toLowerCase();
		if (format !== "") {
			mimeType = format.includes("/") ? format : `audio/${format}`;
		}
	}
	if (data === "" || !mimeType.startsWith("audio/")) {
		console.warn("[format-converter] dropped unusable input_audio part", {
			reason: "unsupported_audio_format",
		});
		return null;
	}
	return { inlineData: { mimeType, data } };
}

function convertFilePartToGemini(
	part: Record<string, unknown>,
): GeminiPart | null {
	const file = part.file;
	if (isRecord(file)) {
		const fileData = typeof file.file_data === "string" ? file.file_data : "";
		const filename = typeof file.filename === "string" ? file.filename : "";
		if (fileData !== "") {
			const dataUrl = parseBase64DataUrl(fileData);
			if (
				dataUrl &&
				dataUrl.data !== "" &&
				dataUrl.mediaType.toLowerCase() === "application/pdf"
			) {
				return {
					inlineData: { mimeType: "application/pdf", data: dataUrl.data },
				};
			}
			if (
				!fileData.startsWith("data:") &&
				filename.toLowerCase().endsWith(".pdf")
			) {
				return { inlineData: { mimeType: "application/pdf", data: fileData } };
			}
		}
	}
	// Only base64 PDF documents are supported (design D5)
	console.warn("[format-converter] dropped unusable file part", {
		reason: "only_base64_pdf_is_supported",
	});
	return null;
}

/**
 * Converts a chat user message content (string or part array) into Gemini
 * parts. Unusable parts are dropped with a warning instead of failing the
 * whole request; fully-dropped or empty content falls back to one empty text
 * part, mirroring the Anthropic leg's empty-block fallback.
 */
function convertUserContentToGemini(content: unknown): GeminiPart[] {
	if (typeof content === "string") {
		return [{ text: content }];
	}
	const parts: GeminiPart[] = [];
	for (const part of Array.isArray(content) ? content : []) {
		const converted = convertContentPartToGemini(part);
		if (converted) {
			parts.push(converted);
		}
	}
	if (parts.length === 0) {
		parts.push({ text: "" });
	}
	return parts;
}

/**
 * Parses a tool call's `arguments` into the Gemini functionCall `args`
 * object. An unparsable or non-object value degrades to {} — the same
 * fail-open as the Anthropic leg's tool_use input.
 */
function parseGeminiFunctionArgs(raw: unknown): Record<string, unknown> {
	let parsed: unknown = raw;
	if (typeof raw === "string") {
		if (raw.trim() === "") {
			return {};
		}
		try {
			parsed = JSON.parse(raw);
		} catch {
			return {};
		}
	}
	return isRecord(parsed) ? parsed : {};
}

/**
 * Converts one assistant message into at most one model content plus the refs
 * of its tool calls. This per-message content is the unit thought signatures
 * attach to (design D13): `signatures` are the tokens decoded from the
 * message's internal `thought_signature` carrier. They are replayed onto the
 * parts here, and decoding at least one of them is what unlocks the id replay
 * (design D5). A message with neither content nor tool calls produces no
 * content.
 */
function convertAssistantMessageToGemini(
	msg: OpenAIMessage,
	signatures: readonly GeminiThoughtSignature[],
): {
	content: GeminiContent | null;
	calls: GeminiToolCallRef[];
} {
	const parts: GeminiPart[] = [];
	if (typeof msg.content === "string") {
		if (msg.content !== "") {
			parts.push({ text: msg.content });
		}
	} else if (Array.isArray(msg.content)) {
		for (const item of msg.content) {
			const converted = convertContentPartToGemini(item);
			if (converted) {
				parts.push(converted);
			}
		}
	}
	const calls: GeminiToolCallRef[] = [];
	// Tool call id → its functionCall part: an `fc` signature lands by id, the
	// chat tool call id — whether or not it is written to functionCall.id.
	const functionCallParts = new Map<string, GeminiPart>();
	const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
	for (const [order, toolCall] of toolCalls.entries()) {
		if (!isRecord(toolCall)) {
			continue;
		}
		const fn = isRecord(toolCall.function) ? toolCall.function : {};
		const name = typeof fn.name === "string" ? fn.name : "";
		if (name === "") {
			console.warn("[format-converter] dropped unusable tool_call", {
				reason: "missing_function_name",
			});
			continue;
		}
		const id = typeof toolCall.id === "string" ? toolCall.id : "";
		const writeId =
			id !== "" &&
			!GEMINI_GATEWAY_TOOL_CALL_ID.test(id) &&
			signatures.length > 0;
		const functionCall: Record<string, unknown> = {
			name,
			args: parseGeminiFunctionArgs(fn.arguments),
		};
		if (writeId) {
			functionCall.id = id;
		}
		const part: GeminiPart = { functionCall };
		parts.push(part);
		// Calls without an id cannot be matched to a tool result (the chat
		// protocol pairs them by tool_call_id) — they are not registered.
		if (id !== "") {
			// First wins, like the tool-message lookup below (activeCalls.find).
			if (!functionCallParts.has(id)) {
				functionCallParts.set(id, part);
			}
			calls.push({ id, name, order, writeId });
		}
	}
	applyThoughtSignatures(parts, functionCallParts, signatures);
	return {
		content: parts.length > 0 ? { role: "model", parts } : null,
		calls,
	};
}

/**
 * chat tools → one Gemini Tool of functionDeclarations. `parameters` is only
 * emitted when the client supplied an object: absent parameters stay absent
 * (the upstream then applies its own default schema — injecting an empty
 * OBJECT would be a rewrite). Non-function tools and nameless declarations
 * cannot be expressed and are dropped with a warning.
 */
function convertGeminiToolDeclarations(
	tools: unknown,
): Array<Record<string, unknown>> {
	if (!Array.isArray(tools)) {
		return [];
	}
	const declarations: Array<Record<string, unknown>> = [];
	for (const tool of tools) {
		const fn = isRecord(tool) ? tool.function : undefined;
		const toolType = isRecord(tool) ? tool.type : undefined;
		if (!isRecord(fn) || (toolType !== undefined && toolType !== "function")) {
			console.warn("[format-converter] dropped unsupported tool", {
				toolType: String(toolType ?? "unknown"),
			});
			continue;
		}
		const name = typeof fn.name === "string" ? fn.name : "";
		if (name === "") {
			console.warn("[format-converter] dropped unusable tool", {
				reason: "missing_function_name",
			});
			continue;
		}
		const declaration: Record<string, unknown> = { name };
		if (typeof fn.description === "string") {
			declaration.description = fn.description;
		}
		if (isRecord(fn.parameters)) {
			declaration.parameters = normalizeGeminiSchema(fn.parameters);
		}
		declarations.push(declaration);
	}
	return declarations;
}

/**
 * tool_choice → toolConfig.functionCallingConfig (design D5): auto → AUTO,
 * required → ANY, none → NONE (tools stay declared), a named function → ANY
 * restricted to allowedFunctionNames. Returns null when nothing maps.
 */
function convertGeminiToolConfig(
	toolChoice: unknown,
): Record<string, unknown> | null {
	if (toolChoice === "auto") {
		return { functionCallingConfig: { mode: "AUTO" } };
	}
	if (toolChoice === "required") {
		return { functionCallingConfig: { mode: "ANY" } };
	}
	if (toolChoice === "none") {
		return { functionCallingConfig: { mode: "NONE" } };
	}
	if (isRecord(toolChoice) && toolChoice.type === "function") {
		const fn = isRecord(toolChoice.function) ? toolChoice.function : {};
		const name = typeof fn.name === "string" ? fn.name : "";
		if (name !== "") {
			return {
				functionCallingConfig: { mode: "ANY", allowedFunctionNames: [name] },
			};
		}
	}
	if (toolChoice !== undefined && toolChoice !== null) {
		console.warn("[format-converter] dropped unsupported tool_choice", {
			toolChoiceType: isRecord(toolChoice)
				? String(toolChoice.type ?? "unknown")
				: String(toolChoice),
		});
	}
	return null;
}

/**
 * Builds generationConfig from the chat sampling / output fields. Nothing is
 * defaulted: absent fields stay absent (no maxOutputTokens fallback — the
 * upstream has its own model default). thinkingConfig is only present when a
 * thinkingLevel mapped (see GEMINI_THINKING_LEVELS).
 */
function buildGeminiGenerationConfig(
	body: OpenAIChatRequest,
): Record<string, unknown> | undefined {
	const config: Record<string, unknown> = {};
	const maxTokens = body.max_completion_tokens ?? body.max_tokens;
	if (typeof maxTokens === "number" && Number.isFinite(maxTokens)) {
		config.maxOutputTokens = maxTokens;
	}
	if (body.temperature !== undefined) {
		config.temperature = body.temperature;
	}
	if (body.top_p !== undefined) {
		config.topP = body.top_p;
	}
	// `stop` accepts a string or a list; an empty list is a no-op and is not sent.
	let stop: unknown[] = [];
	if (Array.isArray(body.stop)) {
		stop = body.stop;
	} else if (body.stop) {
		stop = [body.stop];
	}
	if (stop.length > 0) {
		config.stopSequences = stop;
	}
	const responseFormat = body.response_format;
	if (isRecord(responseFormat)) {
		if (responseFormat.type === "json_object") {
			config.responseMimeType = "application/json";
		} else if (responseFormat.type === "json_schema") {
			const jsonSchema = isRecord(responseFormat.json_schema)
				? responseFormat.json_schema
				: {};
			config.responseMimeType = "application/json";
			config.responseJsonSchema = normalizeGeminiSchema(jsonSchema.schema);
		}
	}
	const thinkingLevel = resolveGeminiThinkingLevel(
		extractReasoningEffort(body),
	);
	if (thinkingLevel !== null) {
		config.thinkingConfig = { thinkingLevel, includeThoughts: true };
	}
	return Object.keys(config).length > 0 ? config : undefined;
}

/**
 * Converts an OpenAI chat completion request body into a Gemini
 * generateContent request body (design D5):
 *   - system / developer messages are hoisted into a single systemInstruction
 *     text part, joined with "\n\n" like the Anthropic leg;
 *   - user → role "user", assistant → role "model", one content per message;
 *     an assistant message with neither content nor tool calls yields nothing;
 *   - tool_calls → functionCall parts, and the turn's tool messages become ONE
 *     role "user" content of functionResponse parts directly after that model
 *     content, in tool_calls order (research Q3). A user message that sits
 *     between the two in the chat history is held back until that content is
 *     emitted, so the pair is never split. Each tool_call_id is looked up in
 *     the nearest preceding assistant tool_calls; an unmatched id drops that
 *     part with a warning;
 *   - tools → functionDeclarations, tool_choice → toolConfig;
 *   - max tokens / sampling / stop / response_format → generationConfig, and
 *     reasoning_effort → thinkingConfig.thinkingLevel — sent only when a level
 *     maps ("none", numeric, unknown or absent effort emit no thinkingConfig
 *     at all, so non-thinking models are never rejected for it);
 *   - id replay (design D5, tightened 2026-11-26): a tool_call id reaches
 *     functionCall.id / functionResponse.id only when it is not
 *     gateway-generated (`call_<n>`) AND the assistant message decoded at
 *     least one thought-signature token;
 *   - thought signatures (design D13): the assistant message's internal
 *     `thought_signature` carrier — only anthropicToGeminiRequest sets it — is
 *     decoded and replayed: an `fc` token onto the functionCall part with the
 *     same tool call id (no match → dropped), a `fin` token onto the last part
 *     of that content without one. Once contents are complete, the first
 *     functionCall part of every model content in the CURRENT turn that still
 *     has no signature gets the upstream's documented dummy value — a history
 *     bridged from another model would otherwise fail the upstream's
 *     signature validation with a 400 (research Q2.2 / Q2.5). Model contents
 *     of earlier turns are left alone: the upstream does not validate them.
 */
export function openaiToGeminiRequest(
	body: OpenAIChatRequest,
): Record<string, unknown> {
	const systemParts: string[] = [];
	const contents: GeminiContent[] = [];
	let activeCalls: readonly GeminiToolCallRef[] = [];
	const pendingResponses = new Map<
		string,
		{ part: GeminiPart; order: number }
	>();
	const heldUserContents: GeminiContent[] = [];

	// Closes the current function-call turn: the functionResponse content
	// first, then the user contents held back behind it.
	const resolveTurn = (): void => {
		if (pendingResponses.size > 0) {
			const parts = [...pendingResponses.values()]
				.sort((a, b) => a.order - b.order)
				.map((entry) => entry.part);
			contents.push({ role: "user", parts });
			pendingResponses.clear();
		}
		contents.push(...heldUserContents);
		heldUserContents.splice(0);
	};

	for (const msg of Array.isArray(body.messages) ? body.messages : []) {
		if (!isRecord(msg)) {
			continue;
		}
		switch (msg.role) {
			case "system":
			case "developer":
				systemParts.push(joinGeminiText(msg.content, "\n"));
				break;
			case "assistant": {
				resolveTurn();
				const signatures = decodeThoughtSignatureCarrier(msg.thought_signature);
				const { content, calls } = convertAssistantMessageToGemini(
					msg,
					signatures,
				);
				if (content) {
					contents.push(content);
				}
				activeCalls = calls;
				break;
			}
			case "tool": {
				const callId =
					typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
				const call = activeCalls.find((candidate) => candidate.id === callId);
				if (!call) {
					console.warn("[format-converter] dropped unmatched tool message", {
						toolCallId: callId,
					});
					break;
				}
				if (pendingResponses.has(callId)) {
					console.warn("[format-converter] dropped duplicate tool message", {
						toolCallId: callId,
					});
					break;
				}
				const functionResponse: Record<string, unknown> = {
					name: call.name,
					response: { content: joinGeminiText(msg.content, "") },
				};
				if (call.writeId) {
					functionResponse.id = callId;
				}
				pendingResponses.set(callId, {
					part: { functionResponse },
					order: call.order,
				});
				break;
			}
			default: {
				const content: GeminiContent = {
					role: "user",
					parts: convertUserContentToGemini(msg.content),
				};
				if (activeCalls.length > 0) {
					heldUserContents.push(content);
				} else {
					contents.push(content);
				}
			}
		}
	}
	resolveTurn();
	// Dummy fallback (design D13): what the carriers could not supply for the
	// current turn, so a bridged function call is never rejected for a missing
	// signature. Real signatures are never overwritten.
	injectDummyThoughtSignatures(contents);

	const result: Record<string, unknown> = {};
	if (systemParts.length > 0) {
		const systemText = systemParts.join("\n\n");
		if (systemText.trim() !== "") {
			result.systemInstruction = { parts: [{ text: systemText }] };
		}
	}
	result.contents = contents;

	const declarations = convertGeminiToolDeclarations(body.tools);
	if (declarations.length > 0) {
		result.tools = [{ functionDeclarations: declarations }];
		const toolConfig = convertGeminiToolConfig(body.tool_choice);
		if (toolConfig) {
			result.toolConfig = toolConfig;
		}
	}

	const generationConfig = buildGeminiGenerationConfig(body);
	if (generationConfig) {
		result.generationConfig = generationConfig;
	}

	const geminiShaped = GEMINI_SHAPED_REQUEST_KEYS.filter(
		(key) => body[key] !== undefined && body[key] !== null,
	);
	if (geminiShaped.length > 0) {
		console.warn("[format-converter] dropped gemini-shaped request fields", {
			fields: geminiShaped,
		});
	}
	return result;
}

// --- Gemini response side: GenerateContentResponse → chat hub ---
//
// One GenerateContentResponse becomes one chat completion (geminiToOpenaiResponse)
// or, per SSE frame, chat chunks — one per part
// (createGeminiToOpenaiStreamTransform). Both paths run on the same readers, so
// they cannot drift:
//   readGeminiResponseParts — candidate content → text / thought / functionCall
//   mapGeminiFinishReason   — finishReason → finish_reason [+ finish_message]
//   geminiUsageToChat       — usageMetadata → OpenAI usage (design D6)
//
// thoughtSignature is the one upstream field that is read without reaching
// the chat shape: readGeminiResponseParts keeps it on the classified part so
// the D13 carriers can pick it up — collectGeminiThoughtSignatures for the
// non-stream response, the opt-in `thought_signature` chunk field of the
// stream transform. The output is still built field by field, so no other
// upstream metadata (safetyRatings, citationMetadata, groundingMetadata, …)
// leaks through either.

/**
 * A classified part's non-empty upstream `thoughtSignature`. Present only
 * when the upstream sent one; nothing in the chat shape is derived from it.
 */
type GeminiPartSignature = { thoughtSignature?: string };

/**
 * One classified part of a candidate's content, in content order. A function
 * call's `index` is its ordinal among the response's functionCall parts — the
 * chat streaming tool_calls index and the `n` of a generated `call_<n>` id.
 * `id` is that chat id (geminiToolCallId in gemini-thought-signature.ts, the
 * single implementation — the D13 collection keys signatures by it).
 */
type GeminiResponsePart =
	| ({ kind: "text"; text: string } & GeminiPartSignature)
	| ({ kind: "thought"; text: string } & GeminiPartSignature)
	| {
			kind: "function_call";
			index: number;
			id: string;
			name: string;
			/** JSON string — the chat tool_calls[].function.arguments form. */
			arguments: string;
			thoughtSignature?: string;
	  };

/**
 * Reads candidates[n].content.parts in order. A functionCall part becomes one
 * function_call entry with its args as a JSON string (a non-object `args`
 * degrades to {}). A nameless functionCall cannot be executed by any client
 * and is dropped with a warning — it still consumes its index. Text parts
 * split on `thought === true`; any other part kind (inlineData, executableCode,
 * …) has no chat-side mapping and is skipped silently, like the unmapped block
 * kinds on the Anthropic leg. A candidate without content yields nothing (a
 * finish-only frame is normal); a content whose `parts` is not an array is
 * malformed and warned. Never throws.
 * `functionCalls` counts the functionCall parts met, dropped ones included —
 * the stream transform carries it into the next frame's `firstCallIndex`.
 *
 * A part's non-empty `thoughtSignature` rides on its classified part (design
 * D13) and nowhere else. That makes a signed part of an otherwise unmapped
 * kind (a bare thoughtSignature, inlineData, …) an EMPTY text part: empty, so
 * it adds no text to the message and no chunk to the default stream — only
 * the signature carriers see it. This reader is the one classification both
 * carriers and the collection agree on; a signature on a dropped call is
 * dropped with the call.
 */
function readGeminiResponseParts(
	candidate: unknown,
	firstCallIndex: number,
): { parts: GeminiResponsePart[]; functionCalls: number } {
	const parts: GeminiResponsePart[] = [];
	let functionCalls = 0;
	const content = isRecord(candidate) ? candidate.content : undefined;
	if (content === undefined || content === null) {
		return { parts, functionCalls };
	}
	const rawParts = isRecord(content) ? content.parts : undefined;
	if (!Array.isArray(rawParts)) {
		console.warn("[format-converter] dropped malformed candidate content", {
			reason: "parts_not_an_array",
		});
		return { parts, functionCalls };
	}
	for (const raw of rawParts) {
		if (!isRecord(raw)) {
			console.warn("[format-converter] dropped malformed response part", {
				reason: "not_an_object",
			});
			continue;
		}
		const thoughtSignature =
			typeof raw.thoughtSignature === "string" && raw.thoughtSignature !== ""
				? raw.thoughtSignature
				: undefined;
		// The key is added only when there is a signature (no `undefined` keys).
		const signed = <T extends object>(part: T): T =>
			thoughtSignature === undefined ? part : { ...part, thoughtSignature };
		if (raw.functionCall !== undefined && raw.functionCall !== null) {
			const index = firstCallIndex + functionCalls;
			functionCalls++;
			const fn = isRecord(raw.functionCall) ? raw.functionCall : undefined;
			const name = typeof fn?.name === "string" ? fn.name : "";
			if (fn === undefined || name === "") {
				console.warn("[format-converter] dropped unusable functionCall part", {
					reason: fn === undefined ? "not_an_object" : "missing_function_name",
					index,
				});
				continue;
			}
			parts.push(
				signed({
					kind: "function_call",
					index,
					id: geminiToolCallId(fn.id, index),
					name,
					arguments: JSON.stringify(isRecord(fn.args) ? fn.args : {}),
				}),
			);
			continue;
		}
		if (typeof raw.text === "string") {
			parts.push(
				signed(
					raw.thought === true
						? { kind: "thought", text: raw.text }
						: { kind: "text", text: raw.text },
				),
			);
		} else if (thoughtSignature !== undefined) {
			parts.push({ kind: "text", text: "", thoughtSignature });
		}
	}
	return { parts, functionCalls };
}

/**
 * Candidate.finishReason → chat finish_reason (design D6): STOP → stop,
 * MAX_TOKENS → length. Every other reason (SAFETY, RECITATION,
 * MALFORMED_FUNCTION_CALL, …) → stop plus the verbatim reason in the choice's
 * `finish_message` extension field — never as a note inside message.content,
 * which would pollute the text and the tool-call chain. An absent reason is a
 * plain stop. Matched case-insensitively; `finish_message` keeps the raw value.
 *
 * Tool-call upgrade (design D6, 2026-11-27): Gemini has no explicit "tool_use"
 * stop reason, but OpenAI semantics say a response that called a tool ends
 * with `finish_reason: "tool_calls"`. So `hasFunctionCalls` — "this response
 * produced at least one tool_call" — turns STOP into `tool_calls`. Only STOP
 * is upgraded: MAX_TOKENS stays `length` (truncated output is the more
 * important fact) and every other reason keeps `stop` + `finish_message`.
 * Without the upgrade the chat→anthropic leg maps the step to `end_turn`, and
 * a client whose tool loop is driven by `stop_reason === "tool_use"` would
 * never run the tool.
 */
function mapGeminiFinishReason(
	finishReason: unknown,
	hasFunctionCalls: boolean,
): {
	finish_reason: string;
	finish_message?: string;
} {
	if (typeof finishReason !== "string" || finishReason === "") {
		return { finish_reason: "stop" };
	}
	switch (finishReason.toUpperCase()) {
		case "STOP":
			return { finish_reason: hasFunctionCalls ? "tool_calls" : "stop" };
		case "MAX_TOKENS":
			return { finish_reason: "length" };
		default:
			return { finish_reason: "stop", finish_message: finishReason };
	}
}

/**
 * promptFeedback.blockReason when the prompt was blocked, else undefined.
 */
function readGeminiBlockReason(
	geminiBody: Record<string, unknown>,
): string | undefined {
	const feedback = geminiBody.promptFeedback;
	if (!isRecord(feedback)) {
		return undefined;
	}
	const blockReason = feedback.blockReason;
	return typeof blockReason === "string" && blockReason !== ""
		? blockReason
		: undefined;
}

/** The model a GenerateContentResponse reports (`modelVersion`), "" when none. */
function readGeminiResponseModel(geminiBody: Record<string, unknown>): string {
	for (const value of [geminiBody.modelVersion, geminiBody.model]) {
		if (typeof value === "string" && value !== "") {
			return value;
		}
	}
	return "";
}

function readGeminiTokenCount(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

/**
 * usageMetadata → OpenAI usage (design D6). The ONE mapping for the non-stream
 * response and for both terminal chunks of the stream:
 *   prompt_tokens     = promptTokenCount + toolUsePromptTokenCount
 *                       (promptTokenCount already includes cached tokens)
 *   completion_tokens = candidatesTokenCount + thoughtsTokenCount
 *                       (candidatesTokenCount excludes thoughts)
 *   total_tokens      = totalTokenCount, the upstream value verbatim — it also
 *                       covers the tool-use prompt, so it is NOT prompt +
 *                       completion; that sum is only the fallback when absent
 *   prompt_tokens_details.cached_tokens          = cachedContentTokenCount
 *   completion_tokens_details.reasoning_tokens   = thoughtsTokenCount
 * The detail objects are emitted only when the upstream reported the counter:
 * an absent counter stays absent (NULL downstream), a reported 0 is data.
 * Gemini has no cache-write counter, so cache_creation is never produced.
 * Returns undefined when nothing was reported at all — no zero usage is made up.
 */
function geminiUsageToChat(
	usageMetadata: unknown,
): Record<string, unknown> | undefined {
	if (!isRecord(usageMetadata)) {
		return undefined;
	}
	const prompt = readGeminiTokenCount(usageMetadata.promptTokenCount);
	const toolUsePrompt = readGeminiTokenCount(
		usageMetadata.toolUsePromptTokenCount,
	);
	const candidates = readGeminiTokenCount(usageMetadata.candidatesTokenCount);
	const thoughts = readGeminiTokenCount(usageMetadata.thoughtsTokenCount);
	const total = readGeminiTokenCount(usageMetadata.totalTokenCount);
	const cached = readGeminiTokenCount(usageMetadata.cachedContentTokenCount);
	if (
		prompt === undefined &&
		toolUsePrompt === undefined &&
		candidates === undefined &&
		thoughts === undefined &&
		total === undefined &&
		cached === undefined
	) {
		return undefined;
	}
	const promptTokens = (prompt ?? 0) + (toolUsePrompt ?? 0);
	const completionTokens = (candidates ?? 0) + (thoughts ?? 0);
	const result: Record<string, unknown> = {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: total ?? promptTokens + completionTokens,
	};
	if (cached !== undefined) {
		result.prompt_tokens_details = { cached_tokens: cached };
	}
	if (thoughts !== undefined) {
		result.completion_tokens_details = { reasoning_tokens: thoughts };
	}
	return result;
}

/**
 * Converts a Gemini GenerateContentResponse body into an OpenAI chat
 * completion response body (design D6):
 *   - candidates[0].content.parts: text parts concatenated → message.content
 *     (a string, "" when there is none); `thought: true` parts concatenated →
 *     message.reasoning_content (key omitted when empty); functionCall parts →
 *     message.tool_calls, id per geminiToolCallId;
 *   - finishReason per mapGeminiFinishReason — STOP → stop, MAX_TOKENS →
 *     length, anything else → stop + finish_message with the raw reason; a
 *     STOP response that produced at least one tool_call ends as
 *     `finish_reason: "tool_calls"` (tool-call upgrade, design D6);
 *   - an empty response with promptFeedback.blockReason (the prompt was
 *     blocked) → finish_reason "content_filter" + finish_message with the raw
 *     blockReason;
 *   - usageMetadata per geminiUsageToChat.
 * Concatenation uses no separator, so the streamed deltas of the same response
 * concatenate to exactly this message. The input is never mutated.
 */
export function geminiToOpenaiResponse(
	geminiBody: Record<string, unknown>,
): Record<string, unknown> {
	const body = isRecord(geminiBody) ? geminiBody : {};
	const candidate = Array.isArray(body.candidates)
		? body.candidates[0]
		: undefined;
	const { parts } = readGeminiResponseParts(candidate, 0);

	let text = "";
	let reasoning = "";
	const toolCalls: Array<Record<string, unknown>> = [];
	for (const part of parts) {
		if (part.kind === "function_call") {
			toolCalls.push({
				id: part.id,
				type: "function",
				function: { name: part.name, arguments: part.arguments },
			});
		} else if (part.kind === "thought") {
			reasoning += part.text;
		} else {
			text += part.text;
		}
	}

	const message: Record<string, unknown> = { role: "assistant", content: text };
	if (reasoning !== "") {
		message.reasoning_content = reasoning;
	}
	if (toolCalls.length > 0) {
		message.tool_calls = toolCalls;
	}

	const blockReason = readGeminiBlockReason(body);
	const finish =
		text === "" && toolCalls.length === 0 && blockReason !== undefined
			? { finish_reason: "content_filter", finish_message: blockReason }
			: mapGeminiFinishReason(
					isRecord(candidate) ? candidate.finishReason : undefined,
					// the response produced at least one tool_call
					toolCalls.length > 0,
				);

	const choice: Record<string, unknown> = {
		index: 0,
		message,
		finish_reason: finish.finish_reason,
	};
	if (finish.finish_message !== undefined) {
		choice.finish_message = finish.finish_message;
	}

	const result: Record<string, unknown> = {
		id: `chatcmpl-${crypto.randomUUID()}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: readGeminiResponseModel(body),
		choices: [choice],
	};
	const usage = geminiUsageToChat(body.usageMetadata);
	if (usage) {
		result.usage = usage;
	}
	return result;
}

/**
 * Creates a TransformStream that converts a Gemini `alt=sse` stream — `data:
 * {GenerateContentResponse}` frames arriving as arbitrary byte chunks — into
 * OpenAI chat completion SSE chunks (design D7).
 *
 * Frame sequence:
 *   - the first valid data frame emits the `delta: { role: "assistant" }`
 *     chunk; after that one chunk per part, in content order: a text part →
 *     `delta.content`, a `thought: true` part → `delta.reasoning_content`
 *     (empty texts are skipped), a functionCall part → ONE `delta.tool_calls`
 *     entry carrying the complete call `{ index, id, type, function: { name,
 *     arguments } }` (a functionCall always arrives whole in one frame). The
 *     id follows geminiToolCallId; `index` is the part's ordinal among the
 *     response's functionCall parts, carried across frames;
 *   - the frame carrying candidates[0].finishReason ends the stream: the
 *     finish chunk (`finish_reason`, plus `finish_message` per
 *     mapGeminiFinishReason; STOP reads as `tool_calls` when a functionCall
 *     part was emitted anywhere earlier in this response) → ONE usage tail
 *     chunk in the OpenAI
 *     `include_usage` shape (`choices: []` + `usage`) → `data: [DONE]`
 *     exactly once. Usage is geminiUsageToChat of the LAST usageMetadata seen
 *     — never accumulated across frames — and is omitted when the upstream
 *     reported none. It rides the finish chunk too: the chat→anthropic leg
 *     reads usage off the finish chunk and drops the empty-choices tail, so a
 *     tail-only usage would bill that diagonal as zero (spec §3.1 keeps the
 *     complete usage on the single terminal chunk for the same reason);
 *   - a frame whose promptFeedback.blockReason is set and that carries no
 *     visible output → the same termination with `finish_reason:
 *     "content_filter"` + `finish_message` = the raw blockReason;
 *   - an in-stream error payload (`{"error": …}`) → one terminal chunk with
 *     `finish_reason: "stop"` + `[DONE]` + warn, no usage (the stream is
 *     already 200; a hanging client is worse than a degraded end).
 * `flush()` emits nothing: a stream that ends without a finishReason frame is
 * left unterminated — no finish chunk and no `[DONE]` are invented. A dirty
 * frame (invalid JSON, not an object, nothing of a GenerateContentResponse in
 * it) is skipped with a warning; nothing here ever throws.
 *
 * Thought signatures (design D13, opt-in): with `opts.emitThoughtSignatures`
 * every part carrying a non-empty upstream `thoughtSignature` also puts a
 * top-level `thought_signature` field on ITS OWN chunk — `{ slot: "fc", id,
 * value }` for a functionCall part (`id` is that call's chat tool_calls id),
 * `{ slot: "fin", value }` for any other signed part. A signed part that
 * produces no chunk of its own (the empty text part streaming uses for a
 * signature) emits one chunk carrying nothing but the field (`delta: {}`).
 * The field is read by createOpenaiToAnthropicStreamTransform — the second hop
 * of the anthropic inbound leg. With the option absent or false no
 * `thought_signature` key is emitted anywhere. Reassembled over a whole
 * stream, the fields are what collectGeminiThoughtSignatures yields for the
 * same response as one body: every non-call signature is a `fin` and the
 * consumer keeps the last one.
 */
export function createGeminiToOpenaiStreamTransform(opts?: {
	emitThoughtSignatures?: boolean;
}): TransformStream<Uint8Array, Uint8Array> {
	const emitSignatures = opts?.emitThoughtSignatures === true;
	let buffer = "";
	let messageId = "";
	let model = "";
	let sentFirstChunk = false;
	let finished = false;
	let doneSent = false;
	// Last usageMetadata seen, replaced (not merged) by every later one.
	let lastUsageMetadata: unknown;
	// Response-wide ordinal of the next functionCall part.
	let nextCallIndex = 0;
	// Response-wide: a functionCall part was emitted earlier in this stream
	// (the finishReason frame usually carries no parts, so the terminal chunk
	// cannot know on its own whether the response called a tool).
	let emittedFunctionCall = false;
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	const baseChunk = () => ({
		id: messageId,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model,
	});

	const emit = (
		controller: TransformStreamDefaultController<Uint8Array>,
		chunk: Record<string, unknown>,
	): void => {
		controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
	};

	// The D13 carrier chunk of a signed part that has no chunk of its own.
	const signatureOnlyChunk = (thoughtSignature: Record<string, unknown>) => ({
		...baseChunk(),
		choices: [{ index: 0, delta: {}, finish_reason: null }],
		thought_signature: thoughtSignature,
	});

	const emitFirstChunk = (
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		if (sentFirstChunk) {
			return;
		}
		sentFirstChunk = true;
		if (!messageId) {
			messageId = `chatcmpl-${crypto.randomUUID()}`;
		}
		emit(controller, {
			...baseChunk(),
			choices: [
				{ index: 0, delta: { role: "assistant" }, finish_reason: null },
			],
		});
	};

	const emitDone = (
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		if (doneSent) {
			return;
		}
		doneSent = true;
		controller.enqueue(encoder.encode("data: [DONE]\n\n"));
	};

	// The terminal sequence of a normally finished stream (see the doc comment).
	const emitFinish = (
		controller: TransformStreamDefaultController<Uint8Array>,
		finish: { finish_reason: string; finish_message?: string },
	): void => {
		if (finished) {
			return;
		}
		finished = true;
		const choice: Record<string, unknown> = {
			index: 0,
			delta: {},
			finish_reason: finish.finish_reason,
		};
		if (finish.finish_message !== undefined) {
			choice.finish_message = finish.finish_message;
		}
		const finishChunk: Record<string, unknown> = {
			...baseChunk(),
			choices: [choice],
		};
		const usage = geminiUsageToChat(lastUsageMetadata);
		if (usage) {
			finishChunk.usage = usage;
		}
		emit(controller, finishChunk);
		if (usage) {
			emit(controller, { ...baseChunk(), choices: [], usage });
		}
		emitDone(controller);
	};

	const handleFrame = (
		data: Record<string, unknown>,
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		if (finished) {
			return;
		}
		if (data.usageMetadata !== undefined && data.usageMetadata !== null) {
			if (isRecord(data.usageMetadata)) {
				lastUsageMetadata = data.usageMetadata;
			} else {
				console.warn("[format-converter] dropped malformed usageMetadata", {
					reason: "not_an_object",
				});
			}
		}
		if (!model) {
			model = readGeminiResponseModel(data);
		}

		// In-stream upstream error → one terminal chunk + warn (design D7).
		if (data.error !== undefined && data.error !== null) {
			const err = isRecord(data.error) ? data.error : undefined;
			console.warn("[format-converter] upstream stream error", {
				error_type:
					typeof err?.status === "string"
						? err.status
						: typeof err?.code === "number"
							? String(err.code)
							: "unknown",
				error_message:
					typeof err?.message === "string"
						? err.message
						: typeof data.error === "string"
							? data.error
							: "",
			});
			finished = true;
			emitFirstChunk(controller);
			emit(controller, {
				...baseChunk(),
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			});
			emitDone(controller);
			return;
		}

		emitFirstChunk(controller);

		const candidates = Array.isArray(data.candidates) ? data.candidates : [];
		const candidate = candidates[0];
		const { parts, functionCalls } = readGeminiResponseParts(
			candidate,
			nextCallIndex,
		);
		nextCallIndex += functionCalls;

		// One chunk per part, in content order. This is the per-part emission
		// point: with emitThoughtSignatures a part's signature rides on the
		// chunk of its own part, as the top-level `thought_signature` field.
		for (const part of parts) {
			const signatureField =
				emitSignatures && part.thoughtSignature !== undefined
					? part.kind === "function_call"
						? { slot: "fc", id: part.id, value: part.thoughtSignature }
						: { slot: "fin", value: part.thoughtSignature }
					: undefined;
			let delta: Record<string, unknown>;
			if (part.kind === "function_call") {
				emittedFunctionCall = true;
				delta = {
					tool_calls: [
						{
							index: part.index,
							id: part.id,
							type: "function",
							function: { name: part.name, arguments: part.arguments },
						},
					],
				};
			} else if (part.kind === "thought") {
				if (part.text === "") {
					if (signatureField !== undefined) {
						emit(controller, signatureOnlyChunk(signatureField));
					}
					continue;
				}
				delta = { reasoning_content: part.text };
			} else {
				if (part.text === "") {
					if (signatureField !== undefined) {
						emit(controller, signatureOnlyChunk(signatureField));
					}
					continue;
				}
				delta = { content: part.text };
			}
			emit(controller, {
				...baseChunk(),
				choices: [{ index: 0, delta, finish_reason: null }],
				// No key at all without the option — the chunk stays byte-identical.
				...(signatureField !== undefined && {
					thought_signature: signatureField,
				}),
			});
		}

		// An empty frame whose prompt was blocked terminates as content_filter
		// (same precedence as geminiToOpenaiResponse); otherwise the frame's
		// finishReason does.
		const hasVisibleOutput = parts.some(
			(part) =>
				part.kind === "function_call" ||
				(part.kind === "text" && part.text !== ""),
		);
		const blockReason = readGeminiBlockReason(data);
		if (!hasVisibleOutput && blockReason !== undefined) {
			emitFinish(controller, {
				finish_reason: "content_filter",
				finish_message: blockReason,
			});
			return;
		}
		const finishReason = isRecord(candidate)
			? candidate.finishReason
			: undefined;
		if (typeof finishReason === "string" && finishReason !== "") {
			emitFinish(
				controller,
				mapGeminiFinishReason(finishReason, emittedFunctionCall),
			);
		}
	};

	const handleLine = (
		line: string,
		controller: TransformStreamDefaultController<Uint8Array>,
	): void => {
		const payload = line.slice(5).trim();
		// Bare keep-alives and an OpenAI-style [DONE] some relays append are
		// not frames (same as the sibling transforms); the finishReason frame
		// is the only end signal.
		if (!payload || payload === "[DONE]") {
			return;
		}
		let data: unknown;
		try {
			data = JSON.parse(payload);
		} catch {
			console.warn("[format-converter] skipped invalid stream frame", {
				reason: "invalid_json",
			});
			return;
		}
		if (!isRecord(data)) {
			console.warn("[format-converter] skipped invalid stream frame", {
				reason: "not_an_object",
			});
			return;
		}
		if (
			!("candidates" in data) &&
			!("usageMetadata" in data) &&
			!("promptFeedback" in data) &&
			!("error" in data)
		) {
			console.warn("[format-converter] skipped invalid stream frame", {
				reason: "unexpected_shape",
			});
			return;
		}
		if (
			"candidates" in data &&
			data.candidates !== null &&
			!Array.isArray(data.candidates)
		) {
			console.warn("[format-converter] skipped invalid stream frame", {
				reason: "candidates_not_an_array",
			});
			return;
		}
		handleFrame(data, controller);
	};

	return new TransformStream({
		transform(chunk, controller) {
			buffer += decoder.decode(chunk, { stream: true });
			let newlineIndex = buffer.indexOf("\n");
			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);
				if (line.startsWith("data:")) {
					try {
						handleLine(line, controller);
					} catch (error) {
						// Fail-open: one bad frame never takes the stream down
						console.warn(
							"[format-converter] skipped unprocessable stream frame",
							{
								error: error instanceof Error ? error.message : String(error),
							},
						);
					}
				}
				newlineIndex = buffer.indexOf("\n");
			}
		},
		// Deliberately no flush(): see the doc comment.
	});
}
