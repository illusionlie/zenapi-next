import { describe, expect, it } from "vitest";
import type { D1Database } from "@cloudflare/workers-types";
import modelsApp from "../apps/worker/src/routes/models";
import { extractModelPricings } from "../apps/worker/src/services/channel-models";
import {
	MAX_MODEL_DEFAULT_PRICES_ENTRIES,
	MAX_MODEL_ID_LENGTH,
} from "../apps/worker/src/services/model-pricing";
import { MODEL_DEFAULT_PRICES_KEY } from "../apps/worker/src/services/settings";

type RequestEnv = Parameters<typeof modelsApp.request>[2];

type ChannelState = {
	id: string;
	models_json: string | null;
};

type Write = {
	sql: string;
	args: unknown[];
};

function makeDb(
	input: {
		defaultPrices?: string | null;
		channels?: ChannelState[];
		casConflicts?: number;
		concurrentPrices?: Record<string, unknown>;
	} = {},
) {
	const settings = new Map<string, string>();
	if (input.defaultPrices != null) {
		settings.set(MODEL_DEFAULT_PRICES_KEY, input.defaultPrices);
	}
	const channels = new Map(
		(input.channels ?? []).map((channel) => [channel.id, channel]),
	);
	const writes: Write[] = [];
	let casConflicts = input.casConflicts ?? 0;

	const db = {
		prepare(sql: string) {
			const stmt = {
				sql,
				args: [] as unknown[],
				bind: (...args: unknown[]) => {
					stmt.args = args;
					return stmt;
				},
				first: async () => {
					if (sql.includes("SELECT value FROM settings")) {
						const value = settings.get(String(stmt.args[0]));
						return value === undefined ? null : { value };
					}
					if (sql.includes("SELECT models_json FROM channels")) {
						const channel = channels.get(String(stmt.args[0]));
						return channel ? { models_json: channel.models_json } : null;
					}
					return null;
				},
				run: async () => {
					writes.push({ sql, args: [...stmt.args] });
					if (sql.includes("WHERE settings.value IS ?")) {
						if (casConflicts > 0) {
							casConflicts -= 1;
							if (input.concurrentPrices) {
								const raw = settings.get(MODEL_DEFAULT_PRICES_KEY);
								const current = raw
									? (JSON.parse(raw) as Record<string, unknown>)
									: {};
								settings.set(
									MODEL_DEFAULT_PRICES_KEY,
									JSON.stringify({ ...current, ...input.concurrentPrices }),
								);
							}
							return { success: true, meta: { changes: 0 } };
						}
						const key = String(stmt.args[0]);
						const expected = stmt.args[3] as string | null;
						if ((settings.get(key) ?? null) === expected) {
							settings.set(key, String(stmt.args[1]));
							return { success: true, meta: { changes: 1 } };
						}
						return { success: true, meta: { changes: 0 } };
					}
					if (sql.startsWith("INSERT INTO settings")) {
						settings.set(String(stmt.args[0]), String(stmt.args[1]));
					}
					return { success: true, meta: { changes: 1 } };
				},
				all: async () => ({ results: [] }),
			};
			return stmt;
		},
		batch: async (stmts: Array<{ sql: string; args: unknown[] }>) => {
			for (const stmt of stmts) {
				writes.push({ sql: stmt.sql, args: [...stmt.args] });
				if (stmt.sql.startsWith("UPDATE channels")) {
					const channel = channels.get(String(stmt.args[2]));
					if (channel) channel.models_json = String(stmt.args[0]);
				}
			}
			return stmts.map(() => ({ success: true }));
		},
	};

	return {
		db: db as unknown as D1Database,
		settings,
		channels,
		writes,
	};
}

function request(
	db: D1Database,
	path: string,
	method: string,
	body?: unknown,
): Promise<Response> {
	const init: RequestInit = {
		method,
		headers: { "content-type": "application/json" },
	};
	if (body !== undefined) init.body = JSON.stringify(body);
	return modelsApp.request(
		path,
		init,
		{ DB: db } as unknown as RequestEnv,
	);
}

function storedPrices(settings: Map<string, string>): Record<string, unknown> {
	const raw = settings.get(MODEL_DEFAULT_PRICES_KEY);
	return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

describe("model default prices API", () => {
	it("GET returns null when the model has no default price", async () => {
		const { db, writes } = makeDb();
		const response = await request(
			db,
			"/default-prices/gpt-a",
			"GET",
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			model_id: "gpt-a",
			price: null,
		});
		expect(writes).toEqual([]);
	});

	it("GET returns the stored default price", async () => {
		const price = {
			input_price: 1,
			output_price: 2,
			cache_read_price: 0.1,
			cache_write_price: 1.25,
		};
		const { db } = makeDb({
			defaultPrices: JSON.stringify({ "gpt-a": price }),
		});
		const response = await request(
			db,
			"/default-prices/gpt-a",
			"GET",
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			model_id: "gpt-a",
			price,
		});
	});

	it.each(["GET", "PUT", "DELETE"])(
		"%s rejects empty, blank and overlong model IDs before reading or writing",
		async (method) => {
			const original = JSON.stringify({
				"gpt-a": { input_price: 3, output_price: 15 },
			});
			for (const suffix of [
				"",
				"/",
				"/%20",
				`/${"x".repeat(MAX_MODEL_ID_LENGTH + 1)}`,
			]) {
				const { db, settings, writes } = makeDb({ defaultPrices: original });
				const response = await request(
					db,
					`/default-prices${suffix}`,
					method,
					method === "PUT" ? { input_price: 1 } : undefined,
				);

				expect(response.status).toBe(400);
				expect(await response.json()).toEqual({
					error: "invalid_model_id",
					code: "invalid_model_id",
				});
				expect(settings.get(MODEL_DEFAULT_PRICES_KEY)).toBe(original);
				expect(writes).toEqual([]);
			}
		},
	);

	it("PUT fully replaces one model and preserves other models", async () => {
		const other = { input_price: 7, output_price: 9 };
		const { db, settings } = makeDb({
			defaultPrices: JSON.stringify({
				"gpt-a": {
					input_price: 99,
					output_price: 99,
					cache_read_price: 99,
					cache_write_price: 99,
				},
				other,
			}),
		});
		const price = {
			input_price: 3,
			output_price: 15,
			cache_read_price: 0.3,
			cache_write_price: 3.75,
		};
		const response = await request(
			db,
			"/default-prices/gpt-a",
			"PUT",
			price,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, price });
		expect(storedPrices(settings)).toEqual({ "gpt-a": price, other });
	});

	it("PUT succeeds with one null-safe CAS when the snapshot is unchanged", async () => {
		const { db, settings, writes } = makeDb();
		const response = await request(
			db,
			"/default-prices/gpt-a",
			"PUT",
			{ input_price: 1, output_price: 2 },
		);

		expect(response.status).toBe(200);
		const casWrites = writes.filter((write) =>
			write.sql.includes("WHERE settings.value IS ?"),
		);
		expect(casWrites).toHaveLength(1);
		expect(casWrites[0].sql).toContain("ON CONFLICT(key) DO UPDATE");
		expect(casWrites[0].args.slice(0, 2)).toEqual([
			MODEL_DEFAULT_PRICES_KEY,
			'{"gpt-a":{"input_price":1,"output_price":2}}',
		]);
		expect(casWrites[0].args[3]).toBeNull();
		expect(storedPrices(settings)).toEqual({
			"gpt-a": { input_price: 1, output_price: 2 },
		});
	});

	it("PUT retries against the latest snapshot after a CAS conflict", async () => {
		const other = { input_price: 7, output_price: 9 };
		const concurrent = { input_price: 4, output_price: 5 };
		const { db, settings, writes } = makeDb({
			defaultPrices: JSON.stringify({
				"gpt-a": { input_price: 99, output_price: 99 },
				other,
			}),
			casConflicts: 1,
			concurrentPrices: { concurrent },
		});
		const response = await request(
			db,
			"/default-prices/gpt-a",
			"PUT",
			{ input_price: 3, output_price: 15 },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			ok: true,
			price: { input_price: 3, output_price: 15 },
		});
		expect(storedPrices(settings)).toEqual({
			"gpt-a": { input_price: 3, output_price: 15 },
			other,
			concurrent,
		});
		expect(
			writes.filter((write) => write.sql.includes("WHERE settings.value IS ?")),
		).toHaveLength(2);
	});

	it("PUT treats null, undefined and zero as cleared fields", async () => {
		const { db, settings } = makeDb({
			defaultPrices: JSON.stringify({
				"gpt-a": {
					input_price: 3,
					output_price: 15,
					cache_read_price: 0.3,
					cache_write_price: 3.75,
				},
			}),
		});
		const response = await request(
			db,
			"/default-prices/gpt-a",
			"PUT",
			{
				input_price: 5,
				output_price: null,
				cache_read_price: 0,
			},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			ok: true,
			price: { input_price: 5, output_price: 0 },
		});
		expect(storedPrices(settings)).toEqual({
			"gpt-a": { input_price: 5 },
		});
	});

	it("PUT deletes the key when input and output are both empty", async () => {
		const other = { input_price: 7, output_price: 9 };
		const bodies = [
			{},
			{
				input_price: null,
				output_price: 0,
				cache_read_price: null,
				cache_write_price: 0,
			},
			{ cache_read_price: 0.5 },
		];

		for (const body of bodies) {
			const { db, settings } = makeDb({
				defaultPrices: JSON.stringify({
					"gpt-a": { input_price: 3, output_price: 15 },
					other,
				}),
			});
			const response = await request(
				db,
				"/default-prices/gpt-a",
				"PUT",
				body,
			);

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ ok: true, price: null });
			expect(storedPrices(settings)).toEqual({ other });
		}
	});

	it("PUT rejects invalid payloads without writing settings", async () => {
		const original = JSON.stringify({
			"gpt-a": { input_price: 3, output_price: 15 },
		});
		const invalidBodies = [
			{ input_price: -1 },
			{ output_price: "2" },
			{ input_price: 1, cache_read_price: false },
			{ cache_read_price: "0.5" },
			{ cache_write_price: -1 },
			{ input_price: 1, unknown_price: 2 },
			[],
			null,
		];

		for (const body of invalidBodies) {
			const { db, settings, writes } = makeDb({
				defaultPrices: original,
			});
			const response = await request(
				db,
				"/default-prices/gpt-a",
				"PUT",
				body,
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: "invalid_model_default_prices",
				code: "invalid_model_default_prices",
			});
			expect(settings.get(MODEL_DEFAULT_PRICES_KEY)).toBe(original);
			expect(writes).toEqual([]);
		}
	});

	it("PUT rejects non-finite numbers and overlong model IDs", async () => {
		const original = JSON.stringify({
			"gpt-a": { input_price: 3, output_price: 15 },
		});
		const nonFinite = makeDb({ defaultPrices: original });
		const nonFiniteResponse = await modelsApp.request(
			"/default-prices/gpt-a",
			{
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: '{"input_price":1e309}',
			},
			{ DB: nonFinite.db } as unknown as RequestEnv,
		);
		expect(nonFiniteResponse.status).toBe(400);
		expect(nonFinite.settings.get(MODEL_DEFAULT_PRICES_KEY)).toBe(original);

		const overlong = makeDb({ defaultPrices: original });
		const overlongResponse = await request(
			overlong.db,
			`/default-prices/${"x".repeat(MAX_MODEL_ID_LENGTH + 1)}`,
			"PUT",
			{ input_price: 1 },
		);
		expect(overlongResponse.status).toBe(400);
		expect(overlong.settings.get(MODEL_DEFAULT_PRICES_KEY)).toBe(original);
	});

	it("PUT rejects a map that exceeds the entry limit", async () => {
		const existing = Object.fromEntries(
			Array.from({ length: MAX_MODEL_DEFAULT_PRICES_ENTRIES }, (_, index) => [
				`model-${index}`,
				{ input_price: 1, output_price: 2 },
			]),
		);
		const original = JSON.stringify(existing);
		const { db, settings, writes } = makeDb({ defaultPrices: original });
		const response = await request(
			db,
			"/default-prices/new-model",
			"PUT",
			{ input_price: 3, output_price: 15 },
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error: "invalid_model_default_prices",
			code: "invalid_model_default_prices",
		});
		expect(settings.get(MODEL_DEFAULT_PRICES_KEY)).toBe(original);
		expect(writes).toEqual([]);
	});

	it("DELETE removes only the requested model", async () => {
		const other = { input_price: 7, output_price: 9 };
		const { db, settings } = makeDb({
			defaultPrices: JSON.stringify({
				"gpt-a": { input_price: 3, output_price: 15 },
				other,
			}),
		});
		const response = await request(
			db,
			"/default-prices/gpt-a",
			"DELETE",
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(storedPrices(settings)).toEqual({ other });
	});

	it("DELETE retries after a CAS conflict without losing concurrent models", async () => {
		const other = { input_price: 7, output_price: 9 };
		const concurrent = { input_price: 4, output_price: 5 };
		const { db, settings, writes } = makeDb({
			defaultPrices: JSON.stringify({
				"gpt-a": { input_price: 3, output_price: 15 },
				other,
			}),
			casConflicts: 1,
			concurrentPrices: { concurrent },
		});
		const response = await request(
			db,
			"/default-prices/gpt-a",
			"DELETE",
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(storedPrices(settings)).toEqual({ other, concurrent });
		expect(
			writes.filter((write) => write.sql.includes("WHERE settings.value IS ?")),
		).toHaveLength(2);
	});

	it.each(["PUT", "DELETE"])(
		"%s returns 409 after three CAS conflicts",
		async (method) => {
			const original = { input_price: 3, output_price: 15 };
			const concurrent = { input_price: 4, output_price: 5 };
			const { db, settings, writes } = makeDb({
				defaultPrices: JSON.stringify({ "gpt-a": original }),
				casConflicts: 3,
				concurrentPrices: { concurrent },
			});
			const response = await request(
				db,
				"/default-prices/gpt-a",
				method,
				method === "PUT" ? { input_price: 99, output_price: 99 } : undefined,
			);

			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({
				error: "model_default_prices_conflict",
				code: "model_default_prices_conflict",
			});
			expect(storedPrices(settings)).toEqual({ "gpt-a": original, concurrent });
			expect(
				writes.filter((write) =>
					write.sql.includes("WHERE settings.value IS ?"),
				),
			).toHaveLength(3);
		},
	);

	it("DELETE is idempotent for a missing model", async () => {
		const other = { input_price: 7, output_price: 9 };
		const { db, settings } = makeDb({
			defaultPrices: JSON.stringify({ other }),
		});
		const response = await request(
			db,
			"/default-prices/missing",
			"DELETE",
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(storedPrices(settings)).toEqual({ other });
	});
});

describe("PUT /prices/:modelId compatibility", () => {
	it("keeps the legacy field semantics when reset is not true", async () => {
		const channelJson = JSON.stringify([
			{
				id: "m",
				input_price: 2,
				output_price: 8,
				cache_read_price: 0.5,
				cache_write_price: 3,
				enabled: false,
			},
			{ id: "other", input_price: 7, output_price: 9 },
		]);
		const { db, channels, writes } = makeDb({
			channels: [{ id: "ch1", models_json: channelJson }],
		});
		const response = await request(db, "/prices/m", "PUT", {
			prices: [
				{
					channel_id: "ch1",
					reset: false,
					input_price: null,
					output_price: 10,
					cache_read_price: null,
				},
			],
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(
			extractModelPricings({
				models_json: channels.get("ch1")?.models_json,
			}),
		).toEqual([
			{
				id: "m",
				input_price: 2,
				output_price: 10,
				cache_write_price: 3,
				enabled: false,
			},
			{ id: "other", input_price: 7, output_price: 9 },
		]);
		expect(
			writes.filter((write) => write.sql.startsWith("UPDATE channels")),
		).toHaveLength(1);
	});

	it("reset:true clears all four channel price fields", async () => {
		const channelJson = JSON.stringify([
			{
				id: "m",
				input_price: 2,
				output_price: 8,
				cache_read_price: 0.5,
				cache_write_price: 3,
				enabled: false,
			},
			{ id: "other", input_price: 7, output_price: 9 },
		]);
		const { db, channels } = makeDb({
			channels: [{ id: "ch1", models_json: channelJson }],
		});
		const response = await request(db, "/prices/m", "PUT", {
			prices: [
				{
					channel_id: "ch1",
					reset: true,
					input_price: 99,
					output_price: 99,
					cache_read_price: 99,
					cache_write_price: 99,
				},
			],
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(
			extractModelPricings({
				models_json: channels.get("ch1")?.models_json,
			}),
		).toEqual([
			{ id: "m", enabled: false },
			{ id: "other", input_price: 7, output_price: 9 },
		]);
	});

	it("still returns 404 without writing when the channel lacks the model", async () => {
		const { db, writes } = makeDb({
			channels: [
				{
					id: "ch1",
					models_json: JSON.stringify([{ id: "other" }]),
				},
			],
		});
		const response = await request(db, "/prices/m", "PUT", {
			prices: [{ channel_id: "ch1", reset: true }],
		});

		expect(response.status).toBe(404);
		expect(writes).toEqual([]);
	});
});
