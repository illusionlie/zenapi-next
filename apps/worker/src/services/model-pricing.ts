import { safeJsonParse } from "../utils/json";
import { extractModelPricings, type ModelPricing } from "./channel-models";
import type { ModelPriceInfo } from "./pricing";

export const MODEL_PRICE_FIELDS = [
	"input_price",
	"output_price",
	"cache_read_price",
	"cache_write_price",
] as const;

export type ModelPriceField = (typeof MODEL_PRICE_FIELDS)[number];

export type ModelDefaultPrices = Record<string, ModelPriceInfo>;

export type ModelPriceSource = "override" | "default" | "none";

export type EffectiveModelPrice = {
	price: ModelPriceInfo | null;
	price_source: ModelPriceSource;
	override_fields: ModelPriceField[];
};

export type ResolveEffectiveModelPriceInput = {
	modelsJson: string | null | undefined;
	modelId: string;
	defaultPrices?: ModelDefaultPrices | null;
};

export type ResolveEffectiveModelPriceWithOverrideInput = {
	override?: ModelPricing | null;
	modelId: string;
	defaultPrices?: ModelDefaultPrices | null;
};

export type SerializeModelDefaultPricesResult =
	| { ok: true; value: string }
	| { ok: false };

export const MAX_MODEL_DEFAULT_PRICES_ENTRIES = 1000;
export const MAX_MODEL_DEFAULT_PRICES_BYTES = 256 * 1024;
export const MAX_MODEL_ID_LENGTH = 128;

const textEncoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function isValidModelId(modelId: string): boolean {
	return (
		modelId.length > 0 &&
		modelId.trim().length > 0 &&
		modelId.length <= MAX_MODEL_ID_LENGTH
	);
}

function byteLength(value: string): number {
	return textEncoder.encode(value).byteLength;
}

/**
 * Reads one stored default-price entry. Invalid fields are ignored; an entry
 * without a positive input/output price is not a priced model.
 */
function normalizeDefaultPrice(value: unknown): ModelPriceInfo | null {
	if (!isRecord(value)) return null;

	const inputPrice = isPositiveFiniteNumber(value.input_price)
		? value.input_price
		: 0;
	const outputPrice = isPositiveFiniteNumber(value.output_price)
		? value.output_price
		: 0;
	if (inputPrice === 0 && outputPrice === 0) return null;

	const price: ModelPriceInfo = {
		input_price: inputPrice,
		output_price: outputPrice,
	};
	if (isPositiveFiniteNumber(value.cache_read_price)) {
		price.cache_read_price = value.cache_read_price;
	}
	if (isPositiveFiniteNumber(value.cache_write_price)) {
		price.cache_write_price = value.cache_write_price;
	}
	return price;
}

/**
 * Parses the `model_default_prices` settings JSON. Read-side validation is
 * deliberately fail-open: malformed JSON, invalid entries and invalid fields
 * are ignored instead of breaking proxy requests.
 */
export function parseModelDefaultPrices(
	raw: string | null | undefined,
): ModelDefaultPrices {
	if (!raw || byteLength(raw) > MAX_MODEL_DEFAULT_PRICES_BYTES) {
		return {};
	}

	const parsed = safeJsonParse<unknown>(raw, null);
	if (!isRecord(parsed)) return {};

	const prices: ModelDefaultPrices = Object.create(null) as ModelDefaultPrices;
	let accepted = 0;
	for (const [modelId, value] of Object.entries(parsed)) {
		if (accepted >= MAX_MODEL_DEFAULT_PRICES_ENTRIES) break;
		if (!isValidModelId(modelId)) continue;
		const price = normalizeDefaultPrice(value);
		if (!price) continue;
		prices[modelId] = price;
		accepted += 1;
	}
	return prices;
}

/**
 * Validates and serializes model default prices for settings storage.
 * Unknown fields, non-numbers, non-finite values and negative values are
 * rejected. Zero means "not configured" and is omitted; every stored entry
 * must retain at least one positive input/output price.
 */
export function serializeModelDefaultPrices(
	input: unknown,
): SerializeModelDefaultPricesResult {
	if (!isRecord(input)) return { ok: false };

	const entries = Object.entries(input);
	if (entries.length > MAX_MODEL_DEFAULT_PRICES_ENTRIES) {
		return { ok: false };
	}

	const normalized: Record<string, Partial<ModelPriceInfo>> = Object.create(
		null,
	) as Record<string, Partial<ModelPriceInfo>>;
	for (const [modelId, value] of entries) {
		if (!isValidModelId(modelId) || !isRecord(value)) return { ok: false };
		if (
			Object.keys(value).some(
				(field) => !MODEL_PRICE_FIELDS.includes(field as ModelPriceField),
			)
		) {
			return { ok: false };
		}

		const stored: Partial<ModelPriceInfo> = {};
		for (const field of MODEL_PRICE_FIELDS) {
			const fieldValue = value[field];
			if (fieldValue === undefined || fieldValue === 0) continue;
			if (!isPositiveFiniteNumber(fieldValue)) return { ok: false };
			stored[field] = fieldValue;
		}
		if (stored.input_price === undefined && stored.output_price === undefined) {
			return { ok: false };
		}
		normalized[modelId] = stored;
	}

	const sortedEntries = Object.entries(normalized).sort(([left], [right]) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
	const serialized = JSON.stringify(Object.fromEntries(sortedEntries));
	if (byteLength(serialized) > MAX_MODEL_DEFAULT_PRICES_BYTES) {
		return { ok: false };
	}
	return { ok: true, value: serialized };
}

function getDefaultPrice(
	defaultPrices: ModelDefaultPrices | null | undefined,
	modelId: string,
): ModelPriceInfo | null {
	if (!defaultPrices || !Object.hasOwn(defaultPrices, modelId)) return null;
	return normalizeDefaultPrice(defaultPrices[modelId]);
}

/**
 * Resolves an already parsed channel override against model defaults field by
 * field. Callers that parse a channel's models_json once can reuse its model
 * map across every catalog route without parsing the JSON again.
 */
export function resolveEffectiveModelPriceWithOverride({
	override,
	modelId,
	defaultPrices,
}: ResolveEffectiveModelPriceWithOverrideInput): EffectiveModelPrice {
	if (!modelId) {
		return { price: null, price_source: "none", override_fields: [] };
	}

	const matchedOverride = override?.id === modelId ? override : undefined;
	const overridePrice: Partial<ModelPriceInfo> = {};
	const overrideFields: ModelPriceField[] = [];
	for (const field of MODEL_PRICE_FIELDS) {
		const value = matchedOverride?.[field];
		if (!isPositiveFiniteNumber(value)) continue;
		overridePrice[field] = value;
		overrideFields.push(field);
	}

	const defaultPrice = getDefaultPrice(defaultPrices, modelId);
	const inputPrice = overridePrice.input_price ?? defaultPrice?.input_price;
	const outputPrice = overridePrice.output_price ?? defaultPrice?.output_price;
	if (inputPrice === undefined && outputPrice === undefined) {
		return { price: null, price_source: "none", override_fields: [] };
	}

	const price: ModelPriceInfo = {
		input_price: inputPrice ?? 0,
		output_price: outputPrice ?? 0,
	};
	const cacheReadPrice =
		overridePrice.cache_read_price ?? defaultPrice?.cache_read_price;
	const cacheWritePrice =
		overridePrice.cache_write_price ?? defaultPrice?.cache_write_price;
	if (cacheReadPrice !== undefined) price.cache_read_price = cacheReadPrice;
	if (cacheWritePrice !== undefined) price.cache_write_price = cacheWritePrice;

	return {
		price,
		price_source: overrideFields.length > 0 ? "override" : "default",
		override_fields: overrideFields,
	};
}

/**
 * Resolves channel overrides against model defaults field by field. Cache
 * prices stay absent when neither layer configures them so calculateCost can
 * apply the existing global cache-ratio fallback.
 */
export function resolveEffectiveModelPrice({
	modelsJson,
	modelId,
	defaultPrices,
}: ResolveEffectiveModelPriceInput): EffectiveModelPrice {
	if (!modelsJson || !modelId) {
		return { price: null, price_source: "none", override_fields: [] };
	}

	return resolveEffectiveModelPriceWithOverride({
		override: extractModelPricings({ models_json: modelsJson }).find(
			(entry) => entry.id === modelId,
		),
		modelId,
		defaultPrices,
	});
}

/** Returns only the source metadata used by model catalog responses. */
export function getModelPriceSource(
	input: ResolveEffectiveModelPriceInput,
): Pick<EffectiveModelPrice, "price_source" | "override_fields"> {
	const { price_source, override_fields } = resolveEffectiveModelPrice(input);
	return { price_source, override_fields };
}

/**
 * Backwards-compatible price lookup. With two arguments it resolves exactly
 * like the legacy channel-only lookup; the optional third argument layers
 * model defaults underneath explicit channel prices.
 */
export function getModelPrice(
	modelsJson: string | null | undefined,
	modelId: string,
	defaultPrices?: ModelDefaultPrices | null,
): ModelPriceInfo | null {
	return resolveEffectiveModelPrice({
		modelsJson,
		modelId,
		defaultPrices,
	}).price;
}
