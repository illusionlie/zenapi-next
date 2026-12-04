import { describe, expect, it, vi } from "vitest";
import * as channelModels from "../apps/worker/src/services/channel-models";
import {
	type ChannelAliasGroups,
	type ModelCatalogChannelInput,
	buildModelCatalog,
} from "../apps/worker/src/services/model-catalog";
import type { ModelDefaultPrices } from "../apps/worker/src/services/model-pricing";

function channel(
	id: string,
	models: Array<Record<string, unknown>>,
): ModelCatalogChannelInput {
	return {
		id,
		name: `Channel ${id}`,
		models_json: JSON.stringify(models),
	};
}

function aliasGroups(
	entries: Array<{
		channelId: string;
		modelId: string;
		aliases: string[];
		aliasOnly?: boolean;
	}>,
): ChannelAliasGroups {
	const groups: ChannelAliasGroups = new Map();
	for (const entry of entries) {
		let channelAliases = groups.get(entry.channelId);
		if (!channelAliases) {
			channelAliases = new Map();
			groups.set(entry.channelId, channelAliases);
		}
		channelAliases.set(entry.modelId, {
			aliases: entry.aliases,
			alias_only: entry.aliasOnly ?? false,
		});
	}
	return groups;
}

const DEFAULT_PRICES: ModelDefaultPrices = {
	"real-a": {
		input_price: 1,
		output_price: 2,
		cache_read_price: 0.1,
		cache_write_price: 1.25,
	},
};

describe("buildModelCatalog", () => {
	it("hides alias_only native models and exposes the real model on alias cards", () => {
		const catalog = buildModelCatalog(
			[channel("ch-a", [{ id: "real-a" }])],
			aliasGroups([
				{
					channelId: "ch-a",
					modelId: "real-a",
					aliases: ["alias-a"],
					aliasOnly: true,
				},
			]),
			DEFAULT_PRICES,
		);

		expect([...catalog.keys()]).toEqual(["alias-a"]);
		expect(catalog.get("alias-a")).toEqual({
			realModelId: "real-a",
			channels: [
				{
					id: "ch-a",
					name: "Channel ch-a",
					input_price: 1,
					output_price: 2,
					cache_read_price: 0.1,
					cache_write_price: 1.25,
					price_source: "default",
					override_fields: [],
				},
			],
		});
	});

	it("makes native/alias collisions order-independent and lets alias route data win", () => {
		const build = (reverse: boolean) => {
			const models = [
				{ id: "shared", input_price: 99, output_price: 99 },
				{ id: "real-b", input_price: 3, output_price: 4 },
			];
			return buildModelCatalog(
				[channel("ch-a", reverse ? models.reverse() : models)],
				aliasGroups([
					{
						channelId: "ch-a",
						modelId: "real-b",
						aliases: ["shared"],
					},
				]),
			);
		};

		const forward = build(false);
		const reversed = build(true);
		expect(forward).toEqual(reversed);
		expect(forward.get("shared")).toEqual({
			realModelId: "real-b",
			channels: [
				{
					id: "ch-a",
					name: "Channel ch-a",
					input_price: 3,
					output_price: 4,
					cache_read_price: null,
					cache_write_price: null,
					price_source: "override",
					override_fields: ["input_price", "output_price"],
				},
			],
		});
	});

	it("chooses the lexicographically smallest real model for multiple aliases in one channel", () => {
		const build = (reverse: boolean) => {
			const models = [
				{ id: "z-real", input_price: 9, output_price: 9 },
				{ id: "a-real", input_price: 1, output_price: 2 },
			];
			return buildModelCatalog(
				[channel("ch-a", reverse ? models.reverse() : models)],
				aliasGroups([
					{
						channelId: "ch-a",
						modelId: "z-real",
						aliases: ["common"],
						aliasOnly: true,
					},
					{
						channelId: "ch-a",
						modelId: "a-real",
						aliases: ["common"],
						aliasOnly: true,
					},
				]),
			);
		};

		expect(build(false)).toEqual(build(true));
		expect(build(false).get("common")).toMatchObject({
			realModelId: "a-real",
			channels: [
				{
					id: "ch-a",
					input_price: 1,
					output_price: 2,
				},
			],
		});
	});

	it("keeps per-channel prices on their actual real model when alias targets differ", () => {
		const catalog = buildModelCatalog(
			[
				channel("ch-b", [{ id: "a-real", input_price: 1, output_price: 2 }]),
				channel("ch-a", [{ id: "z-real", input_price: 9, output_price: 9 }]),
			],
			aliasGroups([
				{
					channelId: "ch-a",
					modelId: "z-real",
					aliases: ["common"],
					aliasOnly: true,
				},
				{
					channelId: "ch-b",
					modelId: "a-real",
					aliases: ["common"],
					aliasOnly: true,
				},
			]),
		);

		expect(catalog.get("common")).toMatchObject({
			realModelId: "a-real",
			channels: [
				{ id: "ch-a", input_price: 9, output_price: 9 },
				{ id: "ch-b", input_price: 1, output_price: 2 },
			],
		});
	});

	it("resolves default, partial override and none prices with deterministic ordering", () => {
		const catalog = buildModelCatalog(
			[
				channel("ch-c", [{ id: "unpriced" }]),
				channel("ch-b", [{ id: "real-a", input_price: 3 }]),
				channel("ch-a", [{ id: "real-a" }]),
				channel("ch-d", [{ id: "disabled", enabled: false }]),
			],
			new Map(),
			DEFAULT_PRICES,
		);

		expect([...catalog.keys()]).toEqual(["real-a", "unpriced"]);
		expect(catalog.get("real-a")?.channels).toEqual([
			{
				id: "ch-a",
				name: "Channel ch-a",
				input_price: 1,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
				price_source: "default",
				override_fields: [],
			},
			{
				id: "ch-b",
				name: "Channel ch-b",
				input_price: 3,
				output_price: 2,
				cache_read_price: 0.1,
				cache_write_price: 1.25,
				price_source: "override",
				override_fields: ["input_price"],
			},
		]);
		expect(catalog.get("unpriced")?.channels).toEqual([
			{
				id: "ch-c",
				name: "Channel ch-c",
				input_price: null,
				output_price: null,
				cache_read_price: null,
				cache_write_price: null,
				price_source: "none",
				override_fields: [],
			},
		]);
	});

	it("parses each channel once and reuses the first duplicate override across routes", () => {
		const parseSpy = vi.spyOn(channelModels, "extractModelPricings");
		try {
			const catalog = buildModelCatalog(
				[
					channel("ch-a", [
						{ id: "real-a", input_price: 3, output_price: 4 },
						{ id: "real-a", input_price: 99, output_price: 99 },
					]),
				],
				aliasGroups([
					{
						channelId: "ch-a",
						modelId: "real-a",
						aliases: ["alias-a", "alias-b"],
					},
				]),
			);

			expect(parseSpy).toHaveBeenCalledTimes(1);
			for (const callableName of ["real-a", "alias-a", "alias-b"]) {
				expect(catalog.get(callableName)?.channels[0]).toMatchObject({
					input_price: 3,
					output_price: 4,
					price_source: "override",
					override_fields: ["input_price", "output_price"],
				});
			}
		} finally {
			parseSpy.mockRestore();
		}
	});

	it("does not mutate channel or alias input ordering", () => {
		const channels = [
			channel("ch-b", [{ id: "b" }]),
			channel("ch-a", [{ id: "a" }]),
		];
		const groups = aliasGroups([
			{
				channelId: "ch-a",
				modelId: "a",
				aliases: ["z-alias", "a-alias"],
			},
		]);

		buildModelCatalog(channels, groups);

		expect(channels.map((entry) => entry.id)).toEqual(["ch-b", "ch-a"]);
		expect(groups.get("ch-a")?.get("a")?.aliases).toEqual([
			"z-alias",
			"a-alias",
		]);
	});
});
