import { describe, expect, it } from "vitest";
import type { D1Database } from "@cloudflare/workers-types";
import modelsApp from "../apps/worker/src/routes/models";
import publicApp from "../apps/worker/src/routes/public";
import userApi from "../apps/worker/src/routes/user-api";

type RequestEnv = Parameters<typeof modelsApp.request>[2];

type ChannelJson = {
	id: string;
	name: string;
	input_price: number | null;
	output_price: number | null;
	cache_read_price: number | null;
	cache_write_price: number | null;
};

type PublicModel = {
	id: string;
	channels: ChannelJson[];
};

type AdminModel = PublicModel & {
	real_model_id: string | null;
	default_price: {
		input_price: number;
		output_price: number;
		cache_read_price?: number;
		cache_write_price?: number;
	} | null;
	channels: Array<
		ChannelJson & {
			price_source: "override" | "default" | "none";
			override_fields: string[];
			avg_latency_ms: number | null;
		}
	>;
	total_requests: number;
	total_tokens: number;
	total_cost: number;
	avg_latency_ms: number | null;
	daily: Array<{ day: string; requests: number; tokens: number }>;
};

const DEFAULT_PRICES_RAW = JSON.stringify({
	"real-a": {
		input_price: 1,
		output_price: 2,
		cache_read_price: 0.1,
		cache_write_price: 1.25,
	},
});

function makeDb() {
	const channels = [
		{
			id: "ch-b",
			name: "Channel B",
			models_json: JSON.stringify([
				{ id: "real-a", input_price: 3 },
				{ id: "alias-a", input_price: 99, output_price: 99 },
			]),
		},
		{
			id: "ch-a",
			name: "Channel A",
			models_json: JSON.stringify([{ id: "real-a" }]),
		},
		{
			id: "ch-c",
			name: "Channel C",
			models_json: JSON.stringify([{ id: "unpriced" }]),
		},
	];
	const aliases = [
		{
			channel_id: "ch-a",
			model_id: "real-a",
			alias: "alias-a",
			alias_only: 1,
		},
		{
			channel_id: "ch-b",
			model_id: "real-a",
			alias: "alias-a",
			alias_only: 1,
		},
	];
	const user = {
		id: "user-1",
		email: "user@example.com",
		name: "User",
		role: "user",
		balance: 10,
		status: "active",
		allowed_models: JSON.stringify(["alias-a"]),
	};

	const db = {
		prepare(sql: string) {
			const statement = {
				bind: (..._args: unknown[]) => statement,
				first: async () => {
					if (sql.includes("FROM user_sessions")) {
						return {
							id: "session-1",
							user_id: user.id,
							expires_at: new Date(Date.now() + 3_600_000).toISOString(),
						};
					}
					if (sql.includes("FROM users")) {
						return user;
					}
					if (sql.includes("SELECT value FROM settings")) {
						return { value: DEFAULT_PRICES_RAW };
					}
					return null;
				},
				all: async () => {
					if (sql.includes("FROM channels")) {
						return { results: channels };
					}
					if (sql.includes("FROM channel_model_aliases")) {
						return { results: aliases };
					}
					if (sql.includes("FROM usage_stats_daily")) {
						if (sql.includes("stat_date AS day")) {
							return {
								results: [
									{
										model: "real-a",
										day: "2026-12-03",
										requests: 2,
										tokens: 20,
									},
								],
							};
						}
						if (sql.includes("channel_id") && sql.includes("latency_ms_sum")) {
							return {
								results: [
									{
										model: "real-a",
										channel_id: "ch-b",
										requests: 2,
										latency_sum: 30,
									},
								],
							};
						}
						return {
							results: [
								{
									model: "real-a",
									total_requests: 2,
									total_tokens: 20,
									total_cost: 0.5,
									latency_sum: 30,
								},
							],
						};
					}
					return { results: [] };
				},
				run: async () => ({}),
			};
			return statement;
		},
		batch: async () => [],
	};

	return db as unknown as D1Database;
}

function requestEnv(): RequestEnv {
	return { DB: makeDb() } as unknown as RequestEnv;
}

function expectPublicChannelShape(channel: ChannelJson): void {
	expect(Object.keys(channel).sort()).toEqual([
		"cache_read_price",
		"cache_write_price",
		"id",
		"input_price",
		"name",
		"output_price",
	]);
}

describe("model catalog route projections", () => {
	it("GET /api/models keeps usage/latency/daily and adds deterministic default/effective prices", async () => {
		const response = await modelsApp.request("/", { method: "GET" }, requestEnv());
		expect(response.status).toBe(200);
		const body = (await response.json()) as { models: AdminModel[] };

		expect(body.models.map((model) => model.id)).toEqual(["alias-a", "unpriced"]);
		const alias = body.models[0];
		expect(alias.real_model_id).toBe("real-a");
		expect(alias.default_price).toEqual({
			input_price: 1,
			output_price: 2,
			cache_read_price: 0.1,
			cache_write_price: 1.25,
		});
		expect(alias.channels).toEqual([
			{
				id: "ch-a",
				name: "Channel A",
				input_price: 1,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
				price_source: "default",
				override_fields: [],
				avg_latency_ms: null,
			},
			{
				id: "ch-b",
				name: "Channel B",
				input_price: 3,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
				price_source: "override",
				override_fields: ["input_price"],
				avg_latency_ms: 15,
			},
		]);
		expect(alias).toMatchObject({
			total_requests: 2,
			total_tokens: 20,
			total_cost: 0.5,
			avg_latency_ms: 15,
			daily: [{ day: "2026-12-03", requests: 2, tokens: 20 }],
		});

		const unpriced = body.models[1];
		expect(unpriced.real_model_id).toBeNull();
		expect(unpriced.default_price).toBeNull();
		expect(unpriced.channels[0]).toMatchObject({
			id: "ch-c",
			input_price: null,
			output_price: null,
			price_source: "none",
			override_fields: [],
		});
	});

	it("GET /api/public/models returns effective prices without changing the response shape", async () => {
		const response = await publicApp.request(
			"/models",
			{ method: "GET" },
			requestEnv(),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { models: PublicModel[] };

		expect(body.models.map((model) => model.id)).toEqual(["alias-a", "unpriced"]);
		const alias = body.models[0];
		expect(Object.keys(alias).sort()).toEqual(["channels", "id"]);
		expect(alias.channels.map((channel) => channel.id)).toEqual(["ch-a", "ch-b"]);
		expect(alias.channels[0]).toEqual({
			id: "ch-a",
			name: "Channel A",
			input_price: 1,
			output_price: 2,
			cache_read_price: 0.1,
			cache_write_price: 1.25,
		});
		expect(alias.channels[1]).toEqual({
			id: "ch-b",
			name: "Channel B",
			input_price: 3,
			output_price: 2,
			cache_read_price: 0.1,
			cache_write_price: 1.25,
		});
		for (const channel of alias.channels) {
			expectPublicChannelShape(channel);
		}
	});

	it("GET /api/u/models keeps the user allowlist and returns effective prices in the original shape", async () => {
		const response = await userApi.request(
			"/models",
			{
				method: "GET",
				headers: { authorization: "Bearer test-token" },
			},
			requestEnv(),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { models: PublicModel[] };

		expect(body.models.map((model) => model.id)).toEqual(["alias-a"]);
		const alias = body.models[0];
		expect(Object.keys(alias).sort()).toEqual(["channels", "id"]);
		expect(alias.channels.map((channel) => channel.id)).toEqual(["ch-a", "ch-b"]);
		expect(alias.channels[1]).toMatchObject({
			id: "ch-b",
			input_price: 3,
			output_price: 2,
			cache_read_price: 0.1,
			cache_write_price: 1.25,
		});
		for (const channel of alias.channels) {
			expectPublicChannelShape(channel);
		}
	});
});
