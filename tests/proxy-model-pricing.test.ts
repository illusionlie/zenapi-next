import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicApp from "../apps/worker/src/routes/anthropic-proxy";
import proxyApp from "../apps/worker/src/routes/proxy";
import { resetChannelCooldownsForTest } from "../apps/worker/src/services/channel-cooldown";
import type { ChannelRecord } from "../apps/worker/src/services/channels";
import { resetKeyCooldownsForTest } from "../apps/worker/src/services/key-cooldown";
import {
	CACHE_READ_RATIO_KEY,
	CACHE_WRITE_RATIO_KEY,
	MODEL_DEFAULT_PRICES_KEY,
} from "../apps/worker/src/services/settings";

const REAL_MODEL = "real-model";
const ALIAS = "friendly-model";
const PROMPT_TOKENS = 1_000_000;
const COMPLETION_TOKENS = 500_000;
const CACHE_READ_TOKENS = 200_000;
const CACHE_WRITE_TOKENS = 100_000;

type Protocol = "openai" | "anthropic";
type DefaultPrices = Record<
	string,
	{
		input_price: number;
		output_price: number;
		cache_read_price?: number;
		cache_write_price?: number;
	}
>;

type PricingCase = {
	name: string;
	channelModels: Array<Record<string, unknown>>;
	defaultPrices: DefaultPrices;
	alias?: boolean;
	cache?: boolean;
	expectedCost: number;
};

const PRICING_CASES: PricingCase[] = [
	{
		name: "uses the model default price when the channel has no override",
		channelModels: [{ id: REAL_MODEL }],
		defaultPrices: { [REAL_MODEL]: { input_price: 2, output_price: 8 } },
		expectedCost: 6,
	},
	{
		name: "merges a partial channel override over the model default field by field",
		channelModels: [{ id: REAL_MODEL, input_price: 3 }],
		defaultPrices: { [REAL_MODEL]: { input_price: 2, output_price: 8 } },
		expectedCost: 7,
	},
	{
		name: "uses channel cache overrides before default absolute cache prices and global ratios",
		channelModels: [
			{
				id: REAL_MODEL,
				input_price: 3,
				output_price: 10,
				cache_write_price: 4,
			},
		],
		defaultPrices: {
			[REAL_MODEL]: {
				input_price: 2,
				output_price: 8,
				cache_read_price: 0.25,
				cache_write_price: 2.5,
			},
		},
		cache: true,
		// 700k non-cached input × 3 + 200k cache read × 0.25
		// + 100k cache write × 4 + 500k output × 10.
		expectedCost: 7.55,
	},
	{
		name: "falls back to global cache ratios when neither layer has an absolute cache price",
		channelModels: [{ id: REAL_MODEL }],
		defaultPrices: { [REAL_MODEL]: { input_price: 2, output_price: 8 } },
		cache: true,
		// readRatio=0.1 -> 0.2; writeRatio=10 -> 20.
		expectedCost: 7.44,
	},
	{
		name: "prices an alias request by the selected channel's real model ID",
		channelModels: [{ id: REAL_MODEL }],
		defaultPrices: {
			[REAL_MODEL]: { input_price: 2, output_price: 8 },
			[ALIAS]: { input_price: 100, output_price: 100 },
		},
		alias: true,
		expectedCost: 6,
	},
	{
		name: "keeps cost at zero for an unpriced model",
		channelModels: [{ id: REAL_MODEL }],
		defaultPrices: {},
		expectedCost: 0,
	},
];

const tokenRow = {
	id: "tok1",
	name: "test-token",
	quota_total: null,
	quota_used: 0,
	status: "active",
	allowed_channels: null,
	allowed_models: null,
	expires_at: null,
	rpm_limit: 0,
	user_id: null,
};

type RunRow = { sql: string; args: unknown[] };

function makeDb(options: {
	channels: ChannelRecord[];
	defaultPrices: DefaultPrices;
	alias: boolean;
}) {
	const runs: RunRow[] = [];
	const queries: RunRow[] = [];
	const settingsRows = [
		{
			key: MODEL_DEFAULT_PRICES_KEY,
			value: JSON.stringify(options.defaultPrices),
		},
		{ key: CACHE_READ_RATIO_KEY, value: "0.1" },
		{ key: CACHE_WRITE_RATIO_KEY, value: "10" },
	];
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
					queries.push({ sql, args: stmt.boundArgs });
					if (sql.includes("FROM channel_model_aliases")) {
						if (sql.includes("WHERE alias = ?") && options.alias) {
							return {
								results: [
									{
										channel_id: "ch1",
										model_id: REAL_MODEL,
										alias_only: 1,
									},
								],
							};
						}
						return { results: [] };
					}
					if (sql.includes("FROM channels")) {
						return { results: options.channels };
					}
					if (sql.includes("FROM settings")) {
						return { results: settingsRows };
					}
					return { results: [] };
				},
				first: async () => {
					if (sql.includes("FROM tokens")) return tokenRow;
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
			for (const statement of stmts) {
				runs.push({ sql: statement.sql, args: statement.boundArgs });
			}
			return stmts.map(() => ({}));
		},
	};
	return { db, runs, queries };
}

type RequestEnv = Parameters<typeof proxyApp.request>[2];
type RequestCtx = Parameters<typeof proxyApp.request>[3];

function makeMockCtx(): { ctx: RequestCtx; awaitTasks: () => Promise<void> } {
	const tasks: Promise<unknown>[] = [];
	return {
		ctx: {
			waitUntil: (promise: Promise<unknown>) => {
				tasks.push(promise);
			},
			passThroughOnException: () => {},
		} as RequestCtx,
		awaitTasks: async () => {
			await Promise.allSettled(tasks);
		},
	};
}

function makeChannel(
	protocol: Protocol,
	models: Array<Record<string, unknown>>,
): ChannelRecord {
	return {
		id: "ch1",
		name: "test-channel",
		base_url:
			protocol === "anthropic"
				? "https://upstream.example"
				: "https://upstream.example/v1",
		api_key: "sk-channel",
		weight: 1,
		status: "active",
		api_format: protocol,
		api_formats: JSON.stringify([protocol]),
		models_json: JSON.stringify(models),
	};
}

function upstreamResponse(protocol: Protocol, cache: boolean): Response {
	const body =
		protocol === "openai"
			? {
					id: "chatcmpl-1",
					object: "chat.completion",
					created: 1730000000,
					model: REAL_MODEL,
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "Hello!" },
							finish_reason: "stop",
						},
					],
					usage: {
						prompt_tokens: PROMPT_TOKENS,
						completion_tokens: COMPLETION_TOKENS,
						total_tokens: PROMPT_TOKENS + COMPLETION_TOKENS,
						...(cache
							? {
									prompt_tokens_details: {
										cached_tokens: CACHE_READ_TOKENS,
									},
									cache_creation_input_tokens: CACHE_WRITE_TOKENS,
								}
							: {}),
					},
				}
			: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: REAL_MODEL,
					content: [{ type: "text", text: "Hello!" }],
					stop_reason: "end_turn",
					stop_sequence: null,
					usage: {
						input_tokens: cache
							? PROMPT_TOKENS - CACHE_READ_TOKENS - CACHE_WRITE_TOKENS
							: PROMPT_TOKENS,
						output_tokens: COMPLETION_TOKENS,
						...(cache
							? {
									cache_read_input_tokens: CACHE_READ_TOKENS,
									cache_creation_input_tokens: CACHE_WRITE_TOKENS,
								}
							: {}),
					},
				};
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

async function runPricingCase(protocol: Protocol, testCase: PricingCase) {
	const fetchMock = vi.fn(async () =>
		upstreamResponse(protocol, testCase.cache === true),
	);
	vi.stubGlobal("fetch", fetchMock);

	const { db, runs, queries } = makeDb({
		channels: [makeChannel(protocol, testCase.channelModels)],
		defaultPrices: testCase.defaultPrices,
		alias: testCase.alias === true,
	});
	const env = {
		DB: db,
		PROXY_RETRY_ROUNDS: "1",
		PROXY_RETRY_DELAY_MS: "0",
	} as unknown as RequestEnv;
	const mockCtx = makeMockCtx();
	const requestedModel = testCase.alias ? ALIAS : REAL_MODEL;
	const app = protocol === "openai" ? proxyApp : anthropicApp;
	const path =
		protocol === "openai" ? "/v1/chat/completions" : "/messages";
	const payload =
		protocol === "openai"
			? {
					model: requestedModel,
					messages: [{ role: "user", content: "hi" }],
				}
			: {
					model: requestedModel,
					max_tokens: 16,
					messages: [{ role: "user", content: "hi" }],
				};

	const response = await app.request(
		path,
		{
			method: "POST",
			headers: {
				authorization: "Bearer test-token",
				"content-type": "application/json",
			},
			body: JSON.stringify(payload),
		},
		env,
		mockCtx.ctx,
	);
	expect(response.status).toBe(200);
	await response.json();
	await mockCtx.awaitTasks();

	expect(fetchMock).toHaveBeenCalledTimes(1);
	const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
	const upstreamBody = JSON.parse(String(init.body)) as Record<string, unknown>;
	expect(upstreamBody.model).toBe(REAL_MODEL);

	const usageInsert = runs.find((run) =>
		run.sql.includes("INSERT INTO usage_logs"),
	);
	expect(usageInsert).toBeDefined();
	const args = usageInsert?.args ?? [];
	expect(args[3]).toBe(requestedModel);
	expect(args[6]).toBe(PROMPT_TOKENS);
	expect(args[7]).toBe(COMPLETION_TOKENS);
	expect(args[8]).toBe(testCase.cache ? CACHE_READ_TOKENS : null);
	expect(args[9]).toBe(testCase.cache ? CACHE_WRITE_TOKENS : null);
	expect(args[10]).toBeCloseTo(testCase.expectedCost, 10);

	const settingsReads = queries.filter(
		(query) =>
			query.sql.includes("FROM settings") && query.sql.includes("SELECT"),
	);
	expect(settingsReads).toHaveLength(1);
	expect(settingsReads[0]?.args).toContain(MODEL_DEFAULT_PRICES_KEY);
}

beforeEach(() => {
	resetChannelCooldownsForTest();
	resetKeyCooldownsForTest();
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe.each<Protocol>(["openai", "anthropic"])(
	"%s proxy model-level pricing",
	(protocol) => {
		it.each(PRICING_CASES)("$name", async (testCase) => {
			await runPricingCase(protocol, testCase);
		});
	},
);
