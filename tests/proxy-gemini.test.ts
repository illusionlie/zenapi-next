/**
 * Gemini 出站目标集成锚点（任务 11-06-gemini-outbound-format，S8；design D3–D7 /
 * D10 / D13）。入站 chat / responses / anthropic × gemini 目标，全部经**真实路由
 * handler**（proxy.ts / anthropic-proxy.ts），只补 tests/proxy-gemini-wiring.test.ts
 * 未锁的接缝：
 *   1. chat 入站 usage / 计费接缝（thoughts 计入 completion、cached 折价经全局
 *      cache_read_ratio 生效）+ 客户端 x-api-key 不外泄；
 *   2. /v1/responses 入站 → gemini 目标（流 / 非流，function_call 往返）；
 *   3. 偏好序经路由（单渠道双声明：openai / anthropic 单跳优先于 gemini）；
 *   4. 预设守卫经 chat 路由（gemini 目标仅头生效，不强制流式）；
 *   5. 失败处理经路由（500 换渠道 / 401 换 Key / 末次非 2xx 原样透传）；
 *   6. chat 入站占位兜底经路由（当前 turn 首个 functionCall part，历史回合不注入）
 *      + 客户端伪造载体的剥离（design D13 载体来源：chat 入站 messages[] 自带的
 *      `thought_signature` 不触发真实签名回放与 id 回写）；
 *   7. 签名闭环经真实 anthropic 路由（请求 1 的载体 → 请求 2 回放真实签名 + 上游 id）。
 *
 * 另：anthropic 入站 × gemini 的 usage / 计费接缝（design D11 缓存读拆分，流 /
 * 非流）——见「1b」。
 *
 * 确定性：单候选渠道（createWeightedOrder 单渠道加权随机不改变结果）；需要两个
 * 候选渠道或双 Key 的用例把 Math.random 钉为 0（加权序 = 传入序、双 Key 洗牌
 * 确定），与 tests/proxy-key-failover.test.ts 同款。fetch 以 vi.stubGlobal 替换，
 * 无计时器、无网络。冷却状态是模块内存——beforeEach 重置。模式与最小 D1 mock
 * 照 tests/proxy-pivot.test.ts。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicApp from "../apps/worker/src/routes/anthropic-proxy";
import proxyApp from "../apps/worker/src/routes/proxy";
import { resetChannelCooldownsForTest } from "../apps/worker/src/services/channel-cooldown";
import type { ChannelRecord } from "../apps/worker/src/services/channels";
import {
	GEMINI_DUMMY_THOUGHT_SIGNATURE,
	encodeThoughtSignatureCarrier,
} from "../apps/worker/src/services/gemini-thought-signature";
import {
	keyFingerprint,
	resetKeyCooldownsForTest,
} from "../apps/worker/src/services/key-cooldown";
import { calculateCost, type ModelPriceInfo } from "../apps/worker/src/services/pricing";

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
	allowed_models: null,
	// No user_id: keeps the tokenAuth user gate out of scope.
	user_id: null,
};

/** The global cache-read ratio the settings table hands the billing path. */
const CACHE_READ_RATIO = 0.25;

const SETTINGS_ROWS = [{ key: "cache_read_ratio", value: String(CACHE_READ_RATIO) }];

/** Minimal D1 mock mirroring tests/proxy-pivot.test.ts. */
function makeDb(options: { channels?: unknown[] } = {}) {
	const channels = options.channels ?? [];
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
					if (sql.includes("FROM channels")) {
						return { results: channels };
					}
					if (sql.includes("FROM settings")) {
						return { results: SETTINGS_ROWS };
					}
					// channel_model_aliases / others: empty
					return { results: [] };
				},
				first: async () => {
					if (sql.includes("FROM tokens")) {
						return tokenRow;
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
): { env: RequestEnv; runs: Array<{ sql: string; args: unknown[] }> } {
	const { db, runs } = makeDb({ channels });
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

function usageInserts(
	runs: Array<{ sql: string; args: unknown[] }>,
): Array<{ sql: string; args: unknown[] }> {
	return runs.filter((r) => r.sql.includes("INSERT INTO usage_logs"));
}

function usageInsert(
	runs: Array<{ sql: string; args: unknown[] }>,
): { sql: string; args: unknown[] } | undefined {
	return usageInserts(runs)[0];
}

const AUTH_HEADERS = {
	authorization: "Bearer test-token",
	"content-type": "application/json",
};

function postChat(env: RequestEnv, body: unknown, ctx?: RequestCtx) {
	return proxyApp.request(
		"/v1/chat/completions",
		{
			method: "POST",
			headers: AUTH_HEADERS,
			body: JSON.stringify(body),
		},
		env,
		ctx,
	);
}

function fetchCall(
	fetchMock: ReturnType<typeof vi.fn>,
	index = 0,
): { target: string; headers: Headers; body: Record<string, unknown> } {
	const [target, init] = fetchMock.mock.calls[index] as [string, RequestInit];
	return {
		target,
		headers: init.headers as Headers,
		body: JSON.parse(String(init.body)) as Record<string, unknown>,
	};
}

beforeEach(() => {
	// Cooldown state is module memory: a 500 / 401 in one test must not leak
	// into the next one's candidate pool or key rotation.
	resetChannelCooldownsForTest();
	resetKeyCooldownsForTest();
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

// --- upstream fixtures ---

/** usageMetadata with every field the billing seam reads (design D6). */
const GEMINI_USAGE = {
	promptTokenCount: 100,
	toolUsePromptTokenCount: 6,
	candidatesTokenCount: 5,
	thoughtsTokenCount: 3,
	// The upstream value — deliberately NOT prompt + completion (106 + 8 = 114):
	// the gateway records it verbatim, it never recomputes it.
	totalTokenCount: 120,
	cachedContentTokenCount: 40,
};

/** USD per 1M tokens. */
const PRICE: ModelPriceInfo = { input_price: 2, output_price: 8 };
const PRICED_MODELS_JSON = JSON.stringify([
	{ id: "test-model", input_price: PRICE.input_price, output_price: PRICE.output_price },
]);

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
		candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] }, index: 0 }],
		usageMetadata: {
			promptTokenCount: 100,
			toolUsePromptTokenCount: 6,
			candidatesTokenCount: 3,
		},
	}),
	geminiFrame({
		candidates: [{ content: { role: "model", parts: [{ text: "lo!" }] }, index: 0 }],
		usageMetadata: {
			promptTokenCount: 100,
			toolUsePromptTokenCount: 6,
			candidatesTokenCount: 5,
		},
	}),
	geminiFrame({
		candidates: [{ finishReason: "STOP", index: 0 }],
		usageMetadata: GEMINI_USAGE,
	}),
];

/** The chat-shaped usage the gateway derives from GEMINI_USAGE. */
const CHAT_USAGE = {
	prompt_tokens: 106,
	completion_tokens: 8,
	total_tokens: 120,
	prompt_tokens_details: { cached_tokens: 40 },
	completion_tokens_details: { reasoning_tokens: 3 },
};

/**
 * Asserts the usage row of a request answered with GEMINI_USAGE, cost included:
 * the billing seam is `calculateCost(price, prompt, completion, total, cached)`
 * with the settings-table cache_read_ratio.
 */
function expectBilledGeminiUsage(
	insert: { args: unknown[] } | undefined,
): void {
	expect(insert).toBeDefined();
	// args: [4] request_path, [5] total, [6] prompt, [7] completion,
	//       [8] cached, [9] cache_creation, [10] cost
	expect(insert?.args[5]).toBe(120);
	expect(insert?.args[6]).toBe(106);
	expect(insert?.args[6]).toBeGreaterThan(0);
	// candidatesTokenCount + thoughtsTokenCount: thinking tokens are billed
	expect(insert?.args[7]).toBe(8);
	// cachedContentTokenCount → cached_input_tokens; Gemini reports no cache write
	expect(insert?.args[8]).toBe(40);
	expect(insert?.args[9]).toBeNull();
	const costAtRatio = calculateCost(PRICE, 106, 8, 120, 40, null, {
		readRatio: CACHE_READ_RATIO,
		writeRatio: 1,
	});
	expect(insert?.args[10]).toBe(costAtRatio);
	// 66 non-cached × 2 + 40 cached × (2 × 0.25) + 8 output × 8, per 1M
	expect(insert?.args[10]).toBeCloseTo(0.000216, 12);
	// the global ratio is what the row was priced with: the default ratio (1,
	// no discount) would have cost more
	expect(insert?.args[10]).toBeLessThan(calculateCost(PRICE, 106, 8, 120, 40));
}

// ---------------------------------------------------------------------------
// 1. chat inbound → gemini target: usage / billing seam (design D6 / D11)
// ---------------------------------------------------------------------------

describe("proxy route: chat inbound → gemini target — usage and billing seam", () => {
	it("non-stream: prompt = promptTokenCount + toolUsePromptTokenCount, completion = candidatesTokenCount + thoughtsTokenCount, cost at the global cache-read ratio; a client x-api-key never goes upstream", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel({ models_json: PRICED_MODELS_JSON })]);
		const mockCtx = makeMockCtx();
		const res = await proxyApp.request(
			"/v1/chat/completions",
			{
				method: "POST",
				// a client credential the gemini branch must not forward
				headers: { ...AUTH_HEADERS, "x-api-key": "client-secret" },
				body: JSON.stringify({
					model: "test-model",
					messages: [{ role: "user", content: "hi" }],
				}),
			},
			env,
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const { target, headers } = fetchCall(fetchMock);
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:generateContent`);
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
		expect(headers.get("authorization")).toBeNull();
		expect(headers.get("x-api-key")).toBeNull();

		// what the client sees is what is billed
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.usage).toEqual(CHAT_USAGE);

		await mockCtx.awaitTasks();
		expectBilledGeminiUsage(usageInsert(runs));
	});

	it("stream: the usage row carries the same seam off the converted chat SSE (usage on the finish chunk), cost at the global cache-read ratio", async () => {
		const fetchMock = vi.fn(async () => sseResponse(GEMINI_SSE));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel({ models_json: PRICED_MODELS_JSON })]);
		const mockCtx = makeMockCtx();
		const res = await postChat(
			env,
			{ model: "test-model", messages: [{ role: "user", content: "hi" }], stream: true },
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchCall(fetchMock).target).toBe(
			`${GEMINI_BASE}/models/test-model:streamGenerateContent?alt=sse`,
		);

		const text = await res.text();
		const chunks = parseSseData(text);
		// usage rides the finish chunk AND the choices: [] tail (design D7: the
		// chat→anthropic transform only reads it off the finish chunk)
		const finish = chunks.find((chunk) =>
			(chunk.choices as Array<Record<string, unknown>>).some(
				(choice) => choice.finish_reason !== null,
			),
		);
		expect(finish?.usage).toEqual(CHAT_USAGE);
		expect(chunks.at(-1)?.usage).toEqual(CHAT_USAGE);
		expect(chunks.at(-1)?.choices).toEqual([]);

		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expectBilledGeminiUsage(insert);
		expect(insert?.args[13]).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// 1b. anthropic inbound → gemini target: usage / billing seam (design D11)
//
// The hub's chat shape keeps the cached read inside prompt_tokens, and the
// chat → anthropic hop used to forward that total alone — the row's
// cached_input_tokens was NULL and the diagonal was billed at full input
// price while the chat / responses legs got the discount. Gemini reports
// cache reads only (exact), so the diagonal now reports them Anthropic-style
// (input_tokens = prompt − cached, cache_read_input_tokens = cached) and the
// billing seam — which reads the converted response — applies the discount.
// ---------------------------------------------------------------------------

/** An anthropic client's plain question. */
const ANTHROPIC_PLAIN = {
	model: "test-model",
	max_tokens: 1024,
	messages: [{ role: "user", content: "hi" }],
};

/**
 * Asserts the usage row of an ANTHROPIC-inbound request answered with
 * GEMINI_USAGE: prompt / completion / cached as on the chat leg, cost at the
 * settings-table cache_read_ratio. Unlike the chat leg the row's total is
 * prompt + completion (106 + 8 = 114): the Anthropic usage shape has no total
 * counter, so the upstream totalTokenCount (120) is not carried — a property
 * of the anthropic route, the same before and after the split.
 */
function expectBilledAnthropicDiagonalUsage(
	insert: { args: unknown[] } | undefined,
): void {
	expect(insert).toBeDefined();
	// args: [5] total, [6] prompt, [7] completion, [8] cached,
	//       [9] cache_creation, [10] cost
	expect(insert?.args[5]).toBe(114);
	expect(insert?.args[6]).toBe(106);
	expect(insert?.args[6]).toBeGreaterThan(0);
	expect(insert?.args[7]).toBe(8);
	// cachedContentTokenCount → cached_input_tokens: the read is no longer lost
	expect(insert?.args[8]).toBe(40);
	// Gemini reports no cache write
	expect(insert?.args[9]).toBeNull();
	const costAtRatio = calculateCost(PRICE, 106, 8, 114, 40, null, {
		readRatio: CACHE_READ_RATIO,
		writeRatio: 1,
	});
	expect(insert?.args[10]).toBe(costAtRatio);
	// strictly below the undiscounted cost (default ratio 1)
	expect(insert?.args[10]).toBeLessThan(calculateCost(PRICE, 106, 8, 114, 40));
}

describe("anthropic-proxy route: anthropic inbound → gemini target — usage and billing seam (design D11)", () => {
	it("non-stream: the client sees Anthropic semantics (input_tokens 66 + cache_read_input_tokens 40), the usage row keeps prompt 106 / cached 40 / no cache write, cost at the global cache-read ratio", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel({ models_json: PRICED_MODELS_JSON })]);
		const mockCtx = makeMockCtx();
		const res = await postMessages(env, ANTHROPIC_PLAIN, mockCtx.ctx);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchCall(fetchMock).target).toBe(
			`${GEMINI_BASE}/models/test-model:generateContent`,
		);

		// what the client sees is what is billed
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.usage).toEqual({
			input_tokens: 66,
			cache_read_input_tokens: 40,
			output_tokens: 8,
		});

		await mockCtx.awaitTasks();
		expectBilledAnthropicDiagonalUsage(usageInsert(runs));
	});

	it("stream: the split rides the terminal message_delta, the usage row keeps prompt 106 / cached 40 / no cache write, cost at the global cache-read ratio", async () => {
		const fetchMock = vi.fn(async () => sseResponse(GEMINI_SSE));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel({ models_json: PRICED_MODELS_JSON })]);
		const mockCtx = makeMockCtx();
		const res = await postMessages(env, { ...ANTHROPIC_PLAIN, stream: true }, mockCtx.ctx);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchCall(fetchMock).target).toBe(
			`${GEMINI_BASE}/models/test-model:streamGenerateContent?alt=sse`,
		);

		const text = await res.text();
		const events = parseSseData(text);
		// gemini's role chunk carries no usage → message_start keeps the zero
		// baseline (no cache field on it); the prompt lands on the message_delta
		const start = events.find((event) => event.type === "message_start");
		expect((start?.message as Record<string, unknown>).usage).toEqual({
			input_tokens: 0,
			output_tokens: 0,
		});
		// the finish frame's usage lands split on the single message_delta
		const deltas = events.filter((event) => event.type === "message_delta");
		expect(deltas).toHaveLength(1);
		expect(deltas[0]?.usage).toEqual({
			output_tokens: 8,
			input_tokens: 66,
			cache_read_input_tokens: 40,
		});
		expect(events.at(-1)?.type).toBe("message_stop");
		expect(text).not.toContain("[DONE]");

		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expectBilledAnthropicDiagonalUsage(insert);
		expect(insert?.args[13]).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// 2. /v1/responses inbound → gemini target, through the real proxy route
//    (two-hop pivot via the chat hub, design D2 / D7)
// ---------------------------------------------------------------------------

/** An opaque upstream thought signature. */
const SIG_A = "thought-signature-A";

/** The id Gemini itself put on the functionCall. */
const UPSTREAM_CALL_ID = "fc_weather_1";

const WEATHER_TOOL = {
	type: "function",
	name: "get_weather",
	description: "Weather by city",
	parameters: { type: "object", properties: { city: { type: "string" } } },
};

const RESPONSES_TOOL_REQUEST = {
	model: "test-model",
	instructions: "Be nice",
	input: "Weather in Paris?",
	tools: [WEATHER_TOOL],
};

/** A signed tool-call step as Gemini returns it. */
const GEMINI_TOOL_PART = {
	functionCall: { name: "get_weather", args: { city: "Paris" }, id: UPSTREAM_CALL_ID },
	thoughtSignature: SIG_A,
};

const GEMINI_TOOL_JSON = {
	candidates: [
		{
			content: {
				role: "model",
				parts: [{ text: "Checking the weather." }, GEMINI_TOOL_PART],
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
			{ content: { role: "model", parts: [{ text: "Checking the weather." }] }, index: 0 },
		],
		modelVersion: "gemini-test",
	}),
	geminiFrame({
		candidates: [{ content: { role: "model", parts: [GEMINI_TOOL_PART] }, index: 0 }],
	}),
	geminiFrame({
		candidates: [{ finishReason: "STOP", index: 0 }],
		usageMetadata: GEMINI_USAGE,
	}),
];

const EXPECTED_FUNCTION_CALL = {
	type: "function_call",
	call_id: UPSTREAM_CALL_ID,
	name: "get_weather",
	arguments: '{"city":"Paris"}',
	status: "completed",
};

function postResponses(env: RequestEnv, body: unknown, ctx?: RequestCtx) {
	return proxyApp.request(
		"/v1/responses",
		{
			method: "POST",
			headers: AUTH_HEADERS,
			body: JSON.stringify(body),
		},
		env,
		ctx,
	);
}

describe("proxy route: /v1/responses inbound → gemini target", () => {
	it("non-stream: the gemini body goes to :generateContent, a signed functionCall comes back as a function_call output item, usage row with prompt > 0", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_TOOL_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();
		const res = await postResponses(env, RESPONSES_TOOL_REQUEST, mockCtx.ctx);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const { target, headers, body: upstreamBody } = fetchCall(fetchMock);
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:generateContent`);
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
		// the two-hop body: instructions hoisted, the flat tool converted to a
		// functionDeclaration with upper-cased schema types, no model / stream field
		expect(upstreamBody.systemInstruction).toEqual({ parts: [{ text: "Be nice" }] });
		expect(upstreamBody.contents).toEqual([
			{ role: "user", parts: [{ text: "Weather in Paris?" }] },
		]);
		expect(upstreamBody.tools).toEqual([
			{
				functionDeclarations: [
					{
						name: "get_weather",
						description: "Weather by city",
						parameters: { type: "OBJECT", properties: { city: { type: "STRING" } } },
					},
				],
			},
		]);
		expect(upstreamBody).not.toHaveProperty("model");
		expect(upstreamBody).not.toHaveProperty("stream");
		expect(upstreamBody).not.toHaveProperty("stream_options");

		const body = (await res.json()) as Record<string, unknown>;
		expect(body.object).toBe("response");
		expect(body.status).toBe("completed");
		const output = body.output as Array<Record<string, unknown>>;
		expect(output.map((item) => item.type)).toEqual(["message", "function_call"]);
		expect(output[0].content).toEqual([
			{ type: "output_text", text: "Checking the weather.", annotations: [] },
		]);
		expect(output[1]).toMatchObject(EXPECTED_FUNCTION_CALL);
		expect(body.usage).toMatchObject({
			input_tokens: 106,
			output_tokens: 8,
			total_tokens: 120,
			input_tokens_details: { cached_tokens: 40 },
		});
		// responses inbound has no real signature pass-through (design D13):
		// nothing of the carrier vocabulary reaches the client
		expect(JSON.stringify(body)).not.toContain(SIG_A);
		expect(JSON.stringify(body)).not.toContain("thought");

		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expect(insert?.args[4]).toBe("/v1/responses");
		expect(insert?.args[5]).toBe(120);
		expect(insert?.args[6]).toBe(106);
		expect(insert?.args[6]).toBeGreaterThan(0);
		expect(insert?.args[7]).toBe(8);
		expect(insert?.args[8]).toBe(40);
		expect(insert?.args[9]).toBeNull();
	});

	it("stream: gemini SSE → Responses SSE with a function_call item and a response.completed carrying the usage", async () => {
		const fetchMock = vi.fn(async () => sseResponse(GEMINI_TOOL_SSE));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();
		const res = await postResponses(
			env,
			{ ...RESPONSES_TOOL_REQUEST, stream: true },
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchCall(fetchMock).target).toBe(
			`${GEMINI_BASE}/models/test-model:streamGenerateContent?alt=sse`,
		);

		const text = await res.text();
		// the Responses protocol has no [DONE]
		expect(text).not.toContain("[DONE]");
		expect(text).not.toContain("thought");
		const events = parseSseData(text);
		expect(events[0].type).toBe("response.created");
		const added = events.find(
			(event) =>
				event.type === "response.output_item.added" &&
				(event.item as Record<string, unknown> | undefined)?.type === "function_call",
		);
		expect(added).toMatchObject({
			output_index: 1,
			item: { type: "function_call", call_id: UPSTREAM_CALL_ID, name: "get_weather" },
		});
		expect(
			events
				.filter((event) => event.type === "response.function_call_arguments.delta")
				.map((event) => event.delta)
				.join(""),
		).toBe('{"city":"Paris"}');
		expect(events.at(-1)?.type).toBe("response.completed");

		const withUsage = events.filter(
			(event) => (event.response as Record<string, unknown> | undefined)?.usage,
		);
		expect(withUsage).toHaveLength(1);
		const completed = withUsage[0].response as Record<string, unknown>;
		expect(completed.status).toBe("completed");
		expect(
			(completed.output as Array<Record<string, unknown>>).find(
				(item) => item.type === "function_call",
			),
		).toMatchObject(EXPECTED_FUNCTION_CALL);
		expect(completed.usage).toMatchObject({
			input_tokens: 106,
			output_tokens: 8,
			total_tokens: 120,
			input_tokens_details: { cached_tokens: 40 },
		});

		await mockCtx.awaitTasks();
		const insert = usageInsert(runs);
		expect(insert?.args[4]).toBe("/v1/responses");
		expect(insert?.args[6]).toBe(106);
		expect(insert?.args[6]).toBeGreaterThan(0);
		expect(insert?.args[7]).toBe(8);
		expect(insert?.args[8]).toBe(40);
		expect(insert?.args[9]).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// 3. preference order through the route (design D4): a single-hop target
//    always wins over the gemini path
// ---------------------------------------------------------------------------

const MULTI_BASE = "https://multi.example/v1";

const CHAT_UPSTREAM_BODY = {
	id: "chatcmpl-1",
	object: "chat.completion",
	created: 1730000000,
	model: "test-model",
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "Hello!" },
			finish_reason: "stop",
		},
	],
	usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
};

const ANTHROPIC_UPSTREAM_BODY = {
	id: "msg_1",
	type: "message",
	role: "assistant",
	model: "claude-3",
	content: [{ type: "text", text: "Hello!" }],
	stop_reason: "end_turn",
	usage: { input_tokens: 100, output_tokens: 7 },
};

describe("preference order through the route: single-hop targets win over gemini", () => {
	it("chat inbound + [openai, gemini] channel: the openai endpoint is called, never gemini", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(CHAT_UPSTREAM_BODY));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			makeChannel({
				base_url: MULTI_BASE,
				api_formats: '["openai","gemini"]',
				api_format: "openai",
			}),
		]);
		const res = await postChat(env, {
			model: "test-model",
			messages: [{ role: "user", content: "hi" }],
		});
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const { target, headers } = fetchCall(fetchMock);
		expect(target).toBe(`${MULTI_BASE}/chat/completions`);
		expect(headers.get("authorization")).toBe("Bearer sk-channel");
		expect(headers.get("x-goog-api-key")).toBeNull();
		const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
		expect(body.choices[0].message.content).toBe("Hello!");
	});

	it("chat inbound + [anthropic, gemini] channel: the anthropic endpoint is called (gemini sits after anthropic)", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(ANTHROPIC_UPSTREAM_BODY));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			makeChannel({
				base_url: MULTI_BASE,
				api_formats: '["anthropic","gemini"]',
				api_format: "anthropic",
			}),
		]);
		const res = await postChat(env, {
			model: "test-model",
			messages: [{ role: "user", content: "hi" }],
		});
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const { target, headers } = fetchCall(fetchMock);
		// the anthropic endpoint rule: the stored /v1 is stripped, /v1/messages appended
		expect(target).toBe("https://multi.example/v1/messages");
		expect(headers.get("x-api-key")).toBe("sk-channel");
		expect(headers.get("x-goog-api-key")).toBeNull();
		expect(headers.get("authorization")).toBeNull();
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.object).toBe("chat.completion");
		expect((body.choices as Array<Record<string, unknown>>)[0].message).toEqual({
			role: "assistant",
			content: "Hello!",
		});
	});
});

// ---------------------------------------------------------------------------
// 4. preset guard through the chat route (design D10): a gemini target is
//    headers-only — never forced to stream, no tool injection, no aggregation
// ---------------------------------------------------------------------------

describe("proxy route: forcing preset × gemini target (design D10)", () => {
	it("non-stream chat client + opencode_zen_v1 preset: non-stream :generateContent URL, body without stream / injected tools, plain JSON to the client, preset headers upstream", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([
			makeChannel({ disguise_preset: "opencode_zen_v1" }),
		]);
		const mockCtx = makeMockCtx();
		const res = await postChat(
			env,
			{
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				tools: [
					{
						type: "function",
						function: {
							name: "get_weather",
							description: "Weather by city",
							parameters: { type: "object", properties: { city: { type: "string" } } },
						},
					},
				],
			},
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const { target, headers, body: upstreamBody } = fetchCall(fetchMock);
		// the JSON endpoint — a forcing preset never pushes a gemini target onto
		// the streaming one (the stream intent lives in the URL only)
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:generateContent`);
		expect(upstreamBody).not.toHaveProperty("stream");
		expect(upstreamBody).not.toHaveProperty("stream_options");
		// no preset tool conformance injection: only the client's tool, converted
		expect(upstreamBody).toEqual({
			contents: [{ role: "user", parts: [{ text: "hi" }] }],
			tools: [
				{
					functionDeclarations: [
						{
							name: "get_weather",
							description: "Weather by city",
							parameters: { type: "OBJECT", properties: { city: { type: "STRING" } } },
						},
					],
				},
			],
		});

		// the preset's fingerprint headers ride on top of the gemini credential
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
		expect(headers.get("authorization")).toBeNull();
		expect(headers.get("x-opencode-client")).toBe("cli");
		expect(headers.get("x-opencode-project")).toBe("global");
		expect(headers.get("x-opencode-session")).toEqual(headers.get("x-opencode-session-id"));
		// (the id grammar itself is locked by tests/client-preset-identity.test.ts)
		expect(headers.get("x-opencode-session")).toMatch(/^ses_\S+$/);
		expect(headers.get("x-opencode-request")).toMatch(/^msg_\S+$/);
		// UA takes the chat segment for a gemini target
		expect(headers.get("user-agent")).toBe(
			"opencode/1.19.3 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14",
		);

		// a plain JSON chat completion reaches the client. (The gateway-side
		// aggregation is gated off for gemini targets in proxy.ts; for a JSON
		// upstream it would pass through unchanged anyway, so the URL + body
		// assertions above are what makes the guard observable.)
		expect(res.headers.get("content-type")).toBe("application/json");
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.object).toBe("chat.completion");
		expect((body.choices as Array<Record<string, unknown>>)[0].message).toEqual({
			role: "assistant",
			content: "Hello!",
		});

		await mockCtx.awaitTasks();
		expect(usageInsert(runs)?.args[6]).toBe(106);
	});
});

// ---------------------------------------------------------------------------
// 5. failure handling through the route (design §1: cooldown / retry / multi
//    key are format-agnostic — the gemini branch rides the shared key loop)
// ---------------------------------------------------------------------------

const BAD_BASE = "https://bad.example/v1beta";
const GOOD_BASE = "https://good.example/v1beta";

const GEMINI_ERROR_500 = {
	error: { code: 500, message: "internal error", status: "INTERNAL" },
};
const GEMINI_ERROR_503 = {
	error: { code: 503, message: "service unavailable", status: "UNAVAILABLE" },
};

/** Stubs fetch to answer by the upstream base URL; logs every target. */
function stubUpstreamByBase(
	respond: (base: string) => Response,
): { targets: string[] } {
	const targets: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request) => {
			const target = String(input);
			targets.push(target);
			return respond(target.startsWith(BAD_BASE) ? BAD_BASE : GOOD_BASE);
		}),
	);
	return { targets };
}

describe("proxy route: gemini upstream failures", () => {
	it("a gemini channel answering 500 is retried on the next channel", async () => {
		// Math.random = 0: the weighted order is the incoming [bad, good] order
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { targets } = stubUpstreamByBase((base) =>
			base === BAD_BASE ? jsonResponse(GEMINI_ERROR_500, 500) : jsonResponse(GEMINI_JSON),
		);
		const { env, runs } = makeEnv([
			makeChannel({ id: "bad", name: "bad", base_url: BAD_BASE }),
			makeChannel({ id: "good", name: "good", base_url: GOOD_BASE }),
		]);
		const mockCtx = makeMockCtx();
		const res = await postChat(
			env,
			{ model: "test-model", messages: [{ role: "user", content: "hi" }] },
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		expect(targets).toEqual([
			`${BAD_BASE}/models/test-model:generateContent`,
			`${GOOD_BASE}/models/test-model:generateContent`,
		]);
		const body = (await res.json()) as Record<string, unknown>;
		expect((body.choices as Array<Record<string, unknown>>)[0].message).toEqual({
			role: "assistant",
			content: "Hello!",
		});

		// one row — the successful attempt, attributed to the serving channel
		await mockCtx.awaitTasks();
		const inserts = usageInserts(runs);
		expect(inserts).toHaveLength(1);
		expect(inserts[0].args[2]).toBe("good");
		expect(inserts[0].args[15]).toBe("ok");
		expect(inserts[0].args[16]).toBeNull();
	});

	it("a 401 with a second key on the same channel fails over to that key", async () => {
		// Math.random = 0: the 2-key shuffle is [k1, k2] → [k2, k1], i.e. the
		// stale key is tried first, then the live one
		vi.spyOn(Math, "random").mockReturnValue(0);
		const keysSeen: string[] = [];
		const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			const key = new Headers(init?.headers).get("x-goog-api-key") ?? "";
			keysSeen.push(key);
			return key === "sk-stale"
				? jsonResponse(
						{ error: { code: 401, message: "API key not valid", status: "UNAUTHENTICATED" } },
						401,
					)
				: jsonResponse(GEMINI_JSON);
		});
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel({ api_key: "sk-live\nsk-stale" })]);
		const mockCtx = makeMockCtx();
		const res = await postChat(
			env,
			{ model: "test-model", messages: [{ role: "user", content: "hi" }] },
			mockCtx.ctx,
		);
		expect(res.status).toBe(200);
		// same channel, same endpoint — only the credential changed
		expect(fetchMock.mock.calls.map(([target]) => target)).toEqual([
			`${GEMINI_BASE}/models/test-model:generateContent`,
			`${GEMINI_BASE}/models/test-model:generateContent`,
		]);
		expect(keysSeen).toEqual(["sk-stale", "sk-live"]);
		const body = (await res.json()) as Record<string, unknown>;
		expect((body.choices as Array<Record<string, unknown>>)[0].message).toEqual({
			role: "assistant",
			content: "Hello!",
		});

		await mockCtx.awaitTasks();
		const inserts = usageInserts(runs);
		expect(inserts).toHaveLength(1);
		// success row tagged with the SERVING key
		expect(inserts[0].args[15]).toBe("ok");
		expect(inserts[0].args[18]).toBe(keyFingerprint("sk-live"));
	});

	it("a non-2xx from the last attempt reaches the client untouched", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { targets } = stubUpstreamByBase((base) =>
			base === BAD_BASE ? jsonResponse(GEMINI_ERROR_500, 500) : jsonResponse(GEMINI_ERROR_503, 503),
		);
		const { env, runs } = makeEnv([
			makeChannel({ id: "bad", name: "bad", base_url: BAD_BASE }),
			makeChannel({ id: "last", name: "last", base_url: GOOD_BASE }),
		]);
		const mockCtx = makeMockCtx();
		const res = await postChat(
			env,
			{ model: "test-model", messages: [{ role: "user", content: "hi" }] },
			mockCtx.ctx,
		);
		// both channels were tried, in order
		expect(targets).toEqual([
			`${BAD_BASE}/models/test-model:generateContent`,
			`${GOOD_BASE}/models/test-model:generateContent`,
		]);
		// the LAST attempt's status and body, byte for byte — no conversion
		expect(res.status).toBe(503);
		expect(res.headers.get("content-type")).toBe("application/json");
		expect(await res.text()).toBe(JSON.stringify(GEMINI_ERROR_503));

		await mockCtx.awaitTasks();
		const inserts = usageInserts(runs);
		expect(inserts).toHaveLength(1);
		expect(inserts[0].args[2]).toBe("last");
		expect(inserts[0].args[15]).toBe("error");
		expect(inserts[0].args[16]).toBe(503);
		expect(inserts[0].args[17]).toBe(JSON.stringify(GEMINI_ERROR_503));
	});
});

// ---------------------------------------------------------------------------
// 6. chat inbound tool loop without a carrier — the dummy fallback through
//    the real route (design D13: all inbound protocols)
// ---------------------------------------------------------------------------

const CHAT_TOOLS = [
	{
		type: "function",
		function: {
			name: "get_weather",
			description: "Weather by city",
			parameters: { type: "object", properties: { city: { type: "string" } } },
		},
	},
	{
		type: "function",
		function: { name: "get_time", description: "Local time", parameters: { type: "object" } },
	},
];

function chatToolCall(id: string, name: string) {
	return {
		id,
		type: "function",
		function: { name, arguments: '{"city":"Paris"}' },
	};
}

/**
 * The third step of a tool loop, as a chat client sends it: step 1 (history)
 * called one tool, step 2 (the current turn) called two in parallel. Chat
 * inbound has no signature carrier, so nothing in this history is signed.
 */
const TOOL_LOOP_CHAT_REQUEST = {
	model: "test-model",
	messages: [
		{ role: "user", content: "Weather in Paris?" },
		{ role: "assistant", content: null, tool_calls: [chatToolCall("call_abc123", "get_weather")] },
		{ role: "tool", tool_call_id: "call_abc123", content: "15C" },
		{ role: "user", content: "Now the time there too." },
		{
			role: "assistant",
			content: null,
			tool_calls: [chatToolCall("call_def456", "get_weather"), chatToolCall("call_ghi789", "get_time")],
		},
		{ role: "tool", tool_call_id: "call_def456", content: "16C" },
		{ role: "tool", tool_call_id: "call_ghi789", content: "10:00" },
	],
	tools: CHAT_TOOLS,
};

describe("proxy route: chat inbound tool loop without a carrier — dummy fallback (design D13)", () => {
	it("the dummy lands on the FIRST functionCall part of the current-turn model content only; a historical turn gets none; no ids are written", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel()]);
		const res = await postChat(env, TOOL_LOOP_CHAT_REQUEST);
		expect(res.status).toBe(200);
		expect(fetchCall(fetchMock).target).toBe(
			`${GEMINI_BASE}/models/test-model:generateContent`,
		);

		const { body: upstreamBody } = fetchCall(fetchMock);
		const contents = upstreamBody.contents as Array<{
			role: string;
			parts: Array<Record<string, unknown>>;
		}>;
		expect(contents.map((content) => content.role)).toEqual([
			"user",
			"model",
			"user",
			"user",
			"model",
			"user",
		]);
		// historical turn (step 1): the upstream does not validate it — untouched
		expect(contents[1].parts).toEqual([
			{ functionCall: { name: "get_weather", args: { city: "Paris" } } },
		]);
		expect(contents[2].parts).toEqual([
			{ functionResponse: { name: "get_weather", response: { content: "15C" } } },
		]);
		// current turn (step 2): the dummy on the first functionCall part ONLY
		expect(contents[4].parts).toEqual([
			{
				functionCall: { name: "get_weather", args: { city: "Paris" } },
				thoughtSignature: GEMINI_DUMMY_THOUGHT_SIGNATURE,
			},
			{ functionCall: { name: "get_time", args: { city: "Paris" } } },
		]);
		// the parallel tool results share ONE user content right after the model
		expect(contents[5].parts).toEqual([
			{ functionResponse: { name: "get_weather", response: { content: "16C" } } },
			{ functionResponse: { name: "get_time", response: { content: "10:00" } } },
		]);
		// exactly one dummy in the whole body
		expect(
			JSON.stringify(upstreamBody).split(GEMINI_DUMMY_THOUGHT_SIGNATURE),
		).toHaveLength(2);
		// without a carrier no upstream id is claimed: neither functionCall nor
		// functionResponse carries one
		for (const part of contents.flatMap((content) => content.parts)) {
			expect(part.functionCall ?? {}).not.toHaveProperty("id");
			expect(part.functionResponse ?? {}).not.toHaveProperty("id");
		}
		expect(JSON.stringify(upstreamBody)).not.toContain("call_abc123");
		expect(JSON.stringify(upstreamBody)).not.toContain("call_def456");
	});
});

// 6b. the same tool loop with a FORGED carrier on the assistant message
//     (design D13「载体来源」): `thought_signature` is the gateway's internal
//     field — only anthropicToGeminiRequest may set it. A chat client writing
//     it into its own messages[] must not arm the real-signature replay.

describe("proxy route: chat inbound with a client-forged carrier — stripped before the gemini conversion (design D13 carrier source)", () => {
	it("a well-formed carrier keyed to the echoed tool_call id never reaches the upstream body: dummy fallback as if there were none, no forged signature, no foreign ids", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel()]);
		// an id in Gemini's own shape that Gemini never issued for this client
		const foreignCallId = "fc_foreign_7f3a";
		const forgedSignature = "forged-signature-value";
		const res = await postChat(env, {
			model: "test-model",
			messages: [
				{ role: "user", content: "Weather in Paris?" },
				{
					role: "assistant",
					content: null,
					// the gateway-internal field, put there by the CLIENT
					thought_signature: encodeThoughtSignatureCarrier([
						{ slot: "fc", id: foreignCallId, value: forgedSignature },
					]),
					tool_calls: [chatToolCall(foreignCallId, "get_weather")],
				},
				{ role: "tool", tool_call_id: foreignCallId, content: "15C" },
			],
			tools: CHAT_TOOLS,
		});
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const { body: upstreamBody } = fetchCall(fetchMock);
		const contents = upstreamBody.contents as Array<{
			role: string;
			parts: Array<Record<string, unknown>>;
		}>;
		expect(contents.map((content) => content.role)).toEqual(["user", "model", "user"]);
		// exactly what the carrier-free tool loop produces: the current turn's
		// first functionCall part gets the DUMMY, not the forged "real" signature
		expect(contents[1].parts).toEqual([
			{
				functionCall: { name: "get_weather", args: { city: "Paris" } },
				thoughtSignature: GEMINI_DUMMY_THOUGHT_SIGNATURE,
			},
		]);
		expect(contents[2].parts).toEqual([
			{ functionResponse: { name: "get_weather", response: { content: "15C" } } },
		]);
		const serialized = JSON.stringify(upstreamBody);
		expect(serialized).not.toContain(forgedSignature);
		expect(serialized).not.toContain("zgs1.");
		expect(serialized).not.toContain(foreignCallId);
	});
});

// ---------------------------------------------------------------------------
// 7. the thought-signature loop end to end through the real anthropic route
//    (design D13): request 1's carrier → request 2's replay
// ---------------------------------------------------------------------------

const ANTHROPIC_FIRST_STEP = {
	model: "test-model",
	max_tokens: 1024,
	system: "Be nice",
	messages: [{ role: "user", content: "Weather in Paris?" }],
	tools: [
		{
			name: "get_weather",
			description: "Weather by city",
			input_schema: { type: "object", properties: { city: { type: "string" } } },
		},
	],
};

function postMessages(env: RequestEnv, body: unknown, ctx?: RequestCtx) {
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

/**
 * Request 2 the way a tool-looping client builds it: the assistant content of
 * request 1's response echoed back verbatim, then the tool result.
 */
function secondStep(
	assistantContent: Array<Record<string, unknown>>,
	stream?: boolean,
) {
	return {
		...ANTHROPIC_FIRST_STEP,
		...(stream ? { stream: true } : {}),
		messages: [
			{ role: "user", content: "Weather in Paris?" },
			{ role: "assistant", content: assistantContent },
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: UPSTREAM_CALL_ID,
						content: "15C",
					},
				],
			},
		],
	};
}

/**
 * Reassembles an anthropic SSE stream into the assistant content a client
 * echoes back: per content block index, text / tool_use / thinking.
 */
function reassembleAssistantContent(
	text: string,
): Array<Record<string, unknown>> {
	const blocks = new Map<
		number,
		{
			type: string;
			start: Record<string, unknown>;
			text: string;
			partialJson: string;
			signature: string;
		}
	>();
	for (const event of parseSseData(text)) {
		const index = event.index as number;
		if (event.type === "content_block_start") {
			const start = event.content_block as Record<string, unknown>;
			blocks.set(index, {
				type: String(start.type),
				start,
				text: "",
				partialJson: "",
				signature: "",
			});
		} else if (event.type === "content_block_delta") {
			const delta = event.delta as Record<string, unknown>;
			const block = blocks.get(index);
			if (!block) continue;
			if (delta.type === "text_delta" || delta.type === "thinking_delta") {
				block.text += String(delta.text ?? delta.thinking ?? "");
			} else if (delta.type === "input_json_delta") {
				block.partialJson += String(delta.partial_json);
			} else if (delta.type === "signature_delta") {
				block.signature += String(delta.signature);
			}
		}
	}
	return [...blocks.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([, block]) => {
			if (block.type === "tool_use") {
				return {
					type: "tool_use",
					id: block.start.id,
					name: block.start.name,
					input: JSON.parse(block.partialJson),
				};
			}
			if (block.type === "thinking") {
				return { type: "thinking", thinking: block.text, signature: block.signature };
			}
			return { type: block.type, text: block.text };
		});
}

/** Request 2's upstream body: the REAL signature replayed, the upstream id on both sides. */
function expectRealSignatureReplay(
	upstreamBody: Record<string, unknown>,
): void {
	const contents = upstreamBody.contents as Array<{
		role: string;
		parts: Array<Record<string, unknown>>;
	}>;
	expect(contents.map((content) => content.role)).toEqual(["user", "model", "user"]);
	expect(contents[1].parts).toEqual([
		{ text: "Checking the weather." },
		{
			functionCall: {
				name: "get_weather",
				args: { city: "Paris" },
				id: UPSTREAM_CALL_ID,
			},
			thoughtSignature: SIG_A,
		},
	]);
	expect(contents[2].parts).toEqual([
		{
			functionResponse: {
				name: "get_weather",
				id: UPSTREAM_CALL_ID,
				response: { content: "15C" },
			},
		},
	]);
	// the real signature is there, the dummy never shows up
	expect(JSON.stringify(upstreamBody)).not.toContain(GEMINI_DUMMY_THOUGHT_SIGNATURE);
}

describe("anthropic-proxy route: thought-signature loop end to end (design D13)", () => {
	it("non-stream: the carrier thinking block of request 1 carries the upstream signature into request 2, with the upstream id on functionCall and functionResponse", async () => {
		const fetchMock = vi.fn(async () => jsonResponse(GEMINI_TOOL_JSON));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();

		// request 1 — the model calls the tool
		const first = await postMessages(env, ANTHROPIC_FIRST_STEP, mockCtx.ctx);
		expect(first.status).toBe(200);
		const firstBody = (await first.json()) as Record<string, unknown>;
		const content = firstBody.content as Array<Record<string, unknown>>;
		// non-stream contract: the carrier is the FIRST content block
		expect(content.map((block) => block.type)).toEqual(["thinking", "text", "tool_use"]);
		const thinking = content[0];
		expect(thinking.type).toBe("thinking");
		expect(String(thinking.signature)).toMatch(/^zgs1\./);
		const toolUse = content[2];
		expect(toolUse).toMatchObject({
			type: "tool_use",
			id: UPSTREAM_CALL_ID,
			name: "get_weather",
			input: { city: "Paris" },
		});
		expect(firstBody.stop_reason).toBe("tool_use");
		// the raw signature travels inside the carrier only
		expect(JSON.stringify(firstBody)).not.toContain(SIG_A);

		// request 2 — the client echoes the assistant content + the tool result
		const second = await postMessages(env, secondStep(content), mockCtx.ctx);
		expect(second.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expectRealSignatureReplay(fetchCall(fetchMock, 1).body);

		// the usage seam survives a request carrying a replayed signature
		await mockCtx.awaitTasks();
		const inserts = usageInserts(runs);
		expect(inserts).toHaveLength(2);
		expect(inserts[0].args[6]).toBe(106);
		expect(inserts[1].args[6]).toBe(106);
		expect(inserts[1].args[6]).toBeGreaterThan(0);
		expect(inserts[1].args[7]).toBe(8);
	});

	it("stream: the signature_delta carrier of request 1 (the LAST content block) carries the upstream signature into request 2", async () => {
		const fetchMock = vi.fn(async () => sseResponse(GEMINI_TOOL_SSE));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel()]);
		const mockCtx = makeMockCtx();

		// request 1 — streamed
		const first = await postMessages(env, { ...ANTHROPIC_FIRST_STEP, stream: true }, mockCtx.ctx);
		expect(first.status).toBe(200);
		const firstText = await first.text();
		const firstEvents = parseSseData(firstText);
		expect(firstEvents.at(-1)?.type).toBe("message_stop");
		expect(
			firstEvents.find((event) => event.type === "message_delta")?.delta,
		).toEqual({ stop_reason: "tool_use" });
		const content = reassembleAssistantContent(firstText);
		// stream contract: the carrier is the LAST content block
		expect(content.map((block) => block.type)).toEqual(["text", "tool_use", "thinking"]);
		expect(content[0]).toEqual({ type: "text", text: "Checking the weather." });
		expect(content[1]).toEqual({
			type: "tool_use",
			id: UPSTREAM_CALL_ID,
			name: "get_weather",
			input: { city: "Paris" },
		});
		expect(String(content[2].signature)).toMatch(/^zgs1\./);
		expect(firstText).not.toContain(SIG_A);
		expect(firstText).not.toContain("[DONE]");

		// request 2 — streamed as well, built from the reassembled content
		const second = await postMessages(env, secondStep(content, true), mockCtx.ctx);
		expect(second.status).toBe(200);
		const secondText = await second.text();
		expect(parseSseData(secondText).at(-1)?.type).toBe("message_stop");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchCall(fetchMock, 1).target).toBe(
			`${GEMINI_BASE}/models/test-model:streamGenerateContent?alt=sse`,
		);
		expectRealSignatureReplay(fetchCall(fetchMock, 1).body);

		await mockCtx.awaitTasks();
		const inserts = usageInserts(runs);
		expect(inserts).toHaveLength(2);
		expect(inserts[0].args[6]).toBe(106);
		expect(inserts[1].args[6]).toBe(106);
		expect(inserts[1].args[6]).toBeGreaterThan(0);
		expect(inserts[1].args[7]).toBe(8);
	});
});
