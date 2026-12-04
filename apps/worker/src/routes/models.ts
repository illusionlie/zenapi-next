import type { D1Database } from "@cloudflare/workers-types";
import { type Context, Hono } from "hono";
import type { AppEnv } from "../env";
import { extractModelPricings, modelsToJson } from "../services/channel-models";
import { listActiveChannels } from "../services/channel-repo";
import { loadAllChannelAliasesGrouped } from "../services/model-aliases";
import {
	buildModelCatalog,
	type ModelCatalogChannel,
} from "../services/model-catalog";
import {
	isValidModelId,
	MODEL_PRICE_FIELDS,
	type ModelPriceField,
	parseModelDefaultPrices,
	serializeModelDefaultPrices,
} from "../services/model-pricing";
import type { ModelPriceInfo } from "../services/pricing";
import {
	compareAndSwapSetting,
	getModelDefaultPrices,
	MODEL_DEFAULT_PRICES_KEY,
} from "../services/settings";
import {
	loadModelChannelLatency,
	loadModelDailyUsage,
	loadModelUsageTotals,
	splitWindow,
} from "../services/usage-stats";
import { jsonError } from "../utils/http";

const models = new Hono<AppEnv>();

function invalidModelId(c: Context<AppEnv>) {
	return jsonError(c, 400, "invalid_model_id", "invalid_model_id");
}

// The parameterized routes cannot match a missing path segment. Keep the
// empty-ID contract explicit for both spellings accepted by Hono.
models.on(["GET", "PUT", "DELETE"], "/default-prices", invalidModelId);
models.on(["GET", "PUT", "DELETE"], "/default-prices/", invalidModelId);

type ChannelInfo = ModelCatalogChannel & {
	avg_latency_ms: number | null;
};

type DailyUsage = { day: string; requests: number; tokens: number };

type ModelResult = {
	id: string;
	real_model_id: string | null;
	default_price: ModelPriceInfo | null;
	channels: ChannelInfo[];
	total_requests: number;
	total_tokens: number;
	total_cost: number;
	avg_latency_ms: number | null;
	daily: DailyUsage[];
};

function parseDefaultPricePayload(
	body: unknown,
): Record<string, unknown> | null {
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		return null;
	}

	const price: Record<string, unknown> = {};
	for (const [field, value] of Object.entries(body)) {
		if (!MODEL_PRICE_FIELDS.includes(field as ModelPriceField)) return null;
		if (value === undefined || value === null || value === 0) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			return null;
		}
		price[field] = value;
	}
	return price;
}

const MODEL_DEFAULT_PRICES_CAS_ATTEMPTS = 3;

type ModelDefaultPricesUpdateResult =
	| { ok: true; value: string }
	| {
			ok: false;
			code: "invalid_model_default_prices" | "model_default_prices_conflict";
	  };

/**
 * Serializes the read-modify-write cycle so concurrent edits to different
 * model IDs are retried against the latest snapshot instead of overwriting
 * each other. The CAS statement itself is the atomicity boundary.
 */
async function updateModelDefaultPrices(
	db: D1Database,
	update: (prices: Record<string, unknown>) => void,
): Promise<ModelDefaultPricesUpdateResult> {
	for (
		let attempt = 0;
		attempt < MODEL_DEFAULT_PRICES_CAS_ATTEMPTS;
		attempt++
	) {
		const expectedValue = await getModelDefaultPrices(db);
		const prices: Record<string, unknown> = Object.assign(
			Object.create(null) as Record<string, unknown>,
			parseModelDefaultPrices(expectedValue),
		);
		update(prices);

		const serialized = serializeModelDefaultPrices(prices);
		if (!serialized.ok) {
			return { ok: false, code: "invalid_model_default_prices" };
		}
		if (
			await compareAndSwapSetting(
				db,
				MODEL_DEFAULT_PRICES_KEY,
				expectedValue,
				serialized.value,
			)
		) {
			return { ok: true, value: serialized.value };
		}
	}
	return { ok: false, code: "model_default_prices_conflict" };
}

/**
 * Returns aggregated models with pricing, latency, and usage stats.
 */
models.get("/", async (c) => {
	const [channels, aliasGroups, defaultPricesRaw] = await Promise.all([
		listActiveChannels(c.env.DB),
		loadAllChannelAliasesGrouped(c.env.DB),
		getModelDefaultPrices(c.env.DB),
	]);
	const defaultPrices = parseModelDefaultPrices(defaultPricesRaw);
	const effectiveMap = buildModelCatalog(channels, aliasGroups, defaultPrices);

	// Aggregate usage stats: complete past days from usage_stats_daily (30d
	// rollup + 7d rollup for the daily series), today's raw rows merged on top.
	const now = new Date();
	const DAY_MS = 86_400_000;
	const usageSplit = splitWindow(
		new Date(now.getTime() - 30 * DAY_MS).toISOString(),
		null,
		now,
	);
	const dailySplit = splitWindow(
		new Date(now.getTime() - 7 * DAY_MS).toISOString(),
		null,
		now,
	);

	const usageRows = await loadModelUsageTotals(c.env.DB, usageSplit);
	const usageMap = new Map<
		string,
		{
			total_requests: number;
			total_tokens: number;
			total_cost: number;
			avg_latency_ms: number | null;
		}
	>();
	for (const row of usageRows) {
		const avg =
			row.total_requests > 0 ? row.latency_sum / row.total_requests : 0;
		usageMap.set(row.model, {
			total_requests: row.total_requests,
			total_tokens: row.total_tokens,
			total_cost: row.total_cost,
			avg_latency_ms: avg > 0 ? avg : null,
		});
	}

	const dailyRows = await loadModelDailyUsage(c.env.DB, dailySplit);
	const dailyMap = new Map<string, DailyUsage[]>();
	for (const row of dailyRows) {
		const existing = dailyMap.get(row.model) ?? [];
		existing.push({
			day: row.day,
			requests: row.requests,
			tokens: row.tokens,
		});
		dailyMap.set(row.model, existing);
	}

	const latencyRows = await loadModelChannelLatency(c.env.DB, usageSplit);
	const channelLatencyMap = new Map<string, number>();
	for (const row of latencyRows) {
		channelLatencyMap.set(
			`${row.model}:${row.channel_id}`,
			row.requests > 0 ? row.latency_sum / row.requests : 0,
		);
	}

	// Build result from effective mapping
	const results: ModelResult[] = [];
	for (const [callableName, entry] of effectiveMap) {
		// Usage and default pricing target the deterministic real model identity.
		const usageKey = entry.realModelId ?? callableName;
		const usage = usageMap.get(callableName) ?? usageMap.get(usageKey);

		const enrichedChannels: ChannelInfo[] = entry.channels.map((ch) => {
			const latency = channelLatencyMap.get(`${usageKey}:${ch.id}`);
			return {
				...ch,
				avg_latency_ms: latency != null ? Math.round(latency) : null,
			};
		});

		results.push({
			id: callableName,
			real_model_id: entry.realModelId,
			default_price: defaultPrices[usageKey] ?? null,
			channels: enrichedChannels,
			total_requests: usage?.total_requests ?? 0,
			total_tokens: usage?.total_tokens ?? 0,
			total_cost: usage?.total_cost ?? 0,
			avg_latency_ms: usage?.avg_latency_ms
				? Math.round(usage.avg_latency_ms)
				: null,
			daily: dailyMap.get(callableName) ?? dailyMap.get(usageKey) ?? [],
		});
	}

	return c.json({ models: results });
});

models.get("/default-prices/:modelId", async (c) => {
	const modelId = c.req.param("modelId");
	if (!isValidModelId(modelId)) return invalidModelId(c);
	const prices = parseModelDefaultPrices(await getModelDefaultPrices(c.env.DB));
	return c.json({ model_id: modelId, price: prices[modelId] ?? null });
});

models.put("/default-prices/:modelId", async (c) => {
	const modelId = c.req.param("modelId");
	if (!isValidModelId(modelId)) return invalidModelId(c);
	const body = await c.req.json().catch(() => null);
	const price = parseDefaultPricePayload(body);
	if (!price) {
		return jsonError(
			c,
			400,
			"invalid_model_default_prices",
			"invalid_model_default_prices",
		);
	}

	const updated = await updateModelDefaultPrices(c.env.DB, (prices) => {
		if (price.input_price === undefined && price.output_price === undefined) {
			delete prices[modelId];
		} else {
			prices[modelId] = price;
		}
	});
	if (!updated.ok) {
		return jsonError(
			c,
			updated.code === "model_default_prices_conflict" ? 409 : 400,
			updated.code,
			updated.code,
		);
	}

	const savedPrices = parseModelDefaultPrices(updated.value);
	return c.json({ ok: true, price: savedPrices[modelId] ?? null });
});

models.delete("/default-prices/:modelId", async (c) => {
	const modelId = c.req.param("modelId");
	if (!isValidModelId(modelId)) return invalidModelId(c);
	const updated = await updateModelDefaultPrices(c.env.DB, (prices) => {
		delete prices[modelId];
	});
	if (!updated.ok) {
		return jsonError(
			c,
			updated.code === "model_default_prices_conflict" ? 409 : 400,
			updated.code,
			updated.code,
		);
	}
	return c.json({ ok: true });
});

/**
 * Batch-update prices for a single model across multiple channels.
 */
models.put("/prices/:modelId", async (c) => {
	const modelId = c.req.param("modelId");
	const body = await c.req.json().catch(() => null);
	if (!body || !Array.isArray(body.prices)) {
		return jsonError(c, 400, "body must contain prices array", "invalid_body");
	}

	const db = c.env.DB;
	const stmts: ReturnType<typeof db.prepare>[] = [];
	const now = new Date().toISOString();

	for (const item of body.prices) {
		if (!item.channel_id || typeof item.channel_id !== "string") {
			return jsonError(
				c,
				400,
				"each price entry must have a channel_id",
				"invalid_body",
			);
		}

		const row = await db
			.prepare("SELECT models_json FROM channels WHERE id = ?")
			.bind(item.channel_id)
			.first<{ models_json: string | null }>();

		if (!row) {
			return jsonError(
				c,
				404,
				`channel ${item.channel_id} not found`,
				"not_found",
			);
		}

		const pricings = extractModelPricings({ models_json: row.models_json });
		const entry = pricings.find((p) => p.id === modelId);
		if (!entry) {
			return jsonError(
				c,
				404,
				`model ${modelId} not found in channel ${item.channel_id}`,
				"not_found",
			);
		}

		if (item.reset === true) {
			entry.input_price = undefined;
			entry.output_price = undefined;
			entry.cache_read_price = undefined;
			entry.cache_write_price = undefined;
		} else {
			entry.input_price =
				item.input_price != null ? Number(item.input_price) : entry.input_price;
			entry.output_price =
				item.output_price != null
					? Number(item.output_price)
					: entry.output_price;
			// cache 字段三态：undefined 保留现值 / null 清除（回落全局倍率）/ 数字设置
			//（清除态置 undefined，modelsToJson 对 != null 才序列化，落库即缺省）
			if (item.cache_read_price !== undefined) {
				entry.cache_read_price =
					item.cache_read_price === null
						? undefined
						: Number(item.cache_read_price);
			}
			if (item.cache_write_price !== undefined) {
				entry.cache_write_price =
					item.cache_write_price === null
						? undefined
						: Number(item.cache_write_price);
			}
		}

		const updatedJson = modelsToJson(pricings);
		stmts.push(
			db
				.prepare(
					"UPDATE channels SET models_json = ?, updated_at = ? WHERE id = ?",
				)
				.bind(updatedJson, now, item.channel_id),
		);
	}

	if (stmts.length > 0) {
		await db.batch(stmts);
	}

	return c.json({ ok: true });
});

export default models;
