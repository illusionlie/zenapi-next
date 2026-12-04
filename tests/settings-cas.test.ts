import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import {
	compareAndSwapSetting,
	getModelDefaultPrices,
	MODEL_DEFAULT_PRICES_KEY,
} from "../apps/worker/src/services/settings";

function makeCasDb() {
	const sqlite = new DatabaseSync(":memory:");
	// Keep value nullable here to exercise the helper's null-safe comparison
	// even though current deployments create it as NOT NULL.
	sqlite.exec(
		"CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT NOT NULL)",
	);
	const statements: Array<{ sql: string; args: unknown[] }> = [];
	const db = {
		prepare(sql: string) {
			let bound: unknown[] = [];
			const statement = {
				bind(...args: unknown[]) {
					bound = args;
					return statement;
				},
				async run() {
					statements.push({ sql, args: [...bound] });
					const result = sqlite.prepare(sql).run(...(bound as never[]));
					return { success: true, meta: { changes: Number(result.changes) } };
				},
				async first() {
					const row = sqlite.prepare(sql).get(...(bound as never[]));
					return row ?? null;
				},
			};
			return statement;
		},
	} as unknown as D1Database;
	return { db, sqlite, statements };
}

describe("compareAndSwapSetting", () => {
	it("inserts on an expected-null snapshot and rejects stale writers", async () => {
		const { db, sqlite, statements } = makeCasDb();
		try {
			expect(
				await compareAndSwapSetting(db, MODEL_DEFAULT_PRICES_KEY, null, "first"),
			).toBe(true);
			expect(
				await compareAndSwapSetting(db, MODEL_DEFAULT_PRICES_KEY, null, "stale"),
			).toBe(false);
			expect(
				await compareAndSwapSetting(db, MODEL_DEFAULT_PRICES_KEY, "first", "second"),
			).toBe(true);
			expect(await getModelDefaultPrices(db)).toBe("second");
			expect(statements).toHaveLength(3);
			expect(statements[0].sql).toContain("WHERE settings.value IS ?");
			expect(statements[0].args[3]).toBeNull();
			expect(statements[2].args[3]).toBe("first");
		} finally {
			sqlite.close();
		}
	});

	it("matches a stored SQL NULL with an expected-null snapshot", async () => {
		const { db, sqlite } = makeCasDb();
		try {
			sqlite
				.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
				.run(MODEL_DEFAULT_PRICES_KEY, null, "2026-12-04T00:00:00.000Z");
			expect(
				await compareAndSwapSetting(db, MODEL_DEFAULT_PRICES_KEY, null, "next"),
			).toBe(true);
			expect(await getModelDefaultPrices(db)).toBe("next");
		} finally {
			sqlite.close();
		}
	});
});
