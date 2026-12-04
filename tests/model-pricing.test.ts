import { describe, expect, it } from "vitest";
import { extractModelPricings } from "../apps/worker/src/services/channel-models";
import {
	getModelPrice as getLegacyModelPrice,
	calculateCost,
	type ModelPriceInfo,
} from "../apps/worker/src/services/pricing";
import {
	MAX_MODEL_DEFAULT_PRICES_BYTES,
	MAX_MODEL_DEFAULT_PRICES_ENTRIES,
	MAX_MODEL_ID_LENGTH,
	getModelPrice,
	getModelPriceSource,
	parseModelDefaultPrices,
	resolveEffectiveModelPrice,
	resolveEffectiveModelPriceWithOverride,
	serializeModelDefaultPrices,
	type ModelDefaultPrices,
} from "../apps/worker/src/services/model-pricing";

describe("parseModelDefaultPrices", () => {
	it("returns an empty map for missing, malformed and non-object JSON", () => {
		for (const raw of [
			undefined,
			null,
			"",
			"{broken",
			"null",
			"[]",
			"42",
			'"text"',
		]) {
			expect(parseModelDefaultPrices(raw)).toEqual({});
		}
	});

	it("keeps valid fields, fills a missing input/output side with 0 and drops cache-only entries", () => {
		const raw = JSON.stringify({
			"gpt-a": {
				input_price: 1,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
			},
			"input-only": { input_price: 3 },
			"output-only": { output_price: 4 },
			"cache-only": { cache_read_price: 0.2, cache_write_price: 2.5 },
			"zero-only": { input_price: 0, output_price: -1 },
			"string-number": { input_price: "5", output_price: 6 },
			"bad-entry": null,
			"": { input_price: 1 },
		});

		expect(parseModelDefaultPrices(raw)).toEqual({
			"gpt-a": {
				input_price: 1,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
			},
			"input-only": { input_price: 3, output_price: 0 },
			"output-only": { input_price: 0, output_price: 4 },
			"string-number": { input_price: 0, output_price: 6 },
		});
	});

	it("ignores non-finite numbers and overlong model IDs", () => {
		const raw = `{
			"finite": {"input_price": 1, "output_price": 2},
			"infinite": {"input_price": 1e400, "output_price": 2},
			"${"m".repeat(MAX_MODEL_ID_LENGTH + 1)}": {"input_price": 3}
		}`;
		const parsed = parseModelDefaultPrices(raw);
		expect(parsed.finite).toEqual({ input_price: 1, output_price: 2 });
		expect(parsed.infinite).toEqual({ input_price: 0, output_price: 2 });
		expect(Object.keys(parsed)).toHaveLength(2);
	});

	it("caps accepted entries and rejects oversized raw payloads", () => {
		const many = Object.fromEntries(
			Array.from({ length: MAX_MODEL_DEFAULT_PRICES_ENTRIES + 2 }, (_, i) => [
				`m-${i}`,
				{ input_price: 1 },
			]),
		);
		expect(
			Object.keys(parseModelDefaultPrices(JSON.stringify(many))),
		).toHaveLength(MAX_MODEL_DEFAULT_PRICES_ENTRIES);

		const oversized = `{"m":${"x".repeat(MAX_MODEL_DEFAULT_PRICES_BYTES)}}`;
		expect(parseModelDefaultPrices(oversized)).toEqual({});
	});
});

describe("serializeModelDefaultPrices", () => {
	it("normalizes field order, sorts model IDs and omits zero-valued fields", () => {
		const result = serializeModelDefaultPrices({
			b: { output_price: 2, input_price: 0 },
			a: {
				cache_write_price: 1.25,
				output_price: 2,
				cache_read_price: 0.1,
				input_price: 1,
			},
		});
		expect(result).toEqual({
			ok: true,
			value:
				'{"a":{"input_price":1,"output_price":2,"cache_read_price":0.1,"cache_write_price":1.25},"b":{"output_price":2}}',
		});
	});

	it("serializes an empty map and round-trips single-sided prices", () => {
		expect(serializeModelDefaultPrices({})).toEqual({ ok: true, value: "{}" });
		const first = serializeModelDefaultPrices({ m: { input_price: 1 } });
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		const parsed = parseModelDefaultPrices(first.value);
		expect(parsed.m).toEqual({ input_price: 1, output_price: 0 });
		expect(serializeModelDefaultPrices(parsed)).toEqual(first);
	});

	it("rejects malformed maps, unknown fields and invalid price values", () => {
		const invalidInputs: unknown[] = [
			null,
			[],
			"text",
			{ m: null },
			{ m: { input_price: 1, shared: true } },
			{ m: { input_price: -1 } },
			{ m: { input_price: Number.NaN } },
			{ m: { input_price: Number.POSITIVE_INFINITY } },
			{ m: { input_price: "1" } },
			{ m: { input_price: null } },
			{ m: { input_price: 0, output_price: 0 } },
			{ m: { cache_read_price: 0.1 } },
			{ ["m".repeat(MAX_MODEL_ID_LENGTH + 1)]: { input_price: 1 } },
		];
		for (const input of invalidInputs) {
			expect(serializeModelDefaultPrices(input)).toEqual({ ok: false });
		}
	});

	it("rejects too many entries and payloads over 256KB", () => {
		const tooMany = Object.fromEntries(
			Array.from({ length: MAX_MODEL_DEFAULT_PRICES_ENTRIES + 1 }, (_, i) => [
				`m-${i}`,
				{ input_price: 1 },
			]),
		);
		expect(serializeModelDefaultPrices(tooMany)).toEqual({ ok: false });

		const oversized = Object.fromEntries(
			Array.from({ length: MAX_MODEL_DEFAULT_PRICES_ENTRIES }, (_, i) => {
				const id = `${String(i).padStart(4, "0")}${"m".repeat(MAX_MODEL_ID_LENGTH - 4)}`;
				return [
					id,
					{
						input_price: 1.2345678901234567e308,
						output_price: 1.2345678901234567e308,
						cache_read_price: 1.2345678901234567e308,
						cache_write_price: 1.2345678901234567e308,
					},
				];
			}),
		);
		expect(serializeModelDefaultPrices(oversized)).toEqual({ ok: false });
	});

	it("does not mutate its input", () => {
		const input = Object.freeze({
			m: Object.freeze({ input_price: 1, output_price: 2 }),
		});
		expect(serializeModelDefaultPrices(input)).toEqual({
			ok: true,
			value: '{"m":{"input_price":1,"output_price":2}}',
		});
		expect(input).toEqual({ m: { input_price: 1, output_price: 2 } });
	});
});

describe("resolveEffectiveModelPrice", () => {
	const defaults = parseModelDefaultPrices(
		JSON.stringify({
			"gpt-a": {
				input_price: 1,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
			},
			"input-only": { input_price: 3 },
		}),
	);

	it("returns none for missing models, malformed JSON and cache-only entries", () => {
		for (const modelsJson of [
			null,
			"",
			"{broken",
			"[]",
			'[{"id":"gpt-a","cache_read_price":0.1}]',
		]) {
			expect(
				resolveEffectiveModelPrice({ modelsJson, modelId: "gpt-a" }),
			).toEqual({ price: null, price_source: "none", override_fields: [] });
		}
		expect(
			resolveEffectiveModelPrice({
				modelsJson: '[{"id":"other","input_price":1}]',
				modelId: "gpt-a",
				defaultPrices: { "gpt-a": { input_price: 0, output_price: 0, cache_read_price: 0.1 } },
			}),
		).toEqual({ price: null, price_source: "none", override_fields: [] });
	});

	it("uses model defaults and fills a missing input/output side with 0", () => {
		expect(
			resolveEffectiveModelPrice({
				modelsJson: '[{"id":"gpt-a"}]',
				modelId: "gpt-a",
				defaultPrices: defaults,
			}),
		).toEqual({
			price: {
				input_price: 1,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
			},
			price_source: "default",
			override_fields: [],
		});
		expect(
			resolveEffectiveModelPrice({
				modelsJson: '[{"id":"input-only"}]',
				modelId: "input-only",
				defaultPrices: defaults,
			}).price,
		).toEqual({ input_price: 3, output_price: 0 });
	});

	it("uses channel-only prices and preserves legacy single-side behavior", () => {
		expect(
			resolveEffectiveModelPrice({
				modelsJson: '[{"id":"m","output_price":4}]',
				modelId: "m",
			}),
		).toEqual({
			price: { input_price: 0, output_price: 4 },
			price_source: "override",
			override_fields: ["output_price"],
		});
	});

	it("merges each field with channel explicit values taking priority", () => {
		expect(
			resolveEffectiveModelPrice({
				modelsJson:
					'[{"id":"gpt-a","cache_read_price":0.5,"input_price":3}]',
				modelId: "gpt-a",
				defaultPrices: defaults,
			}),
		).toEqual({
			price: {
				input_price: 3,
				output_price: 2,
				cache_read_price: 0.5,
				cache_write_price: 1.25,
			},
			price_source: "override",
			override_fields: ["input_price", "cache_read_price"],
		});
	});

	it("reports partial overrides in canonical field order", () => {
		expect(
			resolveEffectiveModelPrice({
				modelsJson:
					'[{"id":"gpt-a","cache_write_price":9,"output_price":10,"cache_read_price":0.2}]',
				modelId: "gpt-a",
				defaultPrices: defaults,
			}),
		).toEqual({
			price: {
				input_price: 1,
				output_price: 10,
				cache_read_price: 0.2,
				cache_write_price: 9,
			},
			price_source: "override",
			override_fields: [
				"output_price",
				"cache_read_price",
				"cache_write_price",
			],
		});
	});

	it("leaves missing cache absolute prices to calculateCost ratio fallback", () => {
		const resolved = resolveEffectiveModelPrice({
			modelsJson: '[{"id":"m","input_price":3,"output_price":10}]',
			modelId: "m",
			defaultPrices: {
				m: { input_price: 1, output_price: 2, cache_read_price: 0.1 },
			},
		});
		expect(resolved.price).toEqual({
			input_price: 3,
			output_price: 10,
			cache_read_price: 0.1,
		});
		if (!resolved.price) return;
		const cost = calculateCost(resolved.price, 1000, 50, 1050, 200, 100, {
			readRatio: 0.25,
			writeRatio: 2,
		});
		expect(cost).toBe(
			(700 / 1_000_000) * 3 +
				(200 / 1_000_000) * 0.1 +
				(100 / 1_000_000) * 6 +
				(50 / 1_000_000) * 10,
		);
	});

	it("treats invalid direct default-map values as absent", () => {
		const invalidDefaults = {
			m: {
				input_price: "5",
				output_price: 2,
				cache_read_price: Number.POSITIVE_INFINITY,
			},
		} as unknown as ModelDefaultPrices;
		expect(
			resolveEffectiveModelPrice({
				modelsJson: '[{"id":"m"}]',
				modelId: "m",
				defaultPrices: invalidDefaults,
			}),
		).toEqual({
			price: { input_price: 0, output_price: 2 },
			price_source: "default",
			override_fields: [],
		});
	});

	it("rejects non-finite channel prices while keeping legacy numeric-string conversion", () => {
		expect(
			resolveEffectiveModelPrice({
				modelsJson: '[{"id":"m","input_price":1e400,"output_price":2}]',
				modelId: "m",
			}),
		).toEqual({
			price: { input_price: 0, output_price: 2 },
			price_source: "override",
			override_fields: ["output_price"],
		});
		expect(
			resolveEffectiveModelPrice({
				modelsJson: '[{"id":"m","input_price":"2","output_price":"8"}]',
				modelId: "m",
			}).price,
		).toEqual({ input_price: 2, output_price: 8 });
	});

	it("does not mutate channel JSON or default prices", () => {
		const modelsJson = '[{"id":"gpt-a","input_price":3}]';
		const frozenDefaults = Object.freeze({
			"gpt-a": Object.freeze({ ...defaults["gpt-a"] }),
		});
		resolveEffectiveModelPrice({
			modelsJson,
			modelId: "gpt-a",
			defaultPrices: frozenDefaults,
		});
		expect(modelsJson).toBe('[{"id":"gpt-a","input_price":3}]');
		expect(frozenDefaults["gpt-a"]).toEqual(defaults["gpt-a"]);
	});
});

describe("resolveEffectiveModelPriceWithOverride", () => {
	const defaults = parseModelDefaultPrices(
		JSON.stringify({
			"gpt-a": {
				input_price: 1,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
			},
		}),
	);

	it("matches the JSON resolver for an already parsed override", () => {
		const modelsJson =
			'[{"id":"gpt-a","input_price":3,"cache_read_price":0.5},{"id":"gpt-a","input_price":99}]';
		const override = extractModelPricings({ models_json: modelsJson }).find(
			(entry) => entry.id === "gpt-a",
		);

		expect(
			resolveEffectiveModelPriceWithOverride({
				override,
				modelId: "gpt-a",
				defaultPrices: defaults,
			}),
		).toEqual(
			resolveEffectiveModelPrice({
				modelsJson,
				modelId: "gpt-a",
				defaultPrices: defaults,
			}),
		);
	});

	it("uses defaults when no override was parsed and ignores mismatched overrides", () => {
		expect(
			resolveEffectiveModelPriceWithOverride({
				modelId: "gpt-a",
				defaultPrices: defaults,
			}),
		).toEqual({
			price: {
				input_price: 1,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
			},
			price_source: "default",
			override_fields: [],
		});
		expect(
			resolveEffectiveModelPriceWithOverride({
				override: { id: "other", input_price: 9, output_price: 9 },
				modelId: "gpt-a",
				defaultPrices: defaults,
			}).price,
		).toEqual(defaults["gpt-a"]);
	});

	it("does not mutate the parsed override", () => {
		const override = Object.freeze({
			id: "gpt-a",
			input_price: 3,
			cache_read_price: 0.5,
		});
		resolveEffectiveModelPriceWithOverride({
			override,
			modelId: "gpt-a",
			defaultPrices: defaults,
		});
		expect(override).toEqual({
			id: "gpt-a",
			input_price: 3,
			cache_read_price: 0.5,
		});
	});
});

describe("getModelPriceSource", () => {
	it("returns source and override fields without the resolved price", () => {
		expect(
			getModelPriceSource({
				modelsJson: '[{"id":"m","input_price":3}]',
				modelId: "m",
				defaultPrices: { m: { input_price: 1, output_price: 2 } },
			}),
		).toEqual({
			price_source: "override",
			override_fields: ["input_price"],
		});
		expect(
			getModelPriceSource({
				modelsJson: '[{"id":"m","cache_read_price":0.1}]',
				modelId: "m",
			}),
		).toEqual({ price_source: "none", override_fields: [] });
	});
});

describe("getModelPrice compatibility", () => {
	it("keeps the old two-argument behavior across legacy channel formats", () => {
		const cases: Array<[string | null, string]> = [
			[null, "m"],
			["", "m"],
			["{broken", "m"],
			['[{"id":"m","input_price":2,"output_price":8}]', "m"],
			['[{"id":"m","input_price":2}]', "m"],
			['[{"id":"m","cache_read_price":0.2}]', "m"],
			['[{"id":"m","input_price":"2","output_price":"8"}]', "m"],
			['{"data":[{"id":"m","input_price":2,"output_price":8}]}', "m"],
			['[{"id":"m","input_price":2,"output_price":8,"enabled":false}]', "m"],
			['[{"id":"m","input_price":1},{"id":"m","input_price":2}]', "m"],
		];
		for (const [modelsJson, modelId] of cases) {
			expect(getModelPrice(modelsJson, modelId)).toEqual(
				getLegacyModelPrice(modelsJson, modelId),
			);
		}
	});

	it("layers defaults under channel prices only when the third argument is present", () => {
		const modelsJson = '[{"id":"m","input_price":3}]';
		const defaultPrices = { m: { input_price: 1, output_price: 2 } };
		expect(getModelPrice(modelsJson, "m")).toEqual({
			input_price: 3,
			output_price: 0,
		});
		expect(getModelPrice(modelsJson, "m", defaultPrices)).toEqual({
			input_price: 3,
			output_price: 2,
		});
	});

	it("returns the same ModelPriceInfo shape as the legacy lookup", () => {
		const price: ModelPriceInfo | null = getModelPrice(
			'[{"id":"m","input_price":2,"output_price":8,"cache_read_price":0.2}]',
			"m",
		);
		expect(price).toEqual({
			input_price: 2,
			output_price: 8,
			cache_read_price: 0.2,
		});
	});
});
