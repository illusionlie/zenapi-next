import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicApp from "../apps/worker/src/routes/anthropic-proxy";
import {
	recordChannelFailure,
	resetChannelCooldownsForTest,
} from "../apps/worker/src/services/channel-cooldown";
import type { ChannelRecord } from "../apps/worker/src/services/channels";
import { anthropicToGeminiRequest } from "../apps/worker/src/services/format-converter";

function makeChannel(overrides: Partial<ChannelRecord> = {}): ChannelRecord {
	return {
		id: "ch1",
		name: "test-channel",
		base_url: "https://upstream.example/v1",
		api_key: "sk-channel",
		weight: 1,
		status: "active",
		api_format: "openai",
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

/**
 * Minimal D1 mock covering the queries the count_tokens handler hits:
 * tokens (tokenAuth), channels, channel_model_aliases, settings, plus
 * run()/batch() capture for the zero-cost assertion (no usage/quota writes).
 */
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
					// settings / others: empty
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
				batch: async (stmts: Array<{ sql: string; boundArgs: unknown[] }>) => {
					for (const s of stmts) runs.push({ sql: s.sql, args: s.boundArgs });
					return stmts.map(() => ({}));
				},
			};
			return stmt;
		},
	};
	return { db, runs };
}

type RequestEnv = Parameters<typeof anthropicApp.request>[2];

function makeEnv(
	channels: unknown[],
	options: {
		token?: Record<string, unknown> | null;
		channelAliasHits?: Array<Record<string, unknown>>;
	} = {},
): { env: RequestEnv; runs: Array<{ sql: string; args: unknown[] }> } {
	const { db, runs } = makeDb({
		channels,
		token: options.token,
		channelAliasHits: options.channelAliasHits,
	});
	return { env: { DB: db } as unknown as RequestEnv, runs };
}

function jsonResponse(body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function countTokensBody(model: string): string {
	return JSON.stringify({
		model,
		messages: [{ role: "user", content: "hi" }],
	});
}

async function postCountTokens(
	env: RequestEnv,
	body: string,
	headers: Record<string, string> = {},
): Promise<Response> {
	return anthropicApp.request("/messages/count_tokens", {
		method: "POST",
		headers: {
			authorization: "Bearer test-token",
			"content-type": "application/json",
			...headers,
		},
		body,
	}, env);
}

describe("POST /anthropic/v1/messages/count_tokens", () => {
	beforeEach(() => {
		resetChannelCooldownsForTest();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("401 without a bearer token", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel({ api_format: "anthropic" })]);
		const res = await anthropicApp.request("/messages/count_tokens", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: countTokensBody("test-model"),
		}, env);
		expect(res.status).toBe(401);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.code).toBe("token_required");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("403 model_not_allowed when the model is outside the token allowlist", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel({ api_format: "anthropic" })], {
			token: { ...tokenRow, allowed_models: JSON.stringify(["gpt-4o"]) },
		});
		const res = await postCountTokens(env, countTokensBody("claude-sonnet-4-6"));
		expect(res.status).toBe(403);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.code).toBe("model_not_allowed");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("404 model_not_found when no channel serves the model", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel({ api_format: "anthropic" })]);
		const res = await postCountTokens(env, countTokensBody("unknown-model"));
		expect(res.status).toBe(404);
		const body = (await res.json()) as Record<string, unknown>;
		// Wire shape mirrors /messages: message slot carries the code string
		expect(body.error).toBe("model_not_found");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("responses-only channel: local estimate 200, zero upstream fetches (AC6 — non-anthropic target never probes)", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel({ api_format: "responses" })]);
		const body = countTokensBody("test-model");
		const res = await postCountTokens(env, body);
		expect(res.status).toBe(200);
		const parsed = (await res.json()) as { input_tokens: number };
		expect(parsed.input_tokens).toBe(
			Math.max(1, Math.ceil(body.length / 4)),
		);
		// The routing matrix now selects "responses" as the target format, but
		// count_tokens only probes anthropic-target channels — this candidate
		// falls out of the probe pool and degrades to the local estimate.
		expect(fetchMock).not.toHaveBeenCalled();
		// Zero-cost discipline: no usage INSERT, no quota/balance UPDATE
		expect(runs).toEqual([]);
	});

	it("anthropic channel: passes through to {base}/v1/messages/count_tokens and returns the upstream count untouched", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ input_tokens: 123 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel({ api_format: "anthropic" })]);
		const body = countTokensBody("test-model");
		const res = await postCountTokens(env, body);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ input_tokens: 123 });

		// Single deterministic attempt (exactly one anthropic-target channel in
		// the pool — weighted shuffle cannot change the outcome).
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [target, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		// normalizeBaseUrl strips the stored /v1 suffix, endpoint path appends
		expect(target).toBe("https://upstream.example/v1/messages/count_tokens");
		const headers = init.headers as Headers;
		expect(headers.get("x-api-key")).toBe("sk-channel");
		expect(headers.get("authorization")).toBeNull();
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.get("anthropic-version")).toBe("2023-06-01");
		// Request body forwarded byte-for-byte (no conversion, no rewrite)
		expect(init.body).toBe(body);

		// Zero-cost discipline: no usage INSERT, no quota/balance UPDATE
		expect(runs).toEqual([]);
	});

	it("forwards caller anthropic-version override and anthropic-beta header", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ input_tokens: 5 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel({ api_format: "anthropic" })]);
		const res = await postCountTokens(env, countTokensBody("test-model"), {
			"anthropic-version": "2023-01-01",
			"anthropic-beta": "context-1m-2025-08-07",
		});
		expect(res.status).toBe(200);
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		const headers = init.headers as Headers;
		expect(headers.get("anthropic-version")).toBe("2023-01-01");
		expect(headers.get("anthropic-beta")).toBe("context-1m-2025-08-07");
	});

	it("upstream 5xx: degrades to the local estimate, exactly one attempt, still 200", async () => {
		const fetchMock = vi.fn(async () => new Response("boom", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel({ api_format: "anthropic" })]);
		const body = countTokensBody("test-model");
		const res = await postCountTokens(env, body);
		expect(res.status).toBe(200);
		const parsed = (await res.json()) as { input_tokens: number };
		expect(parsed.input_tokens).toBe(Math.max(1, Math.ceil(body.length / 4)));
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("upstream network error: degrades to the local estimate, still 200", async () => {
		const fetchMock = vi.fn(async () => {
			throw new Error("network down");
		});
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel({ api_format: "anthropic" })]);
		const body = countTokensBody("test-model");
		const res = await postCountTokens(env, body);
		expect(res.status).toBe(200);
		const parsed = (await res.json()) as { input_tokens: number };
		expect(parsed.input_tokens).toBe(Math.max(1, Math.ceil(body.length / 4)));
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("openai channel: no upstream request, 200 with the coarse local estimate", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([makeChannel({ api_format: "openai" })]);
		const body = countTokensBody("test-model");
		const res = await postCountTokens(env, body);
		expect(res.status).toBe(200);
		const parsed = (await res.json()) as { input_tokens: number };
		expect(Number.isInteger(parsed.input_tokens)).toBe(true);
		expect(parsed.input_tokens).toBeGreaterThan(0);
		expect(parsed.input_tokens).toBe(Math.max(1, Math.ceil(body.length / 4)));
		expect(fetchMock).not.toHaveBeenCalled();
		expect(runs).toEqual([]);
	});

	it("mixed pool (openai + anthropic): probes only the anthropic-target channel", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ input_tokens: 9 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			makeChannel({ id: "ch-openai", name: "openai-channel" }),
			makeChannel({
				id: "ch-anthropic",
				name: "anthropic-channel",
				base_url: "https://anthropic-upstream.example",
				api_format: "anthropic",
			}),
		]);
		const res = await postCountTokens(env, countTokensBody("test-model"));
		expect(res.status).toBe(200);
		// Exactly one anthropic-target candidate → deterministic single probe
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [target] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(
			"https://anthropic-upstream.example/v1/messages/count_tokens",
		);
	});

	it("per-channel alias: candidate inclusion and forwarded model use the alias-resolved id", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ input_tokens: 7 }));
		vi.stubGlobal("fetch", fetchMock);
		// models_json only holds the real id — the requested alias must drive
		// channel inclusion via channel_model_aliases, not native support.
		const { env } = makeEnv(
			[
				makeChannel({
					api_format: "anthropic",
					models_json: JSON.stringify([{ id: "claude-opus-4-6" }]),
				}),
			],
			{
				channelAliasHits: [
					{ channel_id: "ch1", model_id: "claude-opus-4-6", alias_only: 0 },
				],
			},
		);
		const res = await postCountTokens(env, countTokensBody("claude-opus-4.6"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ input_tokens: 7 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		const upstreamBody = JSON.parse(String(init.body)) as Record<
			string,
			unknown
		>;
		expect(upstreamBody.model).toBe("claude-opus-4-6");
	});

	it("channel/model routing syntax: forwarded body carries the stripped model name", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ input_tokens: 3 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([makeChannel({ api_format: "anthropic" })]);
		const res = await postCountTokens(
			env,
			countTokensBody("test-channel/test-model"),
		);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		const upstreamBody = JSON.parse(String(init.body)) as Record<
			string,
			unknown
		>;
		expect(upstreamBody.model).toBe("test-model");
	});

	// --- gemini target passthrough (task 11-06-gemini-outbound-format, design D9) ---
	//
	// The gemini pool is consulted ONLY when the anthropic-target pool is empty;
	// one weighted pick, one `{base}/models/{model}:countTokens` probe. `{base}`
	// already holds the version path, so the URL must never carry a second one.

	const GEMINI_BASE = "https://generativelanguage.example/v1beta";

	function geminiChannel(overrides: Partial<ChannelRecord> = {}): ChannelRecord {
		return makeChannel({ base_url: GEMINI_BASE, api_format: "gemini", ...overrides });
	}

	/** An anthropic body with a system prompt and a tool — both count tokens. */
	function richCountBody(model: string): string {
		return JSON.stringify({
			model,
			system: "Be nice",
			messages: [{ role: "user", content: "hi" }],
			tools: [
				{
					name: "get_weather",
					description: "Weather by city",
					input_schema: { type: "object", properties: { city: { type: "string" } } },
				},
			],
			max_tokens: 256,
		});
	}

	it("gemini channel: one POST {base}/models/{model}:countTokens with x-goog-api-key; totalTokens → { input_tokens }; zero writes", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ totalTokens: 321 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([geminiChannel()]);
		const body = richCountBody("test-model");
		const res = await postCountTokens(env, body);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ input_tokens: 321 });

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [target, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		// {base} already holds the version path — never a second /v1beta
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:countTokens`);
		expect(target.match(/v1beta/g)).toHaveLength(1);
		const headers = init.headers as Headers;
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
		// gemini credential only: none of the anthropic headers
		expect(headers.get("authorization")).toBeNull();
		expect(headers.get("x-api-key")).toBeNull();
		expect(headers.get("anthropic-version")).toBeNull();

		// generateContentRequest form (systemInstruction and tools included —
		// they consume input tokens), no generationConfig / toolConfig
		const expected = anthropicToGeminiRequest(
			JSON.parse(body) as Parameters<typeof anthropicToGeminiRequest>[0],
		);
		expect(JSON.parse(String(init.body))).toEqual({
			generateContentRequest: {
				model: "models/test-model",
				contents: expected.contents,
				systemInstruction: expected.systemInstruction,
				tools: expected.tools,
			},
		});
		// String form: an object receiver would make `not.toContain` vacuous
		const sentBody = String(init.body);
		expect(sentBody).not.toContain("generationConfig");
		expect(sentBody).not.toContain("toolConfig");

		// Zero-cost discipline: no usage INSERT, no quota/balance UPDATE
		expect(runs).toEqual([]);
	});

	it("gemini channel, minimal body: generateContentRequest carries only model + contents", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ totalTokens: 12 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([geminiChannel()]);
		const res = await postCountTokens(env, countTokensBody("test-model"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ input_tokens: 12 });
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(JSON.parse(String(init.body))).toEqual({
			generateContentRequest: {
				model: "models/test-model",
				contents: [{ role: "user", parts: [{ text: "hi" }] }],
			},
		});
	});

	it("gemini channel: custom / disguise headers from the header policy still apply", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ totalTokens: 1 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			geminiChannel({
				custom_headers_json: JSON.stringify({ "x-custom": "literal" }),
				disguise_headers_json: JSON.stringify({ "x-disguise": "d1" }),
			}),
		]);
		await postCountTokens(env, countTokensBody("test-model"));
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		const headers = init.headers as Headers;
		expect(headers.get("x-custom")).toBe("literal");
		expect(headers.get("x-disguise")).toBe("d1");
		expect(headers.get("x-goog-api-key")).toBe("sk-channel");
	});

	it("gemini channel: per-channel alias → URL segment and generateContentRequest.model use the alias-resolved id", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ totalTokens: 7 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv(
			[
				geminiChannel({
					models_json: JSON.stringify([{ id: "real-upstream-model" }]),
				}),
			],
			{
				channelAliasHits: [
					{ channel_id: "ch1", model_id: "real-upstream-model", alias_only: 0 },
				],
			},
		);
		const res = await postCountTokens(env, countTokensBody("friendly-name"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ input_tokens: 7 });
		const [target, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(`${GEMINI_BASE}/models/real-upstream-model:countTokens`);
		expect(
			(JSON.parse(String(init.body)) as { generateContentRequest: { model: string } })
				.generateContentRequest.model,
		).toBe("models/real-upstream-model");
	});

	it("gemini channel: channel/model routing syntax → URL segment and generateContentRequest.model carry the stripped name", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ totalTokens: 3 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([geminiChannel()]);
		const res = await postCountTokens(env, countTokensBody("test-channel/test-model"));
		expect(res.status).toBe(200);
		const [target, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:countTokens`);
		expect(
			(JSON.parse(String(init.body)) as { generateContentRequest: { model: string } })
				.generateContentRequest.model,
		).toBe("models/test-model");
	});

	it("gemini channel: the model path segment is percent-encoded", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ totalTokens: 3 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			geminiChannel({ models_json: JSON.stringify([{ id: "gemini/pro 2.5" }]) }),
		]);
		const res = await postCountTokens(env, countTokensBody("gemini/pro 2.5"));
		expect(res.status).toBe(200);
		const [target] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(`${GEMINI_BASE}/models/gemini%2Fpro%202.5:countTokens`);
	});

	it("gemini channel upstream non-2xx: degrades to the local estimate, exactly one attempt, still 200", async () => {
		const fetchMock = vi.fn(async () => new Response("boom", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([geminiChannel()]);
		const body = richCountBody("test-model");
		const res = await postCountTokens(env, body);
		expect(res.status).toBe(200);
		const parsed = (await res.json()) as { input_tokens: number };
		expect(parsed.input_tokens).toBe(Math.max(1, Math.ceil(body.length / 4)));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(runs).toEqual([]);
	});

	it("gemini channel upstream network error: degrades to the local estimate, still 200", async () => {
		const fetchMock = vi.fn(async () => {
			throw new Error("network down");
		});
		vi.stubGlobal("fetch", fetchMock);
		const { env, runs } = makeEnv([geminiChannel()]);
		const body = countTokensBody("test-model");
		const res = await postCountTokens(env, body);
		expect(res.status).toBe(200);
		const parsed = (await res.json()) as { input_tokens: number };
		expect(parsed.input_tokens).toBe(Math.max(1, Math.ceil(body.length / 4)));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(runs).toEqual([]);
	});

	it("gemini channel malformed 2xx body (non-JSON / missing / non-numeric totalTokens): local estimate, one attempt", async () => {
		for (const upstream of [
			new Response("not json", { status: 200 }),
			jsonResponse({}),
			jsonResponse({ totalTokens: "321" }),
			jsonResponse({ totalTokens: null }),
		]) {
			resetChannelCooldownsForTest();
			const fetchMock = vi.fn(async () => upstream.clone());
			vi.stubGlobal("fetch", fetchMock);
			const { env, runs } = makeEnv([geminiChannel()]);
			const body = countTokensBody("test-model");
			const res = await postCountTokens(env, body);
			expect(res.status).toBe(200);
			const parsed = (await res.json()) as { input_tokens: number };
			expect(parsed.input_tokens).toBe(Math.max(1, Math.ceil(body.length / 4)));
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(runs).toEqual([]);
		}
	});

	// The endpoint's contract is "always 200": before the gemini branch a
	// non-anthropic target never converted the body, so no body could fail it.
	// A structurally malformed body (valid JSON, not an anthropic request)
	// makes anthropicToGeminiRequest throw — that must degrade to the local
	// estimate, not escape the route as a 500.
	it("gemini channel: a structurally malformed inbound body degrades to the local estimate — no upstream call, still 200", async () => {
		const malformed = [
			'{"model":"test-model","messages":[null]}',
			'{"model":"test-model","messages":[{"role":"user","content":5}]}',
			'{"model":"test-model","messages":"x"}',
			'{"model":"test-model","messages":[{"role":"user","content":"hi"}],"tools":"x"}',
			'{"model":"test-model","messages":[{"role":"user","content":"hi"}],"tools":[null]}',
			'{"model":"test-model","system":5,"messages":[{"role":"user","content":"hi"}]}',
		];
		for (const body of malformed) {
			const fetchMock = vi.fn();
			vi.stubGlobal("fetch", fetchMock);
			const { env, runs } = makeEnv([geminiChannel()]);
			const res = await postCountTokens(env, body);
			expect(res.status).toBe(200);
			const parsed = (await res.json()) as { input_tokens: number };
			expect(parsed.input_tokens).toBe(Math.max(1, Math.ceil(body.length / 4)));
			expect(fetchMock).not.toHaveBeenCalled();
			expect(runs).toEqual([]);
		}
	});

	it("gemini channel upstream 401/403 (bad key): local estimate — never retried, never failed over", async () => {
		for (const status of [401, 403, 404]) {
			const fetchMock = vi.fn(
				async () => new Response(JSON.stringify({ error: { code: status } }), { status }),
			);
			vi.stubGlobal("fetch", fetchMock);
			const { env } = makeEnv([geminiChannel(), geminiChannel({ id: "ch2" })]);
			const res = await postCountTokens(env, countTokensBody("test-model"));
			expect(res.status).toBe(200);
			expect((await res.json() as { input_tokens: number }).input_tokens).toBeGreaterThan(0);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		}
	});

	it("mixed pool (anthropic + gemini): the anthropic-target channel still wins — gemini is never probed", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ input_tokens: 9 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			geminiChannel({ id: "ch-gemini", name: "gemini-channel" }),
			makeChannel({
				id: "ch-anthropic",
				name: "anthropic-channel",
				base_url: "https://anthropic-upstream.example",
				api_format: "anthropic",
			}),
		]);
		const res = await postCountTokens(env, countTokensBody("test-model"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ input_tokens: 9 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [target] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(
			"https://anthropic-upstream.example/v1/messages/count_tokens",
		);
	});

	it("mixed pool (openai + gemini): only the gemini-target channel is probed", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ totalTokens: 9 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			makeChannel({ id: "ch-openai", name: "openai-channel" }),
			geminiChannel({ id: "ch-gemini", name: "gemini-channel" }),
		]);
		const res = await postCountTokens(env, countTokensBody("test-model"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ input_tokens: 9 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [target] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe(`${GEMINI_BASE}/models/test-model:countTokens`);
	});

	it("gemini pool honors the cooling filter: a cooling gemini channel is skipped in favor of a fresh one", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ totalTokens: 9 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([
			geminiChannel({
				id: "ch-cooling",
				name: "cooling",
				base_url: "https://cooling.example/v1beta",
			}),
			geminiChannel({
				id: "ch-fresh",
				name: "fresh",
				base_url: "https://fresh.example/v1beta",
			}),
		]);
		// three consecutive failures put ch-cooling into its 60s cooldown window
		recordChannelFailure("ch-cooling");
		recordChannelFailure("ch-cooling");
		recordChannelFailure("ch-cooling");
		const res = await postCountTokens(env, countTokensBody("test-model"));
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [target] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(target).toBe("https://fresh.example/v1beta/models/test-model:countTokens");
	});

	it("gemini pool is fail-open: when every gemini channel is cooling the probe still goes out", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ totalTokens: 9 }));
		vi.stubGlobal("fetch", fetchMock);
		const { env } = makeEnv([geminiChannel()]);
		recordChannelFailure("ch1");
		recordChannelFailure("ch1");
		recordChannelFailure("ch1");
		const res = await postCountTokens(env, countTokensBody("test-model"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ input_tokens: 9 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});
