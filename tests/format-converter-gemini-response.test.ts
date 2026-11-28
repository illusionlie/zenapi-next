/**
 * Gemini 出站响应侧（任务 11-06-gemini-outbound-format，design D6 / D7 / D2）：
 *   - geminiToOpenaiResponse（非流：GenerateContentResponse → chat completion）
 *   - createGeminiToOpenaiStreamTransform（流：alt=sse 帧 → chat SSE chunk）
 *   - responsesToGeminiRequest / geminiToResponsesResponse（经 chat 枢纽的斜边组合）
 *   - anthropic 入站斜边的缓存读拆分（design D11）：geminiToAnthropicResponse 的
 *     usage 非流拆分 + createOpenaiToAnthropicStreamTransform 的 carryCachedTokens
 *
 * 纯函数直调 + runStreamTransform / parseSseData（模式照
 * tests/format-converter-anthropic.test.ts）。确定性：无随机断言、无计时器、
 * 无网络——id 只断言形态。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	createGeminiToOpenaiStreamTransform,
	createOpenaiToAnthropicStreamTransform,
	createOpenaiToResponsesStreamTransform,
	geminiToAnthropicResponse,
	geminiToOpenaiResponse,
	geminiToResponsesResponse,
	openaiToGeminiRequest,
	openaiToResponsesResponse,
	responsesToGeminiRequest,
	responsesToOpenaiRequest,
} from "../apps/worker/src/services/format-converter";
import {
	parseUsageFromJson,
	parseUsageFromSse,
} from "../apps/worker/src/utils/usage";

let warnCalls: unknown[][] = [];

beforeEach(() => {
	warnCalls = [];
	vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
		warnCalls.push(args);
	});
});

// --- helpers ---

type Out = Record<string, unknown>;
type Choice = Record<string, unknown>;

function firstChoice(out: Out): Choice {
	return (out.choices as Choice[])[0];
}

function messageOf(out: Out): Out {
	return firstChoice(out).message as Out;
}

function usageOf(out: Out): Out {
	return out.usage as Out;
}

/** First warn call with the given message, undefined when none. */
function findWarn(message: string): Record<string, unknown> | undefined {
	const entry = warnCalls.find((call) => call[0] === message);
	return entry ? ((entry[1] ?? {}) as Record<string, unknown>) : undefined;
}

function countWarn(message: string): number {
	return warnCalls.filter((call) => call[0] === message).length;
}

const CHAT_COMPLETION_ID = /^chatcmpl-[0-9a-f-]{36}$/;

// Design D13: the first functionCall part of every current-turn model content
// without a signature of its own gets the upstream's documented dummy value
// (research Q2.5, verbatim). The responses leg has no signature carrier, so
// its current-turn calls always carry it.
const DUMMY = "skip_thought_signature_validator";

/** A full usageMetadata: every counter distinct so each mapping is observable. */
const FULL_USAGE = {
	promptTokenCount: 100,
	toolUsePromptTokenCount: 5,
	candidatesTokenCount: 20,
	thoughtsTokenCount: 30,
	totalTokenCount: 199,
	cachedContentTokenCount: 40,
};

function candidate(parts: unknown[], extra: Out = {}): Out {
	return { content: { role: "model", parts }, index: 0, ...extra };
}

/** A `data: {…}` SSE frame, blank-line terminated (one transform input unit). */
function frame(body: Out): string {
	return `data: ${JSON.stringify(body)}\n\n`;
}

/** A `data: {…}` line without its newline — for byte-split inputs. */
function frameLine(body: Out): string {
	return `data: ${JSON.stringify(body)}`;
}

async function runThrough(
	transform: TransformStream<Uint8Array, Uint8Array>,
	input: string,
	chunkSize?: number,
): Promise<string> {
	const writer = transform.writable.getWriter();
	const reader = transform.readable.getReader();
	const bytes = new TextEncoder().encode(input);
	const write = (async () => {
		if (chunkSize === undefined) {
			await writer.write(bytes);
		} else {
			for (let i = 0; i < bytes.length; i += chunkSize) {
				await writer.write(bytes.slice(i, i + chunkSize));
			}
		}
		await writer.close();
	})();
	let output = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		output += new TextDecoder().decode(value);
	}
	await write;
	return output;
}

async function runStream(input: string, chunkSize?: number): Promise<string> {
	return runThrough(createGeminiToOpenaiStreamTransform(), input, chunkSize);
}

type SseItem = Out | "[DONE]";

function parseSseData(output: string): SseItem[] {
	return output
		.split("\n\n")
		.map((block) => block.trim())
		.filter((block) => block.length > 0)
		.map((block) => {
			expect(block.startsWith("data: ")).toBe(true);
			const payload = block.slice("data: ".length);
			return payload === "[DONE]" ? "[DONE]" : (JSON.parse(payload) as Out);
		});
}

function doneCount(output: string): number {
	return (output.match(/\[DONE\]/g) ?? []).length;
}

function deltaOf(item: SseItem): Out {
	expect(item).not.toBe("[DONE]");
	return firstChoice(item as Out).delta as Out;
}

function finishOf(item: SseItem): unknown {
	return firstChoice(item as Out).finish_reason;
}

function usageChunks(items: SseItem[]): Array<{ choices: unknown; usage: Out }> {
	return items
		.filter((item) => item !== "[DONE]" && (item as Out).usage !== undefined)
		.map((item) => {
			const chunk = item as Out;
			return { choices: chunk.choices, usage: chunk.usage as Out };
		});
}

// --- geminiToOpenaiResponse (non-stream) ---

describe("geminiToOpenaiResponse — full shape", () => {
	it("maps every field: text / thought parts, finishReason, usageMetadata six counters, modelVersion", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate(
					[
						{ text: "Let me think", thought: true },
						{ text: "Hello" },
						{ text: " world" },
					],
					{ finishReason: "STOP" },
				),
			],
			usageMetadata: FULL_USAGE,
			modelVersion: "gemini-test",
		});

		expect(out).toEqual({
			id: expect.stringMatching(CHAT_COMPLETION_ID),
			object: "chat.completion",
			created: expect.any(Number),
			model: "gemini-test",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: "Hello world",
						reasoning_content: "Let me think",
					},
					finish_reason: "stop",
				},
			],
			usage: {
				prompt_tokens: 105,
				completion_tokens: 50,
				total_tokens: 199,
				prompt_tokens_details: { cached_tokens: 40 },
				completion_tokens_details: { reasoning_tokens: 30 },
			},
		});
		// key order mirrors the other chat completion converters
		expect(Object.keys(out)).toEqual([
			"id",
			"object",
			"created",
			"model",
			"choices",
			"usage",
		]);
		expect(warnCalls).toEqual([]);
	});

	it("feeds normalizeUsage with the billing seam intact (D11): cached read kept, cache creation never produced", () => {
		const out = geminiToOpenaiResponse({
			candidates: [candidate([{ text: "hi" }], { finishReason: "STOP" })],
			usageMetadata: FULL_USAGE,
		});
		expect(parseUsageFromJson(out)).toEqual({
			totalTokens: 199,
			promptTokens: 105,
			completionTokens: 50,
			cachedInputTokens: 40,
			cacheCreationTokens: null,
		});
		const serialized = JSON.stringify(out);
		expect(serialized).not.toContain("cache_creation");
	});

	it("takes total_tokens from totalTokenCount verbatim, even when it differs from prompt + completion", () => {
		const out = geminiToOpenaiResponse({
			candidates: [candidate([{ text: "hi" }])],
			// prompt 7 + completion 3 = 10, upstream says 42
			usageMetadata: {
				promptTokenCount: 7,
				candidatesTokenCount: 3,
				totalTokenCount: 42,
			},
		});
		expect(usageOf(out)).toEqual({
			prompt_tokens: 7,
			completion_tokens: 3,
			total_tokens: 42,
		});
	});

	it("falls back to prompt + completion for total_tokens only when totalTokenCount is absent", () => {
		const out = geminiToOpenaiResponse({
			candidates: [candidate([{ text: "hi" }])],
			usageMetadata: {
				promptTokenCount: 7,
				toolUsePromptTokenCount: 2,
				candidatesTokenCount: 3,
				thoughtsTokenCount: 5,
			},
		});
		expect(usageOf(out)).toEqual({
			prompt_tokens: 9,
			completion_tokens: 8,
			total_tokens: 17,
			completion_tokens_details: { reasoning_tokens: 5 },
		});
	});

	it("emits a detail object only for a counter the upstream reported; a reported 0 is data", () => {
		const unreported = geminiToOpenaiResponse({
			candidates: [candidate([{ text: "hi" }])],
			usageMetadata: {
				promptTokenCount: 7,
				candidatesTokenCount: 3,
				totalTokenCount: 10,
			},
		});
		expect(usageOf(unreported)).toEqual({
			prompt_tokens: 7,
			completion_tokens: 3,
			total_tokens: 10,
		});
		// NULL ≠ 0 downstream: an absent cache counter must not become cached 0
		expect(parseUsageFromJson(unreported)?.cachedInputTokens).toBeNull();

		const zeros = geminiToOpenaiResponse({
			candidates: [candidate([{ text: "hi" }])],
			usageMetadata: {
				promptTokenCount: 7,
				candidatesTokenCount: 3,
				totalTokenCount: 10,
				cachedContentTokenCount: 0,
				thoughtsTokenCount: 0,
			},
		});
		expect(usageOf(zeros)).toEqual({
			prompt_tokens: 7,
			completion_tokens: 3,
			total_tokens: 10,
			prompt_tokens_details: { cached_tokens: 0 },
			completion_tokens_details: { reasoning_tokens: 0 },
		});
	});

	it("omits usage entirely when usageMetadata is absent or reports nothing (no zero usage made up)", () => {
		for (const usageMetadata of [undefined, null, "x", {}, { bogus: 1 }]) {
			const out = geminiToOpenaiResponse({
				candidates: [candidate([{ text: "hi" }], { finishReason: "STOP" })],
				usageMetadata,
			});
			expect(out).not.toHaveProperty("usage");
			expect(parseUsageFromJson(out)).toBeNull();
		}
	});
});

describe("geminiToOpenaiResponse — message content", () => {
	it("concatenates text parts with no separator and thought parts into reasoning_content", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate([
					{ text: "plan a", thought: true },
					{ text: "plan b", thought: true },
					{ text: "An" },
					{ text: "swer" },
				]),
			],
		});
		expect(messageOf(out)).toEqual({
			role: "assistant",
			content: "Answer",
			reasoning_content: "plan aplan b",
		});
	});

	it('content is "" when there is no text; reasoning_content is omitted when there is no thought', () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate([
					{ text: "", thought: true },
					{ text: "" },
				]),
			],
		});
		expect(messageOf(out)).toEqual({ role: "assistant", content: "" });
	});

	it("reads no candidates / empty content as an empty assistant message with a plain stop", () => {
		for (const body of [
			{},
			{ candidates: [] },
			{ candidates: [{ finishReason: "STOP", index: 0 }] },
			{ candidates: [candidate([])] },
		]) {
			const out = geminiToOpenaiResponse(body);
			expect(messageOf(out)).toEqual({ role: "assistant", content: "" });
			expect(firstChoice(out)).toEqual({
				index: 0,
				message: { role: "assistant", content: "" },
				finish_reason: "stop",
			});
			expect(out).not.toHaveProperty("usage");
		}
	});

	it("only the first candidate is converted", () => {
		const out = geminiToOpenaiResponse({
			candidates: [candidate([{ text: "first" }]), candidate([{ text: "second" }])],
		});
		expect(messageOf(out).content).toBe("first");
		expect(out.choices).toHaveLength(1);
	});

	it("skips part kinds without a chat mapping silently (inlineData, a bare thoughtSignature)", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate([
					{ inlineData: { mimeType: "image/png", data: "AAAA" } },
					{ text: "answer" },
					{ thoughtSignature: "sig-only" },
				]),
			],
		});
		expect(messageOf(out).content).toBe("answer");
		expect(warnCalls).toEqual([]);
	});
});

describe("geminiToOpenaiResponse — finish reasons (D6)", () => {
	it("STOP → stop, MAX_TOKENS → length, neither carries finish_message", () => {
		for (const [finishReason, expected] of [
			["STOP", "stop"],
			["MAX_TOKENS", "length"],
		] as const) {
			const out = geminiToOpenaiResponse({
				candidates: [candidate([{ text: "hi" }], { finishReason })],
			});
			expect(firstChoice(out).finish_reason).toBe(expected);
			expect(firstChoice(out)).not.toHaveProperty("finish_message");
		}
	});

	it("any other reason → stop + finish_message with the raw reason, and never a note in message.content", () => {
		for (const reason of [
			"SAFETY",
			"RECITATION",
			"BLOCKLIST",
			"PROHIBITED_CONTENT",
			"SPII",
			"MALFORMED_FUNCTION_CALL",
			"MISSING_THOUGHT_SIGNATURE",
			"UNEXPECTED_TOOL_CALL",
			"OTHER",
			"SOMETHING_NEW",
		]) {
			const out = geminiToOpenaiResponse({
				candidates: [candidate([{ text: "partial" }], { finishReason: reason })],
			});
			expect(firstChoice(out)).toEqual({
				index: 0,
				message: { role: "assistant", content: "partial" },
				finish_reason: "stop",
				finish_message: reason,
			});
		}
	});

	it("a missing / empty / non-string finishReason is a plain stop", () => {
		for (const finishReason of [undefined, "", null, 7]) {
			const out = geminiToOpenaiResponse({
				candidates: [candidate([{ text: "hi" }], { finishReason })],
			});
			expect(firstChoice(out).finish_reason).toBe("stop");
			expect(firstChoice(out)).not.toHaveProperty("finish_message");
		}
	});

	it("matches STOP / MAX_TOKENS case-insensitively and keeps the raw value in finish_message", () => {
		expect(
			firstChoice(
				geminiToOpenaiResponse({
					candidates: [candidate([{ text: "hi" }], { finishReason: "max_tokens" })],
				}),
			).finish_reason,
		).toBe("length");
		expect(
			firstChoice(
				geminiToOpenaiResponse({
					candidates: [candidate([{ text: "hi" }], { finishReason: "safety" })],
				}),
			),
		).toEqual({
			index: 0,
			message: { role: "assistant", content: "hi" },
			finish_reason: "stop",
			finish_message: "safety",
		});
	});

	// --- tool-call upgrade (design D6, 2026-11-27) ---

	const WEATHER_CALL = {
		functionCall: { name: "get_weather", args: { city: "Paris" } },
	};

	it("tool-call upgrade: STOP + at least one tool_call → tool_calls, no finish_message", () => {
		for (const finishReason of ["STOP", "stop"]) {
			const out = geminiToOpenaiResponse({
				candidates: [
					candidate([{ text: "Checking." }, WEATHER_CALL], { finishReason }),
				],
			});
			expect(messageOf(out).tool_calls).toHaveLength(1);
			expect(firstChoice(out)).toEqual({
				index: 0,
				message: expect.any(Object),
				finish_reason: "tool_calls",
			});
		}
		// a call alone (no text) upgrades just the same
		expect(
			firstChoice(
				geminiToOpenaiResponse({
					candidates: [candidate([WEATHER_CALL], { finishReason: "STOP" })],
				}),
			).finish_reason,
		).toBe("tool_calls");
	});

	it("tool-call upgrade: STOP without a tool_call stays stop", () => {
		for (const parts of [[{ text: "hi" }], [{ text: "plan", thought: true }], []]) {
			const out = geminiToOpenaiResponse({
				candidates: [candidate(parts, { finishReason: "STOP" })],
			});
			expect(messageOf(out)).not.toHaveProperty("tool_calls");
			expect(firstChoice(out).finish_reason).toBe("stop");
		}
	});

	it("tool-call upgrade: only STOP is upgraded — MAX_TOKENS stays length, other reasons keep stop + finish_message", () => {
		const truncated = geminiToOpenaiResponse({
			candidates: [candidate([WEATHER_CALL], { finishReason: "MAX_TOKENS" })],
		});
		expect(messageOf(truncated).tool_calls).toHaveLength(1);
		expect(firstChoice(truncated).finish_reason).toBe("length");
		expect(firstChoice(truncated)).not.toHaveProperty("finish_message");

		const safety = geminiToOpenaiResponse({
			candidates: [candidate([WEATHER_CALL], { finishReason: "SAFETY" })],
		});
		expect(messageOf(safety).tool_calls).toHaveLength(1);
		expect(firstChoice(safety)).toEqual({
			index: 0,
			message: expect.any(Object),
			finish_reason: "stop",
			finish_message: "SAFETY",
		});
	});

	it("tool-call upgrade counts only calls that became tool_calls — a dropped nameless one does not", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate([{ functionCall: { args: { orphan: true } } }], {
					finishReason: "STOP",
				}),
			],
		});
		expect(messageOf(out)).not.toHaveProperty("tool_calls");
		expect(firstChoice(out).finish_reason).toBe("stop");
	});
});

describe("geminiToOpenaiResponse — blocked prompt (promptFeedback.blockReason)", () => {
	it("no candidates + blockReason → content_filter, finish_message = raw blockReason, empty content", () => {
		const out = geminiToOpenaiResponse({
			promptFeedback: {
				blockReason: "SAFETY",
				blockReasonMessage: "Blocked due to safety.",
				safetyRatings: [],
			},
			usageMetadata: { promptTokenCount: 9, totalTokenCount: 9 },
		});
		expect(out).toEqual({
			id: expect.stringMatching(CHAT_COMPLETION_ID),
			object: "chat.completion",
			created: expect.any(Number),
			model: "",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "" },
					finish_reason: "content_filter",
					finish_message: "SAFETY",
				},
			],
			usage: { prompt_tokens: 9, completion_tokens: 0, total_tokens: 9 },
		});
	});

	it("an empty candidate (no output) with blockReason is content_filter as well", () => {
		for (const candidates of [[], [candidate([])], [{ index: 0 }]]) {
			const out = geminiToOpenaiResponse({
				candidates,
				promptFeedback: { blockReason: "OTHER" },
			});
			expect(firstChoice(out).finish_reason).toBe("content_filter");
			expect(firstChoice(out).finish_message).toBe("OTHER");
			expect(messageOf(out).content).toBe("");
		}
	});

	it("a response that did produce output ignores blockReason and follows its finishReason", () => {
		const out = geminiToOpenaiResponse({
			candidates: [candidate([{ text: "text" }], { finishReason: "STOP" })],
			promptFeedback: { blockReason: "SAFETY" },
		});
		expect(firstChoice(out).finish_reason).toBe("stop");
		expect(firstChoice(out)).not.toHaveProperty("finish_message");
	});

	it("an empty blockReason (absent / empty string / non-string) leaves an empty response a plain stop", () => {
		for (const promptFeedback of [
			undefined,
			{},
			{ blockReason: "" },
			{ blockReason: 7 },
			{ safetyRatings: [] },
		]) {
			const out = geminiToOpenaiResponse({ promptFeedback });
			expect(firstChoice(out)).toEqual({
				index: 0,
				message: { role: "assistant", content: "" },
				finish_reason: "stop",
			});
		}
	});
});

describe("geminiToOpenaiResponse — tool calls", () => {
	it("functionCall → tool_calls with a JSON-string arguments; the upstream id is used when present", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate(
					[
						{ text: "Checking." },
						{
							functionCall: {
								name: "get_weather",
								args: { city: "Paris", unit: "C" },
								id: "fc-upstream-1",
							},
							thoughtSignature: "sig-fc",
						},
						{
							functionCall: {
								name: "get_time",
								args: {},
								id: "fc-upstream-2",
							},
						},
					],
					{ finishReason: "STOP" },
				),
			],
		});
		expect(messageOf(out)).toEqual({
			role: "assistant",
			content: "Checking.",
			tool_calls: [
				{
					id: "fc-upstream-1",
					type: "function",
					function: {
						name: "get_weather",
						arguments: '{"city":"Paris","unit":"C"}',
					},
				},
				{
					id: "fc-upstream-2",
					type: "function",
					function: { name: "get_time", arguments: "{}" },
				},
			],
		});
	});

	it("without an upstream id the deterministic call_<n> is generated, n = index among the functionCall parts", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate([
					{ functionCall: { name: "a", args: { x: 1 } } },
					{ text: "between" },
					{ functionCall: { name: "b", args: { y: 2 }, id: "" } },
					{ functionCall: { name: "c", args: { z: 3 }, id: "real-c" } },
					{ functionCall: { name: "d" } },
				]),
			],
		});
		const calls = messageOf(out).tool_calls as Out[];
		expect(calls.map((call) => call.id)).toEqual([
			"call_0",
			"call_1",
			"real-c",
			"call_3",
		]);
		// n follows the part's position, not the number of generated ids
		expect(calls[3].function).toEqual({ name: "d", arguments: "{}" });
	});

	it("the generated ids are the form the request side treats as gateway-generated (never replayed)", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate([{ functionCall: { name: "a", args: {} } }], {
					finishReason: "STOP",
				}),
			],
		});
		const id = (messageOf(out).tool_calls as Out[])[0].id;
		expect(id).toBe("call_0");
		// round-trip anchor: replaying this assistant message writes no id
		const replay = geminiAssistantReplay(out);
		expect(replay).not.toHaveProperty("id");
	});

	it("degrades a non-object args to {} and a missing name drops the call with a warn (its index is still consumed)", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate([
					{ functionCall: { args: { orphan: true } } },
					{ functionCall: { name: "ok", args: "not-an-object" } },
					{ functionCall: "garbage" },
				]),
			],
		});
		expect(messageOf(out).tool_calls).toEqual([
			{ id: "call_1", type: "function", function: { name: "ok", arguments: "{}" } },
		]);
		expect(
			warnCalls
				.filter((call) => call[0] === "[format-converter] dropped unusable functionCall part")
				.map((call) => call[1]),
		).toEqual([
			{ reason: "missing_function_name", index: 0 },
			{ reason: "not_an_object", index: 2 },
		]);
	});

	it("never emits tool_calls when there is no usable functionCall", () => {
		const out = geminiToOpenaiResponse({
			candidates: [candidate([{ text: "plain" }])],
		});
		expect(messageOf(out)).not.toHaveProperty("tool_calls");
	});
});

/** Replays a converted response's assistant message through the request leg. */
function geminiAssistantReplay(out: Out): Record<string, unknown> {
	const message = messageOf(out);
	const replay = openaiToGeminiRequest({
		model: "m",
		messages: [
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: message.content,
				tool_calls: message.tool_calls,
			},
		],
	} as Parameters<typeof openaiToGeminiRequest>[0]);
	const contents = replay.contents as Array<{ role: string; parts: Out[] }>;
	const callPart = contents[contents.length - 1].parts.find(
		(part) => part.functionCall !== undefined,
	);
	return callPart?.functionCall as Record<string, unknown>;
}

describe("geminiToOpenaiResponse — hygiene", () => {
	it("thoughtSignature never reaches the output, wherever it sat on the input", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate([
					{ text: "thinking", thought: true, thoughtSignature: "SIG-THOUGHT" },
					{ text: "answer", thoughtSignature: "SIG-TEXT" },
					{ text: "", thoughtSignature: "SIG-EMPTY" },
					{
						functionCall: { name: "f", args: {}, id: "x" },
						thoughtSignature: "SIG-CALL",
					},
					],
					{ finishReason: "STOP" },
				),
			],
		});
		const serialized = JSON.stringify(out);
		expect(serialized).not.toContain("thoughtSignature");
		expect(serialized).not.toContain("SIG-");
		expect(serialized).not.toContain("signature");
	});

	it("carries no upstream metadata beyond the mapped fields", () => {
		const out = geminiToOpenaiResponse({
			candidates: [
				candidate([{ text: "hi" }], {
					finishReason: "STOP",
					safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT" }],
					citationMetadata: { citationSources: [] },
					groundingMetadata: {},
					avgLogprobs: -0.1,
					tokenCount: 3,
				}),
			],
			usageMetadata: { promptTokenCount: 1, totalTokenCount: 2 },
			modelVersion: "gemini-test",
			promptFeedback: { safetyRatings: [] },
			serviceTier: "STANDARD",
		});
		expect(Object.keys(out)).toEqual([
			"id",
			"object",
			"created",
			"model",
			"choices",
			"usage",
		]);
		expect(Object.keys(firstChoice(out))).toEqual([
			"index",
			"message",
			"finish_reason",
		]);
		expect(Object.keys(messageOf(out))).toEqual([
			"role",
			"content",
		]);
	});

	it("model comes from modelVersion, falls back to model, else \"\"", () => {
		expect(
			geminiToOpenaiResponse({ candidates: [candidate([])], modelVersion: "m1" })
				.model,
		).toBe("m1");
		expect(
			geminiToOpenaiResponse({ candidates: [candidate([])], model: "m2" }).model,
		).toBe("m2");
		expect(
			geminiToOpenaiResponse({ candidates: [candidate([])], modelVersion: "" })
				.model,
		).toBe("");
	});

	it("never throws on a malformed body and yields the empty completion", () => {
		for (const body of [
			null,
			undefined,
			[],
			"text",
			42,
			{ candidates: "not-an-array" },
			{ candidates: [null] },
			{ candidates: ["text"] },
			{ candidates: [{ content: "not-an-object" }] },
			{ candidates: [{ content: { parts: "not-an-array" } }] },
			{ candidates: [candidate([null, "text", 7, { text: 5 }, { functionCall: 5 }])] },
		]) {
			const out = geminiToOpenaiResponse(body as Out);
			expect(out.object).toBe("chat.completion");
			expect(firstChoice(out).finish_reason).toBe("stop");
			expect(messageOf(out).content).toBe("");
			expect(out).not.toHaveProperty("usage");
		}
		expect(findWarn("[format-converter] dropped malformed candidate content")).toEqual({
			reason: "parts_not_an_array",
		});
		expect(countWarn("[format-converter] dropped malformed response part")).toBe(
			3,
		);
		expect(countWarn("[format-converter] dropped unusable functionCall part")).toBe(
			1,
		);
	});

	it("does not mutate the input", () => {
		const body = {
			candidates: [
				candidate(
					[
						{ text: "t", thought: true, thoughtSignature: "s" },
						{ functionCall: { name: "f", args: { a: 1 }, id: "x" } },
					],
					{ finishReason: "STOP" },
				),
			],
			usageMetadata: FULL_USAGE,
		};
		const snapshot = JSON.stringify(body);
		const out = geminiToOpenaiResponse(body);
		expect(JSON.stringify(body)).toBe(snapshot);
		const args = (messageOf(out).tool_calls as Out[])[0].function;
		// arguments is a fresh JSON string, never a reference into the input
		expect(typeof (args as Out).arguments).toBe("string");
		expect(usageOf(out)).not.toBe(body.usageMetadata);
	});
});

// --- createGeminiToOpenaiStreamTransform (stream, design D7) ---

const MODEL_VERSION = "gemini-test";

/**
 * A realistic alt=sse stream: usageMetadata on every frame as a running
 * total, finishReason only on the last frame, whose only part is an empty
 * text part carrying a signature.
 */
const GEMINI_FRAME_BODIES: Out[] = [
	{
		candidates: [candidate([{ text: "Let me ", thought: true }])],
		usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2, totalTokenCount: 14 },
		modelVersion: MODEL_VERSION,
	},
	{
		candidates: [candidate([{ text: "think", thought: true }, { text: "Hello" }])],
		usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 },
		modelVersion: MODEL_VERSION,
	},
	{
		candidates: [candidate([{ text: " world" }])],
		usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7, totalTokenCount: 19 },
		modelVersion: MODEL_VERSION,
	},
	{
		candidates: [
			{
				content: { role: "model", parts: [{ text: "", thoughtSignature: "SIG-LAST" }] },
				finishReason: "STOP",
				index: 0,
			},
		],
		usageMetadata: {
			promptTokenCount: 12,
			candidatesTokenCount: 9,
			thoughtsTokenCount: 4,
			totalTokenCount: 25,
			cachedContentTokenCount: 6,
		},
		modelVersion: MODEL_VERSION,
	},
];

const GEMINI_FRAMES = GEMINI_FRAME_BODIES.map(frame);

const GEMINI_STREAM = GEMINI_FRAMES.join("");

/** geminiUsageToChat of the stream's LAST frame (candidates 9 + thoughts 4). */
const LAST_FRAME_USAGE = {
	prompt_tokens: 12,
	completion_tokens: 13,
	total_tokens: 25,
	prompt_tokens_details: { cached_tokens: 6 },
	completion_tokens_details: { reasoning_tokens: 4 },
};

const ROLE_CHUNK = { index: 0, delta: { role: "assistant" }, finish_reason: null };

function contentChunk(content: string) {
	return { index: 0, delta: { content }, finish_reason: null };
}

function reasoningChunk(text: string) {
	return { index: 0, delta: { reasoning_content: text }, finish_reason: null };
}

function finishChunk(finish_reason: string, finish_message?: string) {
	return {
		index: 0,
		delta: {},
		finish_reason,
		...(finish_message === undefined ? {} : { finish_message }),
	};
}

/**
 * choices of every chunk in order (`[DONE]` is not a chunk — assert it with
 * doneCount).
 */
function choicesSequence(output: string): unknown[] {
	return parseSseData(output).flatMap((item) =>
		item === "[DONE]" ? [] : [(item as Out).choices],
	);
}

/** Number of usage chunks whose choices are empty (the include_usage tail). */
function tailCount(output: string): number {
	return usageChunks(parseSseData(output)).filter((chunk) =>
		Array.isArray(chunk.choices) && chunk.choices.length === 0
	).length;
}

function sseResponse(text: string): Response {
	return new Response(text, {
		headers: { "content-type": "text/event-stream" },
	});
}

/** The chunk sequence with the per-stream id / created blanked, for comparing two runs. */
function normalizedSequence(output: string): string {
	return JSON.stringify(
		parseSseData(output).map((item) => {
			if (item === "[DONE]") {
				return item;
			}
			const { id: _id, created: _created, ...rest } = item;
			return rest;
		}),
	);
}

/** Feeds the given byte slices to the transform one write at a time. */
async function runSplit(slices: Uint8Array[]): Promise<string> {
	const transform = createGeminiToOpenaiStreamTransform();
	const writer = transform.writable.getWriter();
	const reader = transform.readable.getReader();
	const write = (async () => {
		for (const slice of slices) {
			await writer.write(slice);
		}
		await writer.close();
	})();
	let output = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		output += new TextDecoder().decode(value);
	}
	await write;
	return output;
}

describe("createGeminiToOpenaiStreamTransform — frame sequence", () => {
	it("role chunk → one chunk per part → finish chunk → ONE usage tail chunk → [DONE] exactly once", async () => {
		const output = await runStream(GEMINI_STREAM);
		const items = parseSseData(output);

		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[reasoningChunk("Let me ")],
			[reasoningChunk("think")],
			[contentChunk("Hello")],
			[contentChunk(" world")],
			[finishChunk("stop")],
			[],
		]);
		expect(items[items.length - 1]).toBe("[DONE]");
		expect(doneCount(output)).toBe(1);
		expect(output.endsWith("data: [DONE]\n\n")).toBe(true);

		// usage lives on exactly two chunks: the finish chunk and the ONE tail
		const usageBearing = usageChunks(items);
		expect(usageBearing).toHaveLength(2);
		expect(usageBearing[0].choices).toEqual([finishChunk("stop")]);
		expect(usageBearing[1].choices).toEqual([]);
		expect(usageBearing.map((chunk) => chunk.usage)).toEqual([
			LAST_FRAME_USAGE,
			LAST_FRAME_USAGE,
		]);
		expect(tailCount(output)).toBe(1);
		expect(warnCalls).toEqual([]);
	});

	it("usage is the LAST frame's usageMetadata — never summed across frames", async () => {
		const output = await runStream(GEMINI_STREAM);
		const [finish, tail] = usageChunks(parseSseData(output));
		// candidatesTokenCount ran 2 → 5 → 7 → 9: the last one (9 + 4 thoughts) wins
		expect(finish.usage).toEqual(LAST_FRAME_USAGE);
		expect(tail.usage).toEqual(LAST_FRAME_USAGE);
		expect(finish.usage.completion_tokens).not.toBe(2 + 5 + 7 + 9 + 4);
		expect(finish.usage.prompt_tokens).not.toBe(12 * 4);
	});

	it("a later usageMetadata replaces the earlier one whole — a counter it lacks stays absent", async () => {
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "a" }])],
				usageMetadata: {
					promptTokenCount: 5,
					cachedContentTokenCount: 3,
					totalTokenCount: 5,
				},
			}) +
				frame({
					candidates: [candidate([{ text: "b" }], { finishReason: "STOP" })],
					usageMetadata: {
						promptTokenCount: 5,
						candidatesTokenCount: 2,
						totalTokenCount: 7,
					},
				}),
		);
		const [finish, tail] = usageChunks(parseSseData(output));
		// last frame wins, field by field nothing is merged forward
		const expected = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
		expect(finish.usage).toEqual(expected);
		expect(tail.usage).toEqual(expected);
	});

	it("parseUsageFromSse over the chat stream normalizes to the last frame (billing seam)", async () => {
		const output = await runStream(GEMINI_STREAM);
		const { usage } = await parseUsageFromSse(sseResponse(output));
		expect(usage).toEqual({
			totalTokens: 25,
			promptTokens: 12,
			completionTokens: 13,
			cachedInputTokens: 6,
			cacheCreationTokens: null,
		});
	});

	it("every chunk shares one id / object / created / model, the role chunk included", async () => {
		const items = parseSseData(await runStream(GEMINI_STREAM));
		const chunks = items.filter((item) => item !== "[DONE]") as Out[];
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			expect(chunk.id).toMatch(CHAT_COMPLETION_ID);
			expect(chunk.object).toBe("chat.completion.chunk");
			expect(Number.isInteger(chunk.created)).toBe(true);
			// modelVersion is read before the role chunk is emitted
			expect(chunk.model).toBe(MODEL_VERSION);
		}
		expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(1);
		expect(new Set(chunks.map((chunk) => chunk.created)).size).toBe(1);
		expect(Object.keys(chunks[0])).toEqual([
			"id",
			"object",
			"created",
			"model",
			"choices",
		]);
		expect(Object.keys(chunks[chunks.length - 2])).toEqual([
			"id",
			"object",
			"created",
			"model",
			"choices",
			"usage",
		]);
	});

	it("content and finishReason on the same frame: the delta comes first, then the finish sequence", async () => {
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "Hi" }], { finishReason: "STOP" })],
				usageMetadata: {
					promptTokenCount: 3,
					candidatesTokenCount: 1,
					totalTokenCount: 4,
				},
			}),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[contentChunk("Hi")],
			[finishChunk("stop")],
			[],
		]);
		expect(doneCount(output)).toBe(1);
		const [finish, tail] = usageChunks(parseSseData(output));
		expect(finish.usage).toEqual({
			prompt_tokens: 3,
			completion_tokens: 1,
			total_tokens: 4,
		});
		expect(tail.usage).toEqual(finish.usage);
	});

	it("a finish-only frame after the content frames terminates without an extra delta", async () => {
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "Hi" }])],
				modelVersion: MODEL_VERSION,
			}) +
				frame({
					candidates: [{ finishReason: "STOP", index: 0 }],
					modelVersion: MODEL_VERSION,
				}),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[contentChunk("Hi")],
			[finishChunk("stop")],
		]);
		expect(doneCount(output)).toBe(1);
		// no usage was ever reported: no usage tail is invented, [DONE] still exactly once
		expect(usageChunks(parseSseData(output))).toEqual([]);
		expect(tailCount(output)).toBe(0);
	});

	it("empty text parts emit nothing; part order is kept across kinds", async () => {
		const output = await runStream(
			frame({
				candidates: [
					candidate([
						{ text: "" },
						{ text: "a", thought: true },
						{ text: "b" },
						{ text: "", thought: true },
					]),
				],
			}),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[reasoningChunk("a")],
			[contentChunk("b")],
		]);
	});

	it("model is the first reported modelVersion (else `model`), \"\" when a stream reports none", async () => {
		const none = parseSseData(
			await runStream(frame({ candidates: [candidate([{ text: "Hi" }])] })),
		);
		expect((none[0] as Out).model).toBe("");
		const byModel = parseSseData(
			await runStream(
				frame({ candidates: [candidate([{ text: "Hi" }])], model: "via-model" }),
			),
		);
		expect((byModel[0] as Out).model).toBe("via-model");
	});
});

describe("createGeminiToOpenaiStreamTransform — finish reasons", () => {
	async function runFinish(finishReason: unknown): Promise<unknown[]> {
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "Hi" }], { finishReason })],
				modelVersion: MODEL_VERSION,
			}),
		);
		return choicesSequence(output);
	}

	it("STOP → stop and MAX_TOKENS → length, neither with finish_message", async () => {
		expect(await runFinish("STOP")).toEqual([
			[ROLE_CHUNK],
			[contentChunk("Hi")],
			[finishChunk("stop")],
		]);
		expect(await runFinish("MAX_TOKENS")).toEqual([
			[ROLE_CHUNK],
			[contentChunk("Hi")],
			[finishChunk("length")],
		]);
	});

	it("any other reason → stop + finish_message with the raw reason, on the finish chunk only", async () => {
		const reasons = [
			"SAFETY",
			"RECITATION",
			"MALFORMED_FUNCTION_CALL",
			"MISSING_THOUGHT_SIGNATURE",
			"OTHER",
			"NEW_ONE",
		];
		for (const reason of reasons) {
			const sequence = await runFinish(reason);
			expect(sequence).toEqual([
				[ROLE_CHUNK],
				[contentChunk("Hi")],
				[finishChunk("stop", reason)],
			]);
			// never a note in the text stream
			expect(JSON.stringify(sequence[1])).not.toContain(reason);
		}
	});

	it("an empty / missing finishReason is not a finish: the stream stays unterminated", async () => {
		for (const finishReason of [undefined, "", null, 7]) {
			const output = await runStream(
				frame({ candidates: [candidate([{ text: "Hi" }], { finishReason })] }),
			);
			expect(choicesSequence(output)).toEqual([
				[ROLE_CHUNK],
				[contentChunk("Hi")],
			]);
			expect(doneCount(output)).toBe(0);
		}
	});

	// --- tool-call upgrade (design D6, 2026-11-27) ---

	const STREAM_WEATHER_CALL = {
		functionCall: { name: "get_weather", args: { city: "Paris" } },
	};

	/**
	 * A finish-only frame: no part, only the reason — plus, on request, a usage
	 * total (which makes the transform append its `choices: []` usage tail).
	 */
	function finishOnlyFrame(finishReason: string, withUsage = false): string {
		return frame({
			candidates: [{ finishReason, index: 0 }],
			...(withUsage
				? {
						usageMetadata: {
							promptTokenCount: 7,
							candidatesTokenCount: 3,
							totalTokenCount: 10,
						},
					}
				: {}),
			modelVersion: MODEL_VERSION,
		});
	}

	it("tool-call upgrade: a functionCall part anywhere earlier in the response turns STOP into tool_calls", async () => {
		// the call in an earlier frame; the finish frame itself carries no part
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "Checking." }, STREAM_WEATHER_CALL])],
				modelVersion: MODEL_VERSION,
			}) +
				frame({
					candidates: [candidate([{ text: "" }])],
					modelVersion: MODEL_VERSION,
				}) +
				finishOnlyFrame("STOP", true),
		);
		const items = parseSseData(output);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[contentChunk("Checking.")],
			[
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "call_0",
								type: "function",
								function: {
									name: "get_weather",
									arguments: '{"city":"Paris"}',
								},
							},
						],
					},
					finish_reason: null,
				},
			],
			[finishChunk("tool_calls")],
			// the include_usage tail, unchanged by the upgrade
			[],
		]);
		// … then the include_usage tail (the last item before [DONE])
		expect(items.at(-3)).toMatchObject({
			choices: [{ delta: {}, finish_reason: "tool_calls" }],
			usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
		});
		expect(items.at(-2)).toEqual({
			id: expect.any(String),
			object: "chat.completion.chunk",
			created: expect.any(Number),
			model: MODEL_VERSION,
			choices: [],
			usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
		});
		expect(items.at(-1)).toBe("[DONE]");
		expect(doneCount(output)).toBe(1);
		// lowercase STOP upgrades too
		expect(
			finishOf(
				parseSseData(
					await runStream(
						frame({ candidates: [candidate([STREAM_WEATHER_CALL])] }) +
							finishOnlyFrame("stop"),
					),
				).at(-2) as Out,
			),
		).toBe("tool_calls");
	});

	it("tool-call upgrade: STOP without any functionCall part stays stop", async () => {
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "plan", thought: true }, { text: "Hi" }])],
				modelVersion: MODEL_VERSION,
			}) + finishOnlyFrame("STOP"),
		);
		expect(choicesSequence(output).at(-1)).toEqual([finishChunk("stop")]);
	});

	it("tool-call upgrade: only STOP is upgraded — MAX_TOKENS stays length, other reasons keep stop + finish_message", async () => {
		const withCall = (finishReason: string): Promise<string> =>
			runStream(
				frame({ candidates: [candidate([STREAM_WEATHER_CALL])] }) +
					finishOnlyFrame(finishReason),
			);
		expect(choicesSequence(await withCall("MAX_TOKENS")).at(-1)).toEqual([
			finishChunk("length"),
		]);
		expect(choicesSequence(await withCall("SAFETY")).at(-1)).toEqual([
			finishChunk("stop", "SAFETY"),
		]);
	});

	it("tool-call upgrade counts only emitted calls — a dropped nameless one does not", async () => {
		const output = await runStream(
			frame({
				candidates: [candidate([{ functionCall: { args: { orphan: true } } }])],
			}) + finishOnlyFrame("STOP"),
		);
		expect(choicesSequence(output)).toEqual([[ROLE_CHUNK], [finishChunk("stop")]]);
	});

	it("an in-stream error after a functionCall keeps its own terminal shape (stop, never upgraded)", async () => {
		const output = await runStream(
			frame({ candidates: [candidate([STREAM_WEATHER_CALL])] }) +
				frame({ error: { code: 503, message: "upstream", status: "UNAVAILABLE" } }),
		);
		expect(choicesSequence(output).at(-1)).toEqual([finishChunk("stop")]);
	});
});

describe("createGeminiToOpenaiStreamTransform — tool calls", () => {
	function toolCallChunk(
		index: number,
		id: string,
		name: string,
		args: Record<string, unknown>,
	) {
		return {
			index: 0,
			delta: {
				tool_calls: [
					{
						index,
						id,
						type: "function",
						function: { name, arguments: JSON.stringify(args) },
					},
				],
			},
			finish_reason: null,
		};
	}

	it("each functionCall part → ONE complete delta.tool_calls entry; index and generated ids are response-wide", async () => {
		const output = await runStream(
			frame({
				candidates: [
					candidate([
						{
							functionCall: {
								name: "get_weather",
								args: { city: "Paris" },
								id: "fc-upstream-1",
							},
							thoughtSignature: "SIG-FC",
						},
					]),
				],
			}) +
				frame({
					// two calls arriving in one frame: one chunk each
					candidates: [
						candidate([
							{ functionCall: { name: "get_time", args: {} } },
							{ functionCall: { name: "get_news", args: { topic: "tech" } } },
						]),
					],
				}) +
				frame({ candidates: [{ finishReason: "STOP", index: 0 }] }),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[toolCallChunk(0, "fc-upstream-1", "get_weather", { city: "Paris" })],
			[toolCallChunk(1, "call_1", "get_time", {})],
			[toolCallChunk(2, "call_2", "get_news", { topic: "tech" })],
			// tool-call upgrade (design D6): STOP after a functionCall is tool_calls
			[finishChunk("tool_calls")],
		]);
		expect(doneCount(output)).toBe(1);
		expect(JSON.stringify(parseSseData(output))).not.toContain("SIG-");
	});

	it("a nameless functionCall is dropped with a warn and still consumes its index", async () => {
		const output = await runStream(
			frame({
				candidates: [
					candidate([
						{ functionCall: { args: { orphan: true } } },
						{ functionCall: { name: "ok", args: {} } },
					]),
				],
			}),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[toolCallChunk(1, "call_1", "ok", {})],
		]);
		expect(findWarn("[format-converter] dropped unusable functionCall part")).toEqual({
			reason: "missing_function_name",
			index: 0,
		});
	});

	it("text, a thought and a function call in one frame → one chunk per part in content order", async () => {
		const output = await runStream(
			frame({
				candidates: [
					candidate([
						{ text: "plan", thought: true },
						{ text: "Calling." },
						{ functionCall: { name: "f", args: { a: 1 } } },
					]),
				],
			}),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[reasoningChunk("plan")],
			[contentChunk("Calling.")],
			[toolCallChunk(0, "call_0", "f", { a: 1 })],
		]);
	});
});

describe("createGeminiToOpenaiStreamTransform — blocked prompt", () => {
	it("blockReason without candidates → content_filter terminal chunk with finish_message, usage tail, [DONE]", async () => {
		const output = await runStream(
			frame({
				promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "Blocked." },
				usageMetadata: { promptTokenCount: 9, totalTokenCount: 9 },
			}),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[finishChunk("content_filter", "SAFETY")],
			[],
		]);
		expect(doneCount(output)).toBe(1);
		const [finish, tail] = usageChunks(parseSseData(output));
		expect(finish.usage).toEqual({
			prompt_tokens: 9,
			completion_tokens: 0,
			total_tokens: 9,
		});
		expect(tail.usage).toEqual(finish.usage);
	});

	it("blockReason with an empty candidate (no visible output) is content_filter as well", async () => {
		for (const candidates of [[], [candidate([])], [{ index: 0 }]]) {
			const output = await runStream(
				frame({ candidates, promptFeedback: { blockReason: "OTHER" } }),
			);
			expect(choicesSequence(output)).toEqual([
				[ROLE_CHUNK],
				[finishChunk("content_filter", "OTHER")],
			]);
			expect(doneCount(output)).toBe(1);
		}
	});

	it("a frame with visible output ignores blockReason (its finishReason decides)", async () => {
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "text" }], { finishReason: "STOP" })],
				promptFeedback: { blockReason: "SAFETY" },
			}),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[contentChunk("text")],
			[finishChunk("stop")],
		]);
	});

	it("an empty blockReason leaves the frame unterminated", async () => {
		for (const promptFeedback of [{}, { blockReason: "" }, { blockReason: 7 }]) {
			const output = await runStream(frame({ promptFeedback }));
			expect(choicesSequence(output)).toEqual([[ROLE_CHUNK]]);
			expect(doneCount(output)).toBe(0);
		}
	});
});

describe("createGeminiToOpenaiStreamTransform — in-stream error and truncation", () => {
	const ERROR_FRAME = frame({
		error: {
			code: 429,
			message: "Resource has been exhausted",
			status: "RESOURCE_EXHAUSTED",
		},
	});

	it("an error payload → one terminal chunk (finish_reason stop) + [DONE] + warn", async () => {
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "partial" }])],
				modelVersion: MODEL_VERSION,
			}) + ERROR_FRAME,
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[contentChunk("partial")],
			[finishChunk("stop")],
		]);
		expect(doneCount(output)).toBe(1);
		expect(warnCalls).toEqual([
			[
				"[format-converter] upstream stream error",
				{
					error_type: "RESOURCE_EXHAUSTED",
					error_message: "Resource has been exhausted",
				},
			],
		]);
	});

	it("after an error every later frame is ignored (no delta, no usage tail, no second [DONE])", async () => {
		const output = await runStream(
			ERROR_FRAME +
				frame({
					candidates: [candidate([{ text: "late" }])],
					modelVersion: MODEL_VERSION,
				}) +
				frame({
					candidates: [{ finishReason: "STOP", index: 0 }],
					usageMetadata: { promptTokenCount: 1, totalTokenCount: 1 },
				}),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[finishChunk("stop")],
		]);
		expect(doneCount(output)).toBe(1);
		expect(usageChunks(parseSseData(output))).toEqual([]);
	});

	it("error payload variants are all an error: string error, code only, unknown shape", async () => {
		const cases: Array<[Out, Out]> = [
			[{ error: "boom" }, { error_type: "unknown", error_message: "boom" }],
			[{ error: { code: 500 } }, { error_type: "500", error_message: "" }],
			[{ error: { message: "m" } }, { error_type: "unknown", error_message: "m" }],
			[{ error: 7 }, { error_type: "unknown", error_message: "" }],
		];
		for (const [body, expected] of cases) {
			warnCalls = [];
			const output = await runStream(frame(body));
			expect(choicesSequence(output)).toEqual([
				[ROLE_CHUNK],
				[finishChunk("stop")],
			]);
			expect(doneCount(output)).toBe(1);
			expect(warnCalls).toEqual([
				["[format-converter] upstream stream error", expected],
			]);
		}
	});

	it("a truncated stream (no finishReason frame) emits no [DONE] and no finish chunk; flush adds nothing", async () => {
		const output = await runStream(GEMINI_FRAMES.slice(0, 3).join(""));
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[reasoningChunk("Let me ")],
			[reasoningChunk("think")],
			[contentChunk("Hello")],
			[contentChunk(" world")],
		]);
		expect(doneCount(output)).toBe(0);
		expect(output).not.toContain("finish_reason\":\"stop");
		expect(usageChunks(parseSseData(output))).toEqual([]);
		expect(warnCalls).toEqual([]);
	});

	it("an empty stream emits nothing at all", async () => {
		for (const input of ["", "\n\n", ": keep-alive\n\n", "event: message\n\n"]) {
			expect(await runStream(input)).toBe("");
		}
	});

	it("a residual unterminated line at EOF is never parsed", async () => {
		const output = await runStream(
			frame({ candidates: [candidate([{ text: "Hello" }])] }) +
				frameLine({
					candidates: [candidate([{ text: "lost" }], { finishReason: "STOP" })],
				}),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[contentChunk("Hello")],
		]);
		expect(doneCount(output)).toBe(0);
		expect(warnCalls).toEqual([]);
	});

	it("frames after the finish frame are ignored: no second finish and no second [DONE]", async () => {
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "Hi" }], { finishReason: "STOP" })],
				usageMetadata: { promptTokenCount: 3, totalTokenCount: 3 },
			}) +
				frame({ candidates: [candidate([{ text: "late" }])] }) +
				frame({ candidates: [{ finishReason: "MAX_TOKENS", index: 0 }] }) +
				'data: {"error":{"message":"late error"}}\n\n',
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[contentChunk("Hi")],
			[finishChunk("stop")],
			[],
		]);
		expect(doneCount(output)).toBe(1);
		expect(tailCount(output)).toBe(1);
		expect(warnCalls).toEqual([]);
	});
});

describe("createGeminiToOpenaiStreamTransform — dirty frames and framing", () => {
	it("a dirty frame is skipped with a warn and the stream goes on", async () => {
		const dirty = [
			'data: {not json\n\n',
			"data: [1,2]\n\n",
			'data: "text"\n\n',
			"data: 42\n\n",
			"data: null\n\n",
			'data: {"something":"else"}\n\n',
			'data: {"modelVersion":"m"}\n\n',
			'data: {"candidates":{"not":"an array"}}\n\n',
			'data: {"usageMetadata":"not an object"}\n\n',
		];
		const output = await runStream(
			dirty.slice(0, 3).join("") +
				frame({ candidates: [candidate([{ text: "a" }])] }) +
				dirty.slice(3, 8).join("") +
				frame({
					candidates: [candidate([{ text: "b" }], { finishReason: "STOP" })],
				}) +
				dirty[8],
		);
		// every dirty frame before the finish frame was passed over…
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[contentChunk("a")],
			[contentChunk("b")],
			[finishChunk("stop")],
		]);
		expect(doneCount(output)).toBe(1);
		// …and the one after it is swallowed by the finished guard, not warned
		expect(countWarn("[format-converter] dropped malformed usageMetadata")).toBe(0);
		expect(countWarn("[format-converter] skipped invalid stream frame")).toBe(8);
		expect(warnCalls.map((call) => (call[1] as Out).reason)).toEqual([
			"invalid_json",
			"not_an_object",
			"not_an_object",
			"not_an_object",
			"not_an_object",
			"unexpected_shape",
			"unexpected_shape",
			"candidates_not_an_array",
		]);
	});

	it("a malformed usageMetadata is warned and does not replace the last good one", async () => {
		const output = await runStream(
			frame({
				candidates: [candidate([{ text: "a" }])],
				usageMetadata: {
					promptTokenCount: 4,
					candidatesTokenCount: 1,
					totalTokenCount: 5,
				},
			}) +
				'data: {"usageMetadata":[]}\n\n' +
				frame({ candidates: [{ finishReason: "STOP", index: 0 }] }),
		);
		expect(findWarn("[format-converter] dropped malformed usageMetadata")).toEqual({
			reason: "not_an_object",
		});
		const [finish] = usageChunks(parseSseData(output));
		expect(finish.usage).toEqual({
			prompt_tokens: 4,
			completion_tokens: 1,
			total_tokens: 5,
		});
	});

	it("ignores non-data lines, empty data lines, an upstream [DONE], and CRLF line endings", async () => {
		const crlf = (body: Out): string => `data: ${JSON.stringify(body)}\r\n\r\n`;
		const output = await runStream(
			": stream opened\r\n\r\n" +
				"event: message\r\n" +
				crlf({ candidates: [candidate([{ text: "Hi" }])], modelVersion: MODEL_VERSION }) +
				"data:\r\n\r\n" +
				"data: [DONE]\r\n\r\n" +
				"id: 7\r\n" +
				"retry: 100\r\n\r\n" +
				crlf({ candidates: [{ finishReason: "STOP", index: 0 }] }),
		);
		expect(choicesSequence(output)).toEqual([
			[ROLE_CHUNK],
			[contentChunk("Hi")],
			[finishChunk("stop")],
		]);
		expect(doneCount(output)).toBe(1);
		expect(warnCalls).toEqual([]);
	});

	it("a frame split across two byte chunks is parsed correctly", async () => {
		const bytes = new TextEncoder().encode(GEMINI_STREAM);
		// cut the second frame's line in the middle of its first text value
		const frameTwo = frameLine(GEMINI_FRAME_BODIES[1]);
		const cut =
			GEMINI_STREAM.indexOf(frameTwo) + frameTwo.indexOf('"think"') + 4;
		expect(cut).toBeGreaterThan(frameTwo.length);
		expect(GEMINI_STREAM.slice(cut - 12, cut)).not.toContain("\n");

		const transform = createGeminiToOpenaiStreamTransform();
		const writer = transform.writable.getWriter();
		const reader = transform.readable.getReader();
		// Not awaited before the reads below: a write is backpressured until
		// the readable side is drained, so awaiting it first would deadlock.
		const firstWrite = writer.write(bytes.slice(0, cut));
		// the complete first frame is out already (role + its reasoning delta)…
		const early = [
			new TextDecoder().decode((await reader.read()).value),
			new TextDecoder().decode((await reader.read()).value),
		];
		await firstWrite;
		expect(choicesSequence(early.join(""))).toEqual([
			[ROLE_CHUNK],
			[reasoningChunk("Let me ")],
		]);
		const write = (async () => {
			await writer.write(bytes.slice(cut));
			await writer.close();
		})();
		let rest = "";
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			rest += new TextDecoder().decode(value);
		}
		await write;
		// …the split frame contributed nothing until its second half arrived
		expect(choicesSequence(rest)).toEqual([
			[reasoningChunk("think")],
			[contentChunk("Hello")],
			[contentChunk(" world")],
			[finishChunk("stop")],
			[],
		]);
		expect(normalizedSequence(early.join("") + rest)).toBe(
			normalizedSequence(await runStream(GEMINI_STREAM)),
		);
	});

	it("a frame split at every byte (multi-byte characters included) yields the same stream", async () => {
		const text = "你好 🌍 ok";
		const single = frame({
			candidates: [candidate([{ text }], { finishReason: "STOP" })],
			usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
		});
		const expected = await runStream(single);
		expect(choicesSequence(expected)).toEqual([
			[ROLE_CHUNK],
			[contentChunk(text)],
			[finishChunk("stop")],
			[],
		]);
		// every cut position of the stream
		const bytes = new TextEncoder().encode(single);
		for (let cut = 1; cut < bytes.length; cut += 1) {
			expect(normalizedSequence(await runSplit([bytes.slice(0, cut), bytes.slice(cut)]))).toBe(
				normalizedSequence(expected),
			);
		}
		// and one byte per write
		const perByte = await runStream(single, 1);
		expect(normalizedSequence(perByte)).toBe(normalizedSequence(expected));
		expect(normalizedSequence(await runStream(GEMINI_STREAM, 1))).toBe(
			normalizedSequence(await runStream(GEMINI_STREAM)),
		);
	});
});

describe("createGeminiToOpenaiStreamTransform — downstream seam (chat hub contract)", () => {
	// design D11: the gemini → anthropic diagonal turns the cached-read split on.
	// The chat hub keeps the cached read INSIDE prompt_tokens; with
	// `carryCachedTokens` the chat → anthropic leg reports it Anthropic-style
	// (input_tokens = prompt − cached, cache_read_input_tokens = cached) and
	// the billing seam — which reads the converted stream — keeps the discount.
	// The next test is the SAME stream without the option: the hub contract is
	// unchanged for every other caller of the leg.
	it("feeds the chat→anthropic stream leg with the cached-read split (`carryCachedTokens`, design D11) — usage rides the finish chunk", async () => {
		const chat = await runStream(GEMINI_STREAM);
		const anthropic = await runThrough(
			createOpenaiToAnthropicStreamTransform(MODEL_VERSION, {
				carryCachedTokens: true,
			}),
			chat,
		);
		const { usage } = await parseUsageFromSse(sseResponse(anthropic));
		// the prompt stays the total (6 non-cached + 6 cached), the cached read
		// is kept instead of lost
		expect(usage).toEqual({
			totalTokens: 25,
			promptTokens: 12,
			completionTokens: 13,
			cachedInputTokens: 6,
			cacheCreationTokens: null,
		});
		// exactly one message_delta carrying the split counters, then one message_stop
		const blocks = anthropic.split("\n\n").filter((block) => block.trim() !== "");
		const deltas = blocks.filter((block) => block.includes("event: message_delta"));
		expect(deltas).toHaveLength(1);
		expect(JSON.parse(deltas[0].split("\n")[1].slice("data: ".length)).usage).toEqual({
			output_tokens: 13,
			input_tokens: 6,
			cache_read_input_tokens: 6,
		});
		expect(blocks.filter((block) => block.includes("event: message_stop"))).toHaveLength(
			1,
		);
		expect(blocks[blocks.length - 1]).toContain("event: message_stop");
	});

	it("the same leg WITHOUT the option keeps the hub's total-only usage — no cache field is ever emitted (opt-in contract)", async () => {
		const chat = await runStream(GEMINI_STREAM);
		const anthropic = await runThrough(
			createOpenaiToAnthropicStreamTransform(MODEL_VERSION),
			chat,
		);
		const { usage } = await parseUsageFromSse(sseResponse(anthropic));
		// the hub's prompt_tokens carries the cached read; the leg forwards the
		// total alone — the pre-D11 bytes, locked so the option stays opt-in
		expect(usage).toEqual({
			totalTokens: 25,
			promptTokens: 12,
			completionTokens: 13,
			cachedInputTokens: null,
			cacheCreationTokens: null,
		});
		expect(messageDeltaOf(anthropic).usage).toEqual({ output_tokens: 13, input_tokens: 12 });
		expect(anthropic).not.toContain("cache_read_input_tokens");
	});

	it("feeds the chat→responses stream leg with usage intact (cached and reasoning details survive)", async () => {
		const chat = await runStream(GEMINI_STREAM);
		const responses = await runThrough(
			createOpenaiToResponsesStreamTransform(),
			chat,
		);
		const events = responses
			.split("\n\n")
			.filter((block) => block.trim() !== "")
			.map((block) => JSON.parse(block.slice("data: ".length)) as Out);
		const completed = events.find((event) => event.type === "response.completed");
		expect(completed?.response).toMatchObject({
			id: expect.stringMatching(/^resp_[0-9a-f-]{36}$/),
			model: MODEL_VERSION,
			status: "completed",
			usage: {
				input_tokens: 12,
				output_tokens: 13,
				total_tokens: 25,
				input_tokens_details: { cached_tokens: 6 },
				output_tokens_details: { reasoning_tokens: 4 },
			},
		});
		expect(events.map((event) => event.type)).not.toContain("response.failed");
	});

	// --- tool-call upgrade seen through both chat-hub legs (design D6) ---

	/** A tool-call step: one frame with the call, then a finish-only frame. */
	const TOOL_STEP_STREAM =
		frame({
			candidates: [
				candidate([
					{ text: "Checking." },
					{ functionCall: { name: "get_weather", args: { city: "Paris" } } },
				]),
			],
			usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
			modelVersion: MODEL_VERSION,
		}) +
		frame({
			candidates: [{ finishReason: "STOP", index: 0 }],
			usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 5, totalTokenCount: 12 },
			modelVersion: MODEL_VERSION,
		});

	/** The data payload of the single message_delta event of an anthropic stream. */
	function messageDeltaOf(anthropic: string): Out {
		const deltas = anthropic
			.split("\n\n")
			.filter((block) => block.includes("event: message_delta"));
		expect(deltas).toHaveLength(1);
		return JSON.parse(deltas[0].split("\n")[1].slice("data: ".length)) as Out;
	}

	it("feeds the chat→anthropic stream leg: a tool-call step ends with stop_reason tool_use", async () => {
		const chat = await runStream(TOOL_STEP_STREAM);
		const anthropic = await runThrough(
			createOpenaiToAnthropicStreamTransform(MODEL_VERSION),
			chat,
		);
		const messageDelta = messageDeltaOf(anthropic);
		expect(messageDelta.delta).toEqual({ stop_reason: "tool_use" });
		// usage still rides the finish chunk through the leg
		expect(messageDelta.usage).toEqual({ output_tokens: 5, input_tokens: 7 });
		// the tool really is delivered as a tool_use block
		expect(anthropic).toContain('"type":"tool_use"');
		expect(anthropic).toContain('"name":"get_weather"');
	});

	it("the same leg: a text-only step still ends with end_turn (the upgrade is not a blanket change)", async () => {
		const anthropic = await runThrough(
			createOpenaiToAnthropicStreamTransform(MODEL_VERSION),
			await runStream(GEMINI_STREAM),
		);
		expect(messageDeltaOf(anthropic).delta).toEqual({ stop_reason: "end_turn" });
	});

	it("feeds the chat→responses stream leg: the tool-call step completes with the function_call item", async () => {
		const responses = await runThrough(
			createOpenaiToResponsesStreamTransform(),
			await runStream(TOOL_STEP_STREAM),
		);
		const events = responses
			.split("\n\n")
			.filter((block) => block.trim() !== "")
			.map((block) => JSON.parse(block.slice("data: ".length)) as Out);
		const completed = events.find((event) => event.type === "response.completed");
		expect(completed?.response).toMatchObject({
			status: "completed",
			output: [
				{
					type: "message",
					content: [{ type: "output_text", text: "Checking." }],
				},
				{
					type: "function_call",
					call_id: "call_0",
					name: "get_weather",
					arguments: '{"city":"Paris"}',
					status: "completed",
				},
			],
			usage: { input_tokens: 7, output_tokens: 5, total_tokens: 12 },
		});
		expect(events.map((event) => event.type)).not.toContain("response.failed");
	});
});

// --- anthropic inbound diagonal: cached-read split (design D11) ---
// The gemini → chat hops keep OpenAI usage semantics (the cached read sits
// inside prompt_tokens); the chat → anthropic hop used to forward that total
// alone, so an anthropic client lost the cache read and the diagonal was
// billed without the discount. Gemini has cache reads only — no cache writes —
// so the split is exact. Opt-in on the stream transform (`carryCachedTokens`);
// unconditional on geminiToAnthropicResponse, whose only caller is this
// diagonal.

describe("gemini → anthropic diagonal — cached-read split (design D11)", () => {
	/** A chat completion SSE `data:` chunk, blank-line terminated. */
	function chatChunk(body: Out): string {
		return `data: ${JSON.stringify(body)}\n\n`;
	}

	/** `data:` payloads of an anthropic SSE stream, in order. */
	function anthropicEvents(anthropic: string): Out[] {
		return anthropic
			.split("\n\n")
			.filter((block) => block.trim() !== "")
			.map(
				(block) => JSON.parse(block.split("\n")[1].slice("data: ".length)) as Out,
			);
	}

	/**
	 * A two-chunk chat stream — the role chunk and the finish chunk — both
	 * carrying `usage`, so message_start AND message_delta see it.
	 */
	function twoChunkStream(usage: Out): string {
		return (
			chatChunk({ choices: [ROLE_CHUNK], usage }) +
			chatChunk({ choices: [finishChunk("stop")], usage })
		);
	}

	/** message_start's id is random per run — neutralized for byte comparisons. */
	function withoutMessageId(anthropic: string): string {
		return anthropic.replace(/msg_[0-9a-f-]{36}/, "msg_ID");
	}

	function usageWith(cached: unknown): Out {
		return {
			prompt_tokens: 100,
			completion_tokens: 7,
			total_tokens: 107,
			...(cached === undefined
				? {}
				: { prompt_tokens_details: { cached_tokens: cached } }),
		};
	}

	/**
	 * The anthropic stream of a two-chunk chat stream carrying `usage`, through
	 * the chat → anthropic leg with the given options.
	 */
	async function leg(
		usage: Out,
		opts?: { carryCachedTokens?: boolean },
	): Promise<string> {
		const anthropic = await runThrough(
			createOpenaiToAnthropicStreamTransform(MODEL_VERSION, opts),
			twoChunkStream(usage),
		);
		return withoutMessageId(anthropic);
	}

	/** `leg` with the cached-read split on. */
	function legWithSplit(usage: Out): Promise<string> {
		return leg(usage, { carryCachedTokens: true });
	}

	/** usage of the message_start event of an anthropic stream. */
	function startUsageOf(events: Out[]): unknown {
		return (events.find((event) => event.type === "message_start")?.message as Out)
			.usage;
	}

	/** usage of the single message_delta event of an anthropic stream. */
	function deltaUsageOf(events: Out[]): unknown {
		return events.find((event) => event.type === "message_delta")?.usage;
	}

	/** geminiToAnthropicResponse of a plain text answer reporting `usageMetadata`. */
	function respondTo(usageMetadata: Out): Out {
		return geminiToAnthropicResponse({
			candidates: [candidate([{ text: "Hello!" }], { finishReason: "STOP" })],
			usageMetadata,
		});
	}

	/** A usageMetadata without any cached counter. */
	const UNCACHED_METADATA = { promptTokenCount: 100, candidatesTokenCount: 7 };

	it("non-stream geminiToAnthropicResponse: usage is split Anthropic-style; the billing seam keeps the total prompt AND the cached read", () => {
		const out = geminiToAnthropicResponse({
			candidates: [candidate([{ text: "Hello!" }], { finishReason: "STOP" })],
			usageMetadata: FULL_USAGE,
			modelVersion: MODEL_VERSION,
		});
		// prompt 100 + tool-use 5 = 105, 40 of them a cache read → 65 non-cached;
		// completion candidates 20 + thoughts 30
		expect(out.usage).toEqual({
			input_tokens: 65,
			cache_read_input_tokens: 40,
			output_tokens: 50,
		});
		// normalizeUsage folds input + cache_read back into the prompt total
		expect(parseUsageFromJson(out)).toEqual({
			totalTokens: 155,
			promptTokens: 105,
			completionTokens: 50,
			cachedInputTokens: 40,
			cacheCreationTokens: null,
		});
	});

	it("non-stream: a reported 0 is emitted as 0; no cached counter → the hub's usage, untouched", () => {
		expect(respondTo({ ...UNCACHED_METADATA, cachedContentTokenCount: 0 }).usage).toEqual({
			input_tokens: 100,
			cache_read_input_tokens: 0,
			output_tokens: 7,
		});
		expect(respondTo(UNCACHED_METADATA).usage).toEqual({
			input_tokens: 100,
			output_tokens: 7,
		});
	});

	it("non-stream: an out-of-range cached count is clamped into [0, prompt_tokens]", () => {
		const usageOf = (cachedContentTokenCount: number) =>
			respondTo({ ...UNCACHED_METADATA, cachedContentTokenCount }).usage;
		// more cached than prompt → the whole prompt is a cache read
		expect(usageOf(150)).toEqual({
			input_tokens: 0,
			cache_read_input_tokens: 100,
			output_tokens: 7,
		});
		// a negative count → no cache read at all
		expect(usageOf(-5)).toEqual({
			input_tokens: 100,
			cache_read_input_tokens: 0,
			output_tokens: 7,
		});
	});

	it("stream: message_start and the terminal message_delta BOTH carry the split; the SSE usage parser recovers total prompt + cached read", async () => {
		const text = await legWithSplit(usageWith(40));
		const events = anthropicEvents(text);
		expect(startUsageOf(events)).toEqual({
			input_tokens: 60,
			cache_read_input_tokens: 40,
			output_tokens: 0,
		});
		expect(deltaUsageOf(events)).toEqual({
			output_tokens: 7,
			input_tokens: 60,
			cache_read_input_tokens: 40,
		});
		expect(events.at(-1)?.type).toBe("message_stop");
		const { usage } = await parseUsageFromSse(sseResponse(text));
		expect(usage).toEqual({
			totalTokens: 107,
			promptTokens: 100,
			completionTokens: 7,
			cachedInputTokens: 40,
			cacheCreationTokens: null,
		});
	});

	it("stream: a reported 0 is emitted as 0 on both usage sites", async () => {
		const events = anthropicEvents(await legWithSplit(usageWith(0)));
		expect(startUsageOf(events)).toEqual({
			input_tokens: 100,
			cache_read_input_tokens: 0,
			output_tokens: 0,
		});
		expect(deltaUsageOf(events)).toEqual({
			output_tokens: 7,
			input_tokens: 100,
			cache_read_input_tokens: 0,
		});
	});

	it("stream: an out-of-range cached count is clamped on both usage sites", async () => {
		const eventsOf = async (cached: number) =>
			anthropicEvents(await legWithSplit(usageWith(cached)));
		// more cached than prompt → the whole prompt is a cache read
		let events = await eventsOf(150);
		expect(startUsageOf(events)).toEqual({
			input_tokens: 0,
			cache_read_input_tokens: 100,
			output_tokens: 0,
		});
		expect(deltaUsageOf(events)).toEqual({
			output_tokens: 7,
			input_tokens: 0,
			cache_read_input_tokens: 100,
		});
		// a negative count → no cache read at all
		events = await eventsOf(-5);
		expect(startUsageOf(events)).toEqual({
			input_tokens: 100,
			cache_read_input_tokens: 0,
			output_tokens: 0,
		});
		expect(deltaUsageOf(events)).toEqual({
			output_tokens: 7,
			input_tokens: 100,
			cache_read_input_tokens: 0,
		});
	});

	it("stream: option on but nothing to split (absent / non-numeric cached count) → no cache field, the same bytes as with the option off", async () => {
		for (const cached of [undefined, "40", null]) {
			const on = await leg(usageWith(cached), { carryCachedTokens: true });
			expect(on).toBe(await leg(usageWith(cached)));
			expect(on).not.toContain("cache_read_input_tokens");
		}
	});

	it("stream: the option is opt-in — undefined / {} / false all emit the hub's bytes for a stream that DOES carry a cached count", async () => {
		const usage = usageWith(40);
		const baseline = await leg(usage);
		expect(baseline).not.toContain("cache_read_input_tokens");
		expect(await leg(usage, {})).toBe(baseline);
		expect(await leg(usage, { carryCachedTokens: false })).toBe(baseline);
	});
});

// --- responses ↔ gemini diagonal (pure compositions, design D2) ---

describe("responsesToGeminiRequest — two-hop responses → chat → gemini", () => {
	const REQUEST = {
		model: "gemini-test",
		instructions: "Be brief.",
		input: [
			{ role: "user", content: "Weather in Paris?" },
			{
				type: "function_call",
				call_id: "call_9KvJqL",
				name: "get_weather",
				arguments: '{"city":"Paris"}',
			},
			{
				type: "function_call_output",
				call_id: "call_9KvJqL",
				output: '{"temp":15}',
			},
		],
		tools: [
			{
				type: "function",
				name: "get_weather",
				description: "Weather by city",
				parameters: {
					type: "object",
					properties: { city: { type: ["string", "null"] } },
					required: ["city"],
				},
			},
		],
		tool_choice: { type: "function", name: "get_weather" },
		reasoning: { effort: "high" },
		max_output_tokens: 256,
		temperature: 0.2,
		store: true,
	};

	it("is exactly the composition of the two single hops", () => {
		expect(responsesToGeminiRequest(REQUEST)).toEqual(
			openaiToGeminiRequest(responsesToOpenaiRequest(REQUEST)),
		);
	});

	it("end-to-end shape: instructions hoisted, tool loop replayed, nullable schema rewritten, effort → thinkingLevel", () => {
		const out = responsesToGeminiRequest(REQUEST);
		expect(Object.keys(out)).toEqual([
			"systemInstruction",
			"contents",
			"tools",
			"toolConfig",
			"generationConfig",
		]);
		expect(out.systemInstruction).toEqual({ parts: [{ text: "Be brief." }] });

		// one model content for the call, ONE user content with its result right after
		const contents = out.contents as Array<{ role: string; parts: Out[] }>;
		expect(contents.map((content) => content.role)).toEqual([
			"user",
			"model",
			"user",
		]);
		expect(contents[0].parts).toEqual([{ text: "Weather in Paris?" }]);
		// The responses leg has no thought-signature carrier (design D13), so
		// the tightened id rule (design D5, 2026-11-26) writes the OpenAI-style
		// `call_9KvJqL` to neither side, and the current-turn call gets the
		// dummy signature instead.
		expect(contents[1].parts).toEqual([
			{
				functionCall: { name: "get_weather", args: { city: "Paris" } },
				thoughtSignature: DUMMY,
			},
		]);
		expect(contents[2].parts).toEqual([
			{
				functionResponse: {
					name: "get_weather",
					response: { content: '{"temp":15}' },
				},
			},
		]);

		expect(out.tools).toEqual([
			{
				functionDeclarations: [
					{
						name: "get_weather",
						description: "Weather by city",
						parameters: {
							type: "OBJECT",
							properties: {
								city: { anyOf: [{ type: "STRING" }, { type: "NULL" }] },
							},
							required: ["city"],
						},
					},
				],
			},
		]);
		expect(out.toolConfig).toEqual({
			functionCallingConfig: {
				mode: "ANY",
				allowedFunctionNames: ["get_weather"],
			},
		});
		expect(out.generationConfig).toEqual({
			maxOutputTokens: 256,
			temperature: 0.2,
			thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
		});
		// model / stream never enter the body; the stateful field is dropped once
		expect(out).not.toHaveProperty("model");
		expect(out).not.toHaveProperty("stream");
		expect(
			findWarn(
				"[format-converter] dropped stateful responses fields (chat upstream is stateless)",
			),
		).toEqual({ fields: ["store"] });
	});

	it("without reasoning.effort the body carries no thinkingConfig at all", () => {
		const { reasoning: _reasoning, store: _store, ...rest } = REQUEST;
		const out = responsesToGeminiRequest(rest);
		expect(out.generationConfig).toEqual({ maxOutputTokens: 256, temperature: 0.2 });
		expect(JSON.stringify(out)).not.toContain("thinkingConfig");
	});

	it("a multimodal responses input item reaches gemini as text + fileData parts", () => {
		const out = responsesToGeminiRequest({
			model: "gemini-test",
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "What is this?" },
						{ type: "input_image", image_url: "https://x.example/a.png" },
					],
				},
			],
		});
		expect(out).toEqual({
			contents: [
				{
					role: "user",
					parts: [
						{ text: "What is this?" },
						{ fileData: { fileUri: "https://x.example/a.png" } },
					],
				},
			],
		});
	});

	it("a gateway-generated call_<n> id is replayed on neither side", () => {
		const out = responsesToGeminiRequest({
			model: "gemini-test",
			input: [
				{ role: "user", content: "Weather?" },
				{
					type: "function_call",
					call_id: "call_0",
					name: "get_weather",
					arguments: "{}",
				},
				{ type: "function_call_output", call_id: "call_0", output: "sunny" },
			],
		});
		const contents = out.contents as Array<{ role: string; parts: Out[] }>;
		expect(contents[1].parts).toEqual([
			// no id on either side; the dummy is the current-turn fallback
			{ functionCall: { name: "get_weather", args: {} }, thoughtSignature: DUMMY },
		]);
		expect(contents[2].parts).toEqual([
			{ functionResponse: { name: "get_weather", response: { content: "sunny" } } },
		]);
	});
});

describe("geminiToResponsesResponse — two-hop gemini → chat → responses", () => {
	const GEMINI = {
		candidates: [
			candidate(
				[
					{ text: "Thinking", thought: true, thoughtSignature: "SIG-THOUGHT" },
					{ text: "Answer" },
					{
						functionCall: { name: "get_weather", args: { city: "Paris" }, id: "fc-7" },
						thoughtSignature: "SIG-FC",
					},
				],
				{ finishReason: "STOP" },
			),
		],
		usageMetadata: FULL_USAGE,
		modelVersion: "gemini-test",
	};

	/** The value with the per-call random ids / timestamps blanked. */
	function withoutIds(value: unknown): unknown {
		return JSON.parse(
			JSON.stringify(value, (key, inner) =>
				key === "id" || key === "created_at" ? "?" : inner,
			),
		);
	}

	it("is exactly the composition of the two single hops", () => {
		expect(withoutIds(geminiToResponsesResponse(GEMINI))).toEqual(
			withoutIds(openaiToResponsesResponse(geminiToOpenaiResponse(GEMINI))),
		);
	});

	it("end-to-end shape: message + function_call output items, usage with cached and reasoning details", () => {
		expect(geminiToResponsesResponse(GEMINI)).toEqual({
			id: expect.stringMatching(/^resp_[0-9a-f-]{36}$/),
			object: "response",
			created_at: expect.any(Number),
			status: "completed",
			model: "gemini-test",
			output: [
				{
					type: "message",
					id: expect.stringMatching(/^msg_[0-9a-f-]{36}$/),
					role: "assistant",
					status: "completed",
					content: [
						{ type: "output_text", text: "Answer", annotations: [] },
					],
				},
				{
					type: "function_call",
					id: expect.stringMatching(/^fc_[0-9a-f-]{36}$/),
					call_id: "fc-7",
					name: "get_weather",
					arguments: '{"city":"Paris"}',
					status: "completed",
				},
			],
			incomplete_details: null,
			usage: {
				input_tokens: 105,
				output_tokens: 50,
				total_tokens: 199,
				input_tokens_details: { cached_tokens: 40 },
				output_tokens_details: { reasoning_tokens: 30 },
			},
		});
	});

	it("carries neither the thought text nor any thoughtSignature (chat hub losses, declared)", () => {
		const serialized = JSON.stringify(geminiToResponsesResponse(GEMINI));
		expect(serialized).not.toContain("SIG-");
		expect(serialized).not.toContain("signature");
		expect(serialized).not.toContain("Thinking");
	});

	it("MAX_TOKENS → status incomplete with incomplete_details", () => {
		const out = geminiToResponsesResponse({
			candidates: [candidate([{ text: "trunca" }], { finishReason: "MAX_TOKENS" })],
		});
		expect(out.status).toBe("incomplete");
		expect(out.incomplete_details).toEqual({ reason: "max_output_tokens" });
	});

	it("any other finishReason (SAFETY …) reads as a plain completed response — finish_message has no Responses carrier", () => {
		const out = geminiToResponsesResponse({
			candidates: [candidate([{ text: "" }], { finishReason: "SAFETY" })],
			promptFeedback: { safetyRatings: [] },
		});
		expect(out.status).toBe("completed");
		expect(out.incomplete_details).toBeNull();
		expect(JSON.stringify(out)).not.toContain("SAFETY");
	});

	it("a blocked prompt (content_filter) also reads as completed, with empty output", () => {
		const out = geminiToResponsesResponse({
			promptFeedback: { blockReason: "SAFETY" },
		});
		expect(out.status).toBe("completed");
		expect(out.output).toEqual([]);
		expect(out).not.toHaveProperty("usage");
	});

	it("a generated call_<n> id becomes the function_call call_id", () => {
		const out = geminiToResponsesResponse({
			candidates: [candidate([{ functionCall: { name: "f", args: {} } }])],
		});
		expect(out.output).toEqual([
			{
				type: "function_call",
				id: expect.stringMatching(/^fc_[0-9a-f-]{36}$/),
				call_id: "call_0",
				name: "f",
				arguments: "{}",
				status: "completed",
			},
		]);
	});
});
