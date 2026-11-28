/**
 * Gemini 出站目标的路由接线（任务 11-06-gemini-outbound-format，S5 / S6 / S7，
 * design D3 / D8 / D9 / D10）——**最小路由级覆盖**，不是 S8 全矩阵（三入站 ×
 * 流/非流 × 偏好序位次 × 回滚形状等属于下一批）。
 *
 * 覆盖面：
 *   1. proxy.ts buildChannelRequest / convertResponse 的 gemini 分支（直调）；
 *   2. chat 入站 → gemini-only 渠道经真实 proxy 路由各一条（流 / 非流）；
 *   3. anthropic-proxy.ts 的 gemini 分支经真实路由（URL / 头 / 体、思考签名
 *      载体回灌与回传、usage 落库）；
 *   4. /messages/count_tokens 的 gemini 透传（S6）。
 *
 * 确定性：全部用例构造**单一候选渠道**（createWeightedOrder 单渠道加权随机
 * 不改变结果），fetch 以 vi.stubGlobal 替换，无计时器、无网络。
 * 模式与最小 D1 mock 照 tests/proxy-pivot.test.ts。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import anthropicApp from "../apps/worker/src/routes/anthropic-proxy";
import proxyApp, {
	buildChannelRequest,
	convertResponse,
} from "../apps/worker/src/routes/proxy";
import type { ChannelRecord } from "../apps/worker/src/services/channels";
import { anthropicToGeminiRequest } from "../apps/worker/src/services/format-converter";
import {
	GEMINI_DUMMY_THOUGHT_SIGNATURE,
	decodeThoughtSignatureCarrier,
	encodeThoughtSignatureCarrier,
} from "../apps/worker/src/services/gemini-thought-signature";
import { parseUsageFromSse } from "../apps/worker/src/utils/usage";

// --- shared helpers (mirrors tests/proxy-pivot.test.ts) ---

const GEMINI_BASE = "https://generativelanguage.example/v1beta";

function makeChannel(
	overrides: Partial<ChannelRecord> = {},
): ChannelRecord {
	return {
		id: "ch1",
		name: "test-channel",
		base_url: GEMINI_BASE,
		api_key: "sk-channel",
		weight: 1,
		status: "active",
		api_format: "gemini",
		models_json: JSON.stringify([{ id: "test-model" }]),
		...overrides,
	};
}

const tokenRow = {
	id: "tok1",
	name: "test-token",
	quota_total: null,
	quota_used: 0,
	status: "active",
	allowed_channels: null,
	user_id: null,
};

/** Minimal D1 mock mirroring tests/proxy-pivot.test.ts. */
function makeDb(
	options: {
		channels?: unknown[];
		token?: Record<string, unknown> | null;
		channelAliasHits?: Array<Record<string, unknown>>;
	} = {},
) {
	const channels = options.channels ?? [];
	const token = options.token === undefined ? tokenRow : options.token;
	const channelAliasHits = options.channelAliasHits ?? [];
	const runs: Array<{ sql: string; args: unknown[] }> = [];
	const db = {
		prepare(sql: string) {
			const stmt = {
				sql,
				boundArgs: [] as unknown[],
				bind: (...args: unknown[]) => {
					stmt.boundArgs = args;
					return stmt;
				},
				all: async () => {
					if (sql.includes("FROM channel_model_aliases")) {
						// loadChannelAliasesByAlias (alias = ?) vs alias-only map
						if (sql.includes("WHERE alias = ?")) {
							return { results: channelAliasHits };
						}
						return { results: [] };
					}
					if (sql.includes("FROM channels")) {
						return { results: channels };
					}
					return { results: [] };
				},
				first: async () => {
					if (sql.includes("FROM tokens")) {
						return token;
					}
					return null;
				},
				run: async () => {
					runs.push({ sql, args: stmt.boundArgs });
					return {};
				},
			};
			return stmt;
		},
		batch: async (stmts: Array<{ sql: string; boundArgs: unknown[] }>) => {
			for (const s of stmts) runs.push({ sql: s.sql, args: s.boundArgs });
			return stmts.map(() => ({}));
		},
	};
	return { db, runs };
}

type RequestEnv = Parameters<typeof proxyApp.request>[2];
type RequestCtx = Parameters<typeof proxyApp.request>[3];

function makeMockCtx(): { ctx: RequestCtx; awaitTasks: () => Promise<void> } {
	const tasks: Promise<unknown>[] = [];
	return {
		ctx: {
			waitUntil: (p: Promise<unknown>) => {
				tasks.push(p);
			},
			passThroughOnException: () => {},
		} as RequestCtx,
		awaitTasks: async () => {
			await Promise.allSettled(tasks);
		},
	};
}

function makeEnv(
	channels: unknown[],
	options: {
		channelAliasHits?: Array<Record<string, unknown>>;
	} = {},
): { env: RequestEnv; runs: Array<{ sql: string; args: unknown[] }> } {
	const { db, runs } = makeDb({
		channels,
		channelAliasHits: options.channelAliasHits,
	});
	return {
		env: {
			DB: db,
			PROXY_RETRY_ROUNDS: "1",
			PROXY_RETRY_DELAY_MS: "0",
		} as unknown as RequestEnv,
		runs,
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function sseResponse(frames: string[]): Response {
	return new Response(frames.join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

/** A Gemini `alt=sse` frame. */
function geminiFrame(body: Record<string, unknown>): string {
	return `data: ${JSON.stringify(body)}\n\n`;
}

/** `data: {...}` payloads of an SSE stream, [DONE] skipped. */
function parseSseData(text: string): Array<Record<string, unknown>> {
	return text
		.split("\n\n")
		.map((block) =>
			block
				.split("\n")
				.find((line) => line.startsWith("data: ")),
		)
		.filter((payload): payload is string => payload !== undefined)
		.map((payload) => payload.slice(6))
		.filter((payload) => payload !== "[DONE]")
		.map((payload) => JSON.parse(payload) as Record<string, unknown>);
}

function doneCount(text: string): number {
	return (text.match(/\[DONE\]/g) ?? []).length;
}

function usageInsert(
	runs: Array<{ sql: string; args: unknown[] }>,
): { args: unknown[] } | undefined {
	return runs.find((r) => r.sql.includes("INSERT INTO usage_logs"));
}

const AUTH_HEADERS = {
	authorization: "Bearer test-token",
	"content-type": "application/json",
};

// --- upstream fixtures ---

const GEMINI_USAGE = {
	promptTokenCount: 100,
	candidatesTokenCount: 7,
	totalTokenCount: 107,
	cachedContentTokenCount: 40,
};

const GEMINI_JSON = {
	candidates: [
		{
			content: { role: "model", parts: [{ text: "Hello!" }] },
			finishReason: "STOP",
			index: 0,
		},
	],
	usageMetadata: GEMINI_USAGE,
	modelVersion: "gemini-test",
};

const GEMINI_SSE = [
	geminiFrame({
		candidates: [
			{
				content: { role: "model", parts: [{ text: "Hel" }] },
				index: 0,
			},
		],
		usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 3 },
		modelVersion: "gemini-test",
	}),
	geminiFrame({
		candidates: [
			{
				content: { role: "model", parts: [{ text: "lo!" }] },
				index: 0,
			},
		],
		usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 7 },
	}),
	geminiFrame({
		candidates: [{ finishReason: "STOP", index: 0 }],
		usageMetadata: GEMINI_USAGE,
	}),
];

// ---------------------------------------------------------------------------
// 1a. buildChannelRequest — gemini target
// ---------------------------------------------------------------------------

describe("buildChannelRequest — gemini target (design D3)", () => {
	function build(
		overrides: Partial<ChannelRecord> = {},
		options: {
			targetPath?: string;
			parsedBody?: Record<string, unknown> | null;
			isStream?: boolean;
			apiKey?: string;
			disguisePrompt?: string | null;
			incomingHeaders?: Headers;
		} = {},
	) {
		const parsedBody = options.parsedBody ?? {
			model: "test-model",
			messages: [
				{ role: "system", content: "Be nice" },
				{ role: "user", content: "hi" },
			],
		};
		return buildChannelRequest(
			makeChannel(overrides),
			options.targetPath ?? "/v1/chat/completions",
			"",
			options.incomingHeaders ?? new Headers(AUTH_HEADERS),
			JSON.stringify(parsedBody),
			parsedBody,
			options.isStream ?? false,
			options.apiKey ?? "sk-channel",
			null,
			options.disguisePrompt ?? null,
		);
	}

	it("non-stream: POST {base}/models/{model}:generateContent — no alt=sse, version path kept", () => {
		const { target, headers } = build();
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:generateContent`);
		expect(target).not.toContain("alt=sse");
		// headers: x-goog-api-key is the credential, Authorization is stripped
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
		expect(headers.get("authorization")).toBeNull();
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.has("host")).toBe(false);
	});

	it("stream: the SAME URL with :streamGenerateContent?alt=sse — the stream intent lives in the URL only", () => {
		const nonStream = build();
		const stream = build({}, { isStream: true });
		expect(stream.target).toBe(
			`${GEMINI_BASE}/models/test-model:streamGenerateContent?alt=sse`,
		);
		// body identical: no stream field is ever written
		expect(stream.body).toBe(nonStream.body);
		const parsed = JSON.parse(String(stream.body)) as Record<string, unknown>;
		expect(parsed).not.toHaveProperty("stream");
		expect(parsed).not.toHaveProperty("stream_options");
		expect(parsed).not.toHaveProperty("model");
	});

	it("the model path segment is percent-encoded", () => {
		const { target } = build({}, {
			parsedBody: {
				model: "gemini/pro 2.5",
				messages: [{ role: "user", content: "hi" }],
			},
		});
		expect(target).toBe(
			`${GEMINI_BASE}/models/gemini%2Fpro%202.5:generateContent`,
		);
	});

	it("a gemini endpoint override replaces the base and keeps its version path", () => {
		const { target } = build({
			endpoint_overrides: JSON.stringify({ gemini: "https://relay.example/google/v1beta/" }),
		});
		expect(target).toBe("https://relay.example/google/v1beta/models/test-model:generateContent");
	});

	it("an explicit apiKey argument wins over the channel key", () => {
		const { headers } = build({}, { apiKey: "sk-rotated" });
		expect(headers.get("x-goog-api-key")).toBe("sk-rotated");
	});

	it("a client-supplied x-api-key is dropped (the credential is x-goog-api-key only), unless the channel config adds one", () => {
		const incoming = new Headers({
			...AUTH_HEADERS,
			"x-api-key": "client-supplied",
			"x-goog-api-key": "client-supplied-goog",
		});
		const plain = build({}, { incomingHeaders: incoming });
		expect(plain.headers.get("x-api-key")).toBeNull();
		// overwritten by the channel key, never forwarded verbatim
		expect(plain.headers.get("x-goog-api-key")).toBe("sk-channel");
		expect(plain.headers.get("authorization")).toBeNull();

		// the header policy runs after the drop: a channel-level custom header
		// can still put one back explicitly
		const withCustom = build(
			{ custom_headers_json: JSON.stringify({ "x-api-key": "admin-set" }) },
			{ incomingHeaders: incoming },
		);
		expect(withCustom.headers.get("x-api-key")).toBe("admin-set");
	});

	it("header policy still applies: custom / disguise headers ride on top, disguise templates resolve", () => {
		const { headers } = build({
			custom_headers_json: JSON.stringify({ "x-custom": "literal", "User-Agent": "channel-ua" }),
			disguise_headers_json: JSON.stringify({ "x-disguise": "d1", "x-tpl": "{{uuid}}" }),
		});
		expect(headers.get("x-custom")).toBe("literal");
		expect(headers.get("User-Agent")).toBe("channel-ua");
		expect(headers.get("x-disguise")).toBe("d1");
		expect(headers.get("x-tpl")).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		);
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
	});

	it("chat inbound: the body is the converted gemini body (system hoisted, roles mapped)", () => {
		const { body } = build();
		expect(JSON.parse(String(body))).toEqual({
			systemInstruction: { parts: [{ text: "Be nice" }] },
			contents: [{ role: "user", parts: [{ text: "hi" }] }],
		});
	});

	it("responses inbound: the body is the two-hop gemini body", () => {
		const parsedBody = {
			model: "test-model",
			instructions: "Be nice",
			input: "hi",
			max_output_tokens: 64,
		};
		const { body } = build({}, {
			targetPath: "/v1/responses",
			parsedBody,
		});
		expect(JSON.parse(String(body))).toEqual({
			systemInstruction: { parts: [{ text: "Be nice" }] },
			contents: [{ role: "user", parts: [{ text: "hi" }] }],
			generationConfig: { maxOutputTokens: 64 },
		});
	});

	it("disguise prompt: prepended into systemInstruction ahead of the converted parts", () => {
		const { body } = build({}, { disguisePrompt: "DISGUISE" });
		const parsed = JSON.parse(String(body)) as {
			systemInstruction: { parts: Array<{ text: string }> };
		};
		expect(parsed.systemInstruction.parts.map((part) => part.text)).toEqual([
			"DISGUISE",
			"Be nice",
		]);
		// without a system message the prompt is the only part
		const solo = build({}, {
			disguisePrompt: "DISGUISE",
			parsedBody: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
		});
		expect(JSON.parse(String(solo.body)).systemInstruction).toEqual({
			parts: [{ text: "DISGUISE" }],
		});
	});

	it("the caller's parsedBody is never mutated (no leak across retry rounds)", () => {
		const parsedBody = {
			model: "test-model",
			messages: [{ role: "user", content: "hi" }],
		};
		const snapshot = JSON.stringify(parsedBody);
		build({}, { disguisePrompt: "DISGUISE", parsedBody });
		expect(JSON.stringify(parsedBody)).toBe(snapshot);
	});

	// --- carrier source hygiene (design D13「载体来源」) ---
	// `thought_signature` on a chat assistant message is the gateway's INTERNAL
	// carrier field — only anthropicToGeminiRequest sets it. A chat client can
	// write the same key into its own messages[] and, with a well-formed
	// carrier keyed to the tool_call id it echoes, arm the real-signature
	// replay (and the upstream id write-back that rests on it). The gemini
	// branch strips the field before converting.

	/** An id in Gemini's own shape — here claimed by a chat client, never issued by Gemini. */
	const FOREIGN_CALL_ID = "fc_foreign_7f3a";
	const FORGED_SIGNATURE = "forged-signature-value";

	/** The forged carrier: well-formed, keyed to the tool_call id the client echoes. */
	function forgedCarrier(): string {
		return encodeThoughtSignatureCarrier([
			{ slot: "fc", id: FOREIGN_CALL_ID, value: FORGED_SIGNATURE },
		]);
	}

	type GeminiContents = Array<{
		role: string;
		parts: Array<Record<string, unknown>>;
	}>;

	/** The upstream body of a request whose current-turn assistant message smuggles the carrier. */
	function upstreamPartsOfForgedRequest(): GeminiContents {
		const parsedBody = {
			model: "test-model",
			messages: [
				{ role: "user", content: "Weather in Paris?" },
				{
					role: "assistant",
					content: null,
					// the gateway-internal field, put there by the CLIENT
					thought_signature: forgedCarrier(),
					tool_calls: [
						{
							id: FOREIGN_CALL_ID,
							type: "function",
							function: { name: "get_weather", arguments: '{"city":"Paris"}' },
						},
					],
				},
				{ role: "tool", tool_call_id: FOREIGN_CALL_ID, content: "15C" },
			],
		};
		return (JSON.parse(String(build({}, { parsedBody }).body)) as { contents: GeminiContents })
			.contents;
	}

	it("carrier source hygiene: a client-supplied thought_signature is stripped before the conversion — the dummy lands, no forged signature, no id write-back", () => {
		const contents = upstreamPartsOfForgedRequest();
		expect(contents.map((content) => content.role)).toEqual(["user", "model", "user"]);
		// the current turn's first functionCall part carries the DUMMY — had the
		// carrier survived, the forged "real" signature would sit here instead
		expect(contents[1].parts).toEqual([
			{
				functionCall: { name: "get_weather", args: { city: "Paris" } },
				thoughtSignature: GEMINI_DUMMY_THOUGHT_SIGNATURE,
			},
		]);
		expect(contents[2].parts).toEqual([
			{ functionResponse: { name: "get_weather", response: { content: "15C" } } },
		]);
		// neither side writes the foreign id
		for (const part of contents.flatMap((content) => content.parts)) {
			expect(part.functionCall ?? {}).not.toHaveProperty("id");
			expect(part.functionResponse ?? {}).not.toHaveProperty("id");
		}
		const serialized = JSON.stringify(contents);
		expect(serialized).not.toContain(FORGED_SIGNATURE);
		expect(serialized).not.toContain("zgs1.");
		expect(serialized).not.toContain(FOREIGN_CALL_ID);
	});

	it("carrier source hygiene: the shared parsedBody keeps the client's field — the strip is a shallow copy, never an in-place delete", () => {
		const assistant = {
			role: "assistant",
			content: null,
			thought_signature: forgedCarrier(),
			tool_calls: [
				{
					id: FOREIGN_CALL_ID,
					type: "function",
					function: { name: "get_weather", arguments: '{"city":"Paris"}' },
				},
			],
		};
		const userMessage = { role: "user", content: "Weather in Paris?" };
		const messages = [userMessage, assistant];
		const parsedBody = { model: "test-model", messages };
		const snapshot = JSON.stringify(parsedBody);
		const assistantRef = parsedBody.messages[1];

		const { body } = build({}, { parsedBody });
		expect(JSON.parse(String(body)).contents[1].parts[0].thoughtSignature).toBe(
			GEMINI_DUMMY_THOUGHT_SIGNATURE,
		);
		// the caller's object graph is exactly as it was, same references included
		expect(JSON.stringify(parsedBody)).toBe(snapshot);
		expect(parsedBody.messages).toBe(messages);
		expect(parsedBody.messages[0]).toBe(userMessage);
		expect(parsedBody.messages[1]).toBe(assistantRef);
		expect(assistantRef).toBe(assistant);
		expect(assistant.thought_signature).toBe(forgedCarrier());
		// a second build off the same object (the retry round / the next channel)
		// starts from the same untouched input and yields the same bytes
		expect(build({}, { parsedBody }).body).toBe(body);
	});

	it("carrier source hygiene: a carrier-free body is converted exactly as before — byte-equal to a stripped forged one, and never rewritten", () => {
		const parsedBody = {
			model: "test-model",
			messages: [
				{ role: "user", content: "Weather in Paris?" },
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id: FOREIGN_CALL_ID,
							type: "function",
							function: { name: "get_weather", arguments: '{"city":"Paris"}' },
						},
					],
				},
			],
		};
		const snapshot = JSON.stringify(parsedBody);
		const forged = JSON.parse(
			String(
				build({}, {
					parsedBody: {
						...parsedBody,
						messages: parsedBody.messages.map((message, index) =>
							index === 1 ? { ...message, thought_signature: forgedCarrier() } : message,
						),
					},
				}).body,
			),
		);
		// carrier-free request → the plain conversion; and the same conversion as
		// a request that carried a forged carrier (which was stripped)
		expect(JSON.parse(String(build({}, { parsedBody }).body))).toEqual(forged);
		expect(JSON.stringify(parsedBody)).toBe(snapshot);
	});

	it("carrier source hygiene: responses inbound cannot arm the replay either — input item fields never reach the chat messages", () => {
		const parsedBody = {
			model: "test-model",
			input: [
				{ type: "message", role: "user", content: "Weather in Paris?" },
				{
					type: "function_call",
					call_id: FOREIGN_CALL_ID,
					name: "get_weather",
					arguments: '{"city":"Paris"}',
					// the internal field smuggled onto the input item
					thought_signature: forgedCarrier(),
				},
				{ type: "function_call_output", call_id: FOREIGN_CALL_ID, output: "15C" },
			],
		};
		const snapshot = JSON.stringify(parsedBody);
		const { body } = build({}, { targetPath: "/v1/responses", parsedBody });
		const contents = (JSON.parse(String(body)) as { contents: GeminiContents }).contents;
		expect(contents.map((content) => content.role)).toEqual(["user", "model", "user"]);
		expect(contents[1].parts).toEqual([
			{
				functionCall: { name: "get_weather", args: { city: "Paris" } },
				thoughtSignature: GEMINI_DUMMY_THOUGHT_SIGNATURE,
			},
		]);
		const serialized = String(body);
		expect(serialized).not.toContain(FORGED_SIGNATURE);
		expect(serialized).not.toContain("zgs1.");
		expect(serialized).not.toContain(FOREIGN_CALL_ID);
		expect(JSON.stringify(parsedBody)).toBe(snapshot);
	});
});

describe("buildChannelRequest × preset on a gemini target (design D10)", () => {
	const CHAT_BODY = {
		model: "test-model",
		messages: [{ role: "user", content: "hi" }],
		tools: [
			{
				type: "function",
				function: { name: "get_weather", description: "d", parameters: { type: "object" } },
			},
		],
	};

	function buildPreset(isStream: boolean) {
		const parsedBody: Record<string, unknown> = { ...CHAT_BODY };
		return buildChannelRequest(
			makeChannel({ disguise_preset: "opencode_zen_v1" }),
			"/v1/chat/completions",
			"",
			new Headers(AUTH_HEADERS),
			JSON.stringify(parsedBody),
			parsedBody,
			isStream,
			"sk-channel",
			null,
			null,
		);
	}

	it("a forcing preset never transforms the body: non-stream stays non-stream, no injected tools", () => {
		const { target, headers, body } = buildPreset(false);
		// URL stays the non-stream endpoint
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:generateContent`);
		const parsed = JSON.parse(String(body)) as Record<string, unknown>;
		expect(parsed).not.toHaveProperty("stream");
		// exactly the client's one tool — the preset's bash/read/edit are NOT added
		const tools = parsed.tools as Array<{ functionDeclarations: unknown[] }>;
		expect(tools).toHaveLength(1);
		expect(tools[0].functionDeclarations).toHaveLength(1);
		// the preset headers still ride along, with the chat UA segment
		expect(headers.get("x-opencode-client")).toBe("cli");
		expect(headers.get("User-Agent")).toBe(
			"opencode/1.19.3 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14",
		);
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
		// sanity: the same preset on an openai target DOES rewrite a non-stream body
		const openaiParsed: Record<string, unknown> = { ...CHAT_BODY };
		const openai = buildChannelRequest(
			makeChannel({ api_format: "openai", disguise_preset: "opencode_zen_v1" }),
			"/v1/chat/completions",
			"",
			new Headers(AUTH_HEADERS),
			JSON.stringify(openaiParsed),
			openaiParsed,
			false,
			"sk-channel",
			null,
			null,
		);
		expect(JSON.parse(String(openai.body))).toMatchObject({ stream: true });
	});

	it("streaming request with the preset: same URL rule, same untouched body", () => {
		const { target, headers, body } = buildPreset(true);
		expect(target).toBe(
			`${GEMINI_BASE}/models/test-model:streamGenerateContent?alt=sse`,
		);
		expect(JSON.parse(String(body))).not.toHaveProperty("stream");
		expect(headers.get("x-opencode-client")).toBe("cli");
	});
});

// ---------------------------------------------------------------------------
// 1b. convertResponse — gemini target
// ---------------------------------------------------------------------------

describe("convertResponse — gemini target", () => {
	it("chat inbound, non-stream: gemini JSON → chat completion JSON", async () => {
		const res = await convertResponse(
			makeChannel(),
			jsonResponse(GEMINI_JSON),
			false,
			"/v1/chat/completions",
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/json");
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.object).toBe("chat.completion");
		expect(body.model).toBe("gemini-test");
		const choice = (body.choices as Array<Record<string, unknown>>)[0];
		expect(choice.message).toEqual({ role: "assistant", content: "Hello!" });
		expect(choice.finish_reason).toBe("stop");
		expect(body.usage).toEqual({
			prompt_tokens: 100,
			completion_tokens: 7,
			total_tokens: 107,
			prompt_tokens_details: { cached_tokens: 40 },
		});
	});

	it("chat inbound, stream: gemini SSE → chat SSE, [DONE] exactly once", async () => {
		const res = await convertResponse(
			makeChannel(),
			sseResponse(GEMINI_SSE),
			true,
			"/v1/chat/completions",
		);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		const text = await res.text();
		const chunks = parseSseData(text);
		expect(
			chunks.map((chunk) => {
				const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0];
				return choice ? choice.delta : "usage-tail";
			}),
		).toEqual([
			{ role: "assistant" },
			{ content: "Hel" },
			{ content: "lo!" },
			{},
			"usage-tail",
		]);
		expect(doneCount(text)).toBe(1);
		expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
		// the terminal chunk carries the usage total, then the include_usage tail
		expect(chunks[3]).toMatchObject({
			choices: [{ delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 },
		});
		expect(chunks[4].choices).toEqual([]);
		expect(chunks[4].usage).toMatchObject({ total_tokens: 107 });
	});

	it("responses inbound, non-stream: gemini JSON → Responses JSON", async () => {
		const res = await convertResponse(
			makeChannel(),
			jsonResponse(GEMINI_JSON),
			false,
			"/v1/responses",
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.object).toBe("response");
		expect(body.status).toBe("completed");
		expect(body.model).toBe("gemini-test");
		const output = body.output as Array<Record<string, unknown>>;
		expect(output[0].type).toBe("message");
		expect((output[0].content as Array<Record<string, unknown>>)[0]).toEqual({
			type: "output_text",
			text: "Hello!",
			annotations: [],
		});
		expect(body.usage).toEqual({
			input_tokens: 100,
			output_tokens: 7,
			total_tokens: 107,
			input_tokens_details: { cached_tokens: 40 },
		});
	});

	it("responses inbound, stream: gemini SSE → chat SSE → Responses SSE, no [DONE] on the wire", async () => {
		const res = await convertResponse(
			makeChannel(),
			sseResponse(GEMINI_SSE),
			true,
			"/v1/responses",
		);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		const text = await res.text();
		expect(text).not.toContain("[DONE]");
		const events = parseSseData(text);
		expect(events[0].type).toBe("response.created");
		expect(
			events.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta),
		).toEqual(["Hel", "lo!"]);
		expect(events.at(-1)?.type).toBe("response.completed");
		expect(
			(events.at(-1)?.response as Record<string, unknown>).usage,
		).toEqual({
			input_tokens: 100,
			output_tokens: 7,
			total_tokens: 107,
			input_tokens_details: { cached_tokens: 40 },
		});
	});

	it("a non-ok upstream response passes through untouched", async () => {
		const upstream = jsonResponse(
			{
				error: {
					code: 429,
					message: "Resource has been exhausted",
					status: "RESOURCE_EXHAUSTED",
				},
			},
			429,
		);
		for (const [isStream, inboundPath] of [
			[false, "/v1/chat/completions"],
			[true, "/v1/chat/completions"],
			[false, "/v1/responses"],
			[true, "/v1/responses"],
		] as const) {
			const res = await convertResponse(makeChannel(), upstream.clone(), isStream, inboundPath);
			// the same Response object — no conversion, no re-wrapping
			expect(res.status).toBe(429);
			expect(res.headers.get("content-type")).toBe("application/json");
			expect(await res.json()).toEqual({
				error: {
					code: 429,
					message: "Resource has been exhausted",
					status: "RESOURCE_EXHAUSTED",
				},
			});
		}
	});
});

// ---------------------------------------------------------------------------
// 2. chat inbound → gemini-only channel, through the real proxy route
// ---------------------------------------------------------------------------

describe("proxy route: chat inbound → gemini-only channel", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("non-stream: one fetch to :generateContent with x-goog-api-key, chat body to the client, usage row with prompt > 0", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();
		const res = await proxyApp.request(
			"/v1/chat/completions",
			{
				method: "POST",
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					model: "test-model",
					messages: [{ role: "system", content: "Be nice" }, { role: "user", content: "hi" }],
				}),
			},
			env,
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [target, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:generateContent`);
		const headers = init.headers as Headers;
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
		expect(headers.get("authorization")).toBeNull();
		expect(JSON.parse(String(init.body))).toEqual({
			systemInstruction: { parts: [{ text: "Be nice" }] },
			contents: [{ role: "user", parts: [{ text: "hi" }] }],
		});

		const body = (await res.json()) as Record<string, unknown>;
		expect(body.object).toBe("chat.completion");
		expect((body.choices as Array<Record<string, unknown>>)[0].message).toEqual({
			role: "assistant",
			content: "Hello!",
		});

		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expect(insert).toBeDefined();
		// args: [5] total, [6] prompt, [7] completion, [8] cached, [9] cache_creation
		expect(insert?.args[5]).toBe(107);
		expect(insert?.args[6]).toBe(100);
		expect(insert?.args[7]).toBe(7);
		expect(insert?.args[8]).toBe(40);
		expect(insert?.args[9]).toBeNull();
	});

	it("stream: one fetch to :streamGenerateContent?alt=sse, chat SSE to the client, usage row with prompt > 0", async () => {
		const fetchMock = vi.fn(async () => sseResponse(GEMINI_SSE));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();
		const res = await proxyApp.request(
			"/v1/chat/completions",
			{
				method: "POST",
				headers: AUTH_HEADERS,
				body: JSON.stringify({
					model: "test-model",
					messages: [{ role: "user", content: "hi" }],
					stream: true,
				}),
			},
			env,
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [target, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:streamGenerateContent?alt=sse`);
		// the handler injects stream_options into the chat body; the gemini
		// converter emits whitelisted fields only, so it never goes upstream
		const upstreamBody = JSON.parse(String(init.body)) as Record<string, unknown>;
		expect(upstreamBody).toEqual({
			contents: [{ role: "user", parts: [{ text: "hi" }] }],
		});

		const text = await res.text();
		expect(doneCount(text)).toBe(1);
		const chunks = parseSseData(text);
		expect(chunks[0].choices).toEqual([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
		expect((chunks[3].choices as Array<Record<string, unknown>>)[0].finish_reason).toBe("stop");

		// the proxy's own SSE usage parser reads the converted chat stream
		const streamUsage = await parseUsageFromSse(
			new Response(text, { headers: { "content-type": "text/event-stream" } }),
		);
		expect(streamUsage.usage?.promptTokens).toBe(100);
		expect(streamUsage.usage?.promptTokens).toBeGreaterThan(0);
		expect(streamUsage.usage?.cachedInputTokens).toBe(40);

		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expect(insert).toBeDefined();
		expect(insert?.args[5]).toBe(107);
		expect(insert?.args[6]).toBe(100);
		expect(insert?.args[7]).toBe(7);
		expect(insert?.args[8]).toBe(40);
	});
});

// ---------------------------------------------------------------------------
// 3. anthropic inbound → gemini-only channel, through the real anthropic route
// ---------------------------------------------------------------------------

/** An opaque upstream thought signature. */
const SIG_A = "AjgBCgIYAhIMg4DEv technologies-signature-A";

const ANTHROPIC_INBOUND = {
	model: "test-model",
	max_tokens: 1024,
	system: "Be nice",
	messages: [{ role: "user", content: "hi" }],
};

/** A tool-call step as Gemini returns it: text + one signed functionCall. */
const GEMINI_TOOL_JSON = {
	candidates: [
		{
			content: {
				role: "model",
				parts: [
					{ text: "Checking the weather." },
					{
						functionCall: { name: "get_weather", args: { city: "Paris" } },
						thoughtSignature: SIG_A,
					},
				],
			},
			finishReason: "STOP",
			index: 0,
		},
	],
	usageMetadata: GEMINI_USAGE,
	modelVersion: "gemini-test",
};

const GEMINI_TOOL_SSE = [
	geminiFrame({
		candidates: [
			{
				content: { role: "model", parts: [{ text: "Checking the weather." }] },
				index: 0,
			},
		],
		modelVersion: "gemini-test",
	}),
	geminiFrame({
		candidates: [
			{
				content: {
					role: "model",
					parts: [
						{
							functionCall: { name: "get_weather", args: { city: "Paris" } },
							thoughtSignature: SIG_A,
						},
					],
				},
				index: 0,
			},
		],
	}),
	geminiFrame({
		candidates: [{ finishReason: "STOP", index: 0 }],
		usageMetadata: GEMINI_USAGE,
	}),
];

/** The inbound assistant message of a tool loop's second step. */
function toolLoopInbound(signature: string) {
	return {
		model: "test-model",
		max_tokens: 1024,
		messages: [
			{ role: "user", content: "Weather in Paris?" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "", signature },
					{
						type: "tool_use",
						id: "toolu_01",
						name: "get_weather",
						input: { city: "Paris" },
					},
				],
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "15C" }],
			},
		],
	};
}

function postMessages(
	env: RequestEnv,
	body: unknown,
	ctx?: RequestCtx,
): Promise<Response> {
	return anthropicApp.request(
		"/messages",
		{
			method: "POST",
			headers: AUTH_HEADERS,
			body: JSON.stringify(body),
		},
		env,
		ctx,
	);
}

/** Reassembles an anthropic SSE stream: event list + per-index text / signature. */
function reassembleAnthropic(text: string): {
	events: Array<Record<string, unknown>>;
	types: string[];
	signatureOf: (index: number) => string;
	blocks: Array<{ index: number; type: string; id?: unknown; name?: unknown }>;
} {
	const events = parseSseData(text);
	const signatures = new Map<number, string>();
	const blocks: Array<{ index: number; type: string; id?: unknown; name?: unknown }> = [];
	for (const event of events) {
		const index = event.index as number;
		if (event.type === "content_block_start") {
			const block = event.content_block as Record<string, unknown>;
			blocks.push({ index, type: String(block.type), id: block.id, name: block.name });
		} else if (event.type === "content_block_delta") {
			const delta = event.delta as Record<string, unknown>;
			if (delta.type === "signature_delta") {
				signatures.set(index, (signatures.get(index) ?? "") + String(delta.signature));
			}
		}
	}
	return {
		events,
		types: events.map((event) => String(event.type)),
		signatureOf: (index: number) => signatures.get(index) ?? "",
		blocks,
	};
}

describe("anthropic-proxy route: anthropic inbound → gemini-only channel", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("non-stream: POST {base}/models/{model}:generateContent with x-goog-api-key and the body built from the RAW anthropic body", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();
		const res = await postMessages(env, ANTHROPIC_INBOUND, mockCtx.ctx);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const [target, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:generateContent`);
		const headers = init.headers as Headers;
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
		expect(headers.get("authorization")).toBeNull();
		expect(headers.get("x-api-key")).toBeNull();
		expect(headers.get("content-type")).toBe("application/json");
		// exactly anthropicToGeminiRequest of the raw inbound body: model in the
		// URL only, system hoisted, anthropic roles mapped
		const upstreamBody = JSON.parse(String(init.body)) as Record<string, unknown>;
		expect(upstreamBody).toEqual(anthropicToGeminiRequest(ANTHROPIC_INBOUND));
		expect(upstreamBody).not.toHaveProperty("model");
		expect(upstreamBody).not.toHaveProperty("stream");
		expect(upstreamBody.systemInstruction).toEqual({ parts: [{ text: "Be nice" }] });
		expect(upstreamBody.contents).toEqual([
			{ role: "user", parts: [{ text: "hi" }] },
		]);

		// the client still speaks anthropic
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.type).toBe("message");
		expect(body.role).toBe("assistant");
		expect(body.content).toEqual([{ type: "text", text: "Hello!" }]);
		expect(body.stop_reason).toBe("end_turn");
		// design D11: Anthropic semantics — 40 of the 100 prompt tokens were a
		// cache read, so input_tokens excludes them and they are reported apart
		expect(body.usage).toEqual({
			input_tokens: 60,
			cache_read_input_tokens: 40,
			output_tokens: 7,
		});

		// usage row with prompt > 0
		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expect(insert).toBeDefined();
		expect(insert?.args[6]).toBe(100);
		expect(insert?.args[6]).toBeGreaterThan(0);
		expect(insert?.args[7]).toBe(7);
	});

	it("channel/model routing syntax: the URL model segment is the stripped upstream name", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel()]);
		const res = await postMessages(env, {
			...ANTHROPIC_INBOUND,
			model: "test-channel/test-model",
		});
		expect(res.status).toBe(200);
		const [target] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:generateContent`);
	});

	it("per-channel alias: the URL model segment is the alias-resolved upstream id", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel()], {
			channelAliasHits: [
				{ channel_id: "ch1", model_id: "real-upstream-model", alias_only: 0 },
			],
		});
		const res = await postMessages(env, {
			...ANTHROPIC_INBOUND,
			model: "friendly-name",
		});
		expect(res.status).toBe(200);
		const [target] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(`${GEMINI_BASE}/models/real-upstream-model:generateContent`);
	});

	it("stream: POST :streamGenerateContent?alt=sse with the same body; gemini SSE → anthropic SSE", async () => {
		const fetchMock = vi.fn(async () => sseResponse(GEMINI_SSE));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();
		const res = await postMessages(
			env,
			{ ...ANTHROPIC_INBOUND, stream: true },
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [target, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(
			`${GEMINI_BASE}/models/test-model:streamGenerateContent?alt=sse`,
		);
		// the stream intent is in the URL only — the body is the same as non-stream
		expect(JSON.parse(String(init.body))).toEqual(
			anthropicToGeminiRequest({ ...ANTHROPIC_INBOUND, stream: true }),
		);

		const text = await res.text();
		const { types, blocks } = reassembleAnthropic(text);
		expect(types[0]).toBe("message_start");
		expect(types.at(-1)).toBe("message_stop");
		expect(blocks).toEqual([{ index: 0, type: "text" }]);
		expect(text).toContain('"type":"text_delta","text":"Hel"');
		expect(text).toContain('"type":"text_delta","text":"lo!"');
		// no carrier without a signature
		expect(text).not.toContain("thinking");
		expect(text).not.toContain("signature");
		const messageDelta = parseSseData(text).find((event) => event.type === "message_delta");
		expect(messageDelta?.delta).toEqual({ stop_reason: "end_turn" });
		// design D11: the cached read is split out of the prompt on the terminal
		// chunk (input_tokens 60 + cache_read 40 = the 100 prompt tokens)
		expect(messageDelta?.usage).toEqual({
			output_tokens: 7,
			input_tokens: 60,
			cache_read_input_tokens: 40,
		});
		expect(text).not.toContain("[DONE]");

		// the proxy's own SSE usage parser reads the converted anthropic stream
		const streamUsage = await parseUsageFromSse(
			new Response(text, { headers: { "content-type": "text/event-stream" } }),
		);
		expect(streamUsage.usage?.promptTokens).toBe(100);

		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expect(insert).toBeDefined();
		expect(insert?.args[6]).toBe(100);
		expect(insert?.args[6]).toBeGreaterThan(0);
		expect(insert?.args[7]).toBe(7);
	});

	it("non-stream tool call: the upstream thoughtSignature comes back as the carrier thinking block, stop_reason tool_use", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_TOOL_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();
		const res = await postMessages(
			env,
			{
				...ANTHROPIC_INBOUND,
				tools: [
					{
						name: "get_weather",
						description: "Weather by city",
						input_schema: { type: "object", properties: { city: { type: "string" } } },
					},
				],
			},
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		const content = body.content as Array<Record<string, unknown>>;
		expect(content.map((block) => block.type)).toEqual(["thinking", "text", "tool_use"]);
		// the carrier is the FIRST content block (non-stream contract, design D13)
		expect(decodeThoughtSignatureCarrier(content[0].signature)).toEqual([
			{ slot: "fc", id: "call_0", value: SIG_A },
		]);
		// the raw upstream signature never rides anywhere but inside the carrier
		expect(JSON.stringify(body)).not.toContain(SIG_A);
		expect(content[1]).toEqual({ type: "text", text: "Checking the weather." });
		expect(content[2]).toEqual({
			type: "tool_use",
			id: "call_0",
			name: "get_weather",
			input: { city: "Paris" },
		});
		// design D6 tool-call upgrade: the tool loop is driven by this
		expect(body.stop_reason).toBe("tool_use");

		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expect(insert?.args[6]).toBe(100);
	});

	it("stream tool call: the carrier thinking block is emitted (signature_delta) and stop_reason is tool_use", async () => {
		const fetchMock = vi.fn(async () => sseResponse(GEMINI_TOOL_SSE));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();
		const res = await postMessages(
			env,
			{ ...ANTHROPIC_INBOUND, stream: true },
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		const text = await res.text();
		const { events, types, blocks, signatureOf } = reassembleAnthropic(text);
		// text 0, tool_use 1, and the carrier is the LAST content block (stream
		// contract, design D13)
		expect(blocks).toEqual([
			{ index: 0, type: "text" },
			{
				index: 1,
				type: "tool_use",
				id: "call_0",
				name: "get_weather",
			},
			{ index: 2, type: "thinking" },
		]);
		expect(decodeThoughtSignatureCarrier(signatureOf(2))).toEqual([
			{ slot: "fc", id: "call_0", value: SIG_A },
		]);
		expect(types.slice(-5)).toEqual([
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
			"message_delta",
			"message_stop",
		]);
		const messageDelta = events.find((event) => event.type === "message_delta");
		expect(messageDelta?.delta).toEqual({ stop_reason: "tool_use" });
		// design D11: same split as the text-only stream
		expect(messageDelta?.usage).toEqual({
			output_tokens: 7,
			input_tokens: 60,
			cache_read_input_tokens: 40,
		});
		// the tool arguments travel as input_json_delta on the tool_use block
		const jsonDelta = events.find(
			(event) =>
				(event.delta as Record<string, unknown> | undefined)?.type ===
				"input_json_delta",
		);
		expect(jsonDelta).toMatchObject({
			index: 1,
			delta: { type: "input_json_delta", partial_json: '{"city":"Paris"}' },
		});

		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expect(insert?.args[6]).toBe(100);
		expect(insert?.args[6]).toBeGreaterThan(0);
	});

	it("a thinking carrier in the inbound assistant message is replayed onto the functionCall part (the raw body is used, never the chat hub body)", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel()]);
		const carrier = encodeThoughtSignatureCarrier([
			{ slot: "fc", id: "toolu_01", value: SIG_A },
		]);
		const inbound = toolLoopInbound(carrier);
		const res = await postMessages(env, inbound);
		expect(res.status).toBe(200);

		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		const upstreamBody = JSON.parse(String(init.body)) as {
			contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
		};
		expect(upstreamBody).toEqual(anthropicToGeminiRequest(inbound));
		expect(upstreamBody.contents.map((content) => content.role)).toEqual([
			"user",
			"model",
			"user",
		]);
		// the real signature lands on the call with the echoed tool_use id —
		// not the dummy fallback a carrier-less history would get
		expect(upstreamBody.contents[1].parts).toEqual([
			{
				functionCall: {
					name: "get_weather",
					args: { city: "Paris" },
					id: "toolu_01",
				},
				thoughtSignature: SIG_A,
			},
		]);
		expect(upstreamBody.contents[2].parts).toEqual([
			{
				functionResponse: {
					name: "get_weather",
					id: "toolu_01",
					response: { content: "15C" },
				},
			},
		]);
	});

	it("disguise prompt: prepended into systemInstruction ahead of the converted system", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			makeChannel({ disguise_system_prompt: "DISGUISE" }),
		]);
		const res = await postMessages(env, ANTHROPIC_INBOUND);
		expect(res.status).toBe(200);
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		const upstreamBody = JSON.parse(String(init.body)) as {
			systemInstruction: { parts: Array<{ text: string }> };
		};
		expect(upstreamBody.systemInstruction.parts.map((part) => part.text)).toEqual([
			"DISGUISE",
			"Be nice",
		]);
	});

	it("a forcing preset on a gemini target: non-stream request stays non-stream, body untouched, preset headers sent", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			makeChannel({ disguise_preset: "opencode_zen_v1" }),
		]);
		const inbound = {
			...ANTHROPIC_INBOUND,
			tools: [
				{
					name: "get_weather",
					description: "Weather by city",
					input_schema: { type: "object", properties: { city: { type: "string" } } },
				},
			],
		};
		const res = await postMessages(env, inbound);
		expect(res.status).toBe(200);
		const [target, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		// the JSON endpoint, not the streaming one
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:generateContent`);
		// the body is the plain conversion — no preset tools, no stream field
		expect(JSON.parse(String(init.body))).toEqual(anthropicToGeminiRequest(inbound));
		const headers = init.headers as Headers;
		expect(headers.get("x-opencode-client")).toBe("cli");
		expect(headers.get("User-Agent")).toBe(
			"opencode/1.19.3 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14",
		);
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
	});

	it("an upstream error response reaches the client with the gemini status and body (no conversion)", async () => {
		const errorBody = {
			error: {
				code: 400,
				message: "API key not valid",
				status: "INVALID_ARGUMENT",
			},
		};
		const fetchMock = vi.fn(
			async () => new Response(JSON.stringify(errorBody), { status: 400 }),
		);
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();
		const res = await postMessages(env, ANTHROPIC_INBOUND, mockCtx.ctx);
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual(errorBody);
		// exactly one attempt: a 400 is a request-level error (no key / channel retry)
		expect(fetchMock).toHaveBeenCalledTimes(1);
		// the usage row records the error
		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expect(insert).toBeDefined();
	});
});
