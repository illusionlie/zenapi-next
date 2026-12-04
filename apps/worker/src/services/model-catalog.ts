import { extractModelPricings, type ModelPricing } from "./channel-models";
import {
	type ModelDefaultPrices,
	type ModelPriceField,
	type ModelPriceSource,
	resolveEffectiveModelPriceWithOverride,
} from "./model-pricing";

export type ModelCatalogChannelInput = {
	id: string;
	name: string;
	models_json?: string | null;
};

export type ChannelAliasGroups = Map<
	string,
	Map<string, { aliases: string[]; alias_only: boolean }>
>;

export type ModelCatalogChannel = {
	id: string;
	name: string;
	input_price: number | null;
	output_price: number | null;
	cache_read_price: number | null;
	cache_write_price: number | null;
	price_source: ModelPriceSource;
	override_fields: ModelPriceField[];
};

export type ModelCatalogEntry = {
	realModelId: string | null;
	channels: ModelCatalogChannel[];
};

export type ModelCatalog = Map<string, ModelCatalogEntry>;

type RouteKind = "native" | "alias";

type CatalogRoute = {
	channel: ModelCatalogChannelInput;
	realModelId: string;
	kind: RouteKind;
};

type RouteMap = Map<string, Map<string, CatalogRoute>>;

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function preferRoute(
	current: CatalogRoute | undefined,
	candidate: CatalogRoute,
): CatalogRoute {
	if (!current) return candidate;
	if (current.kind !== candidate.kind) {
		return candidate.kind === "alias" ? candidate : current;
	}
	return compareText(candidate.realModelId, current.realModelId) < 0
		? candidate
		: current;
}

function addRoute(
	routes: RouteMap,
	callableName: string,
	route: CatalogRoute,
): void {
	let channelRoutes = routes.get(callableName);
	if (!channelRoutes) {
		channelRoutes = new Map();
		routes.set(callableName, channelRoutes);
	}
	channelRoutes.set(
		route.channel.id,
		preferRoute(channelRoutes.get(route.channel.id), route),
	);
}

/**
 * Builds the callable model catalog shared by the admin, public and user list
 * endpoints. Route identity and pricing are resolved per channel: aliases beat
 * native identities, and multiple alias targets use the lexicographically
 * smallest real model ID. Channel prices still use that channel's actual real
 * model ID rather than the catalog-level display target.
 */
export function buildModelCatalog(
	channels: readonly ModelCatalogChannelInput[],
	aliasGroups: ChannelAliasGroups,
	defaultPrices?: ModelDefaultPrices | null,
): ModelCatalog {
	const routes: RouteMap = new Map();
	const pricingByChannel = new Map<string, Map<string, ModelPricing>>();
	const sortedChannels = [...channels].sort((left, right) =>
		compareText(left.id, right.id),
	);

	for (const channel of sortedChannels) {
		const parsedModels = extractModelPricings(channel);
		const pricingByModel = new Map<string, ModelPricing>();
		for (const model of parsedModels) {
			// The legacy lookup uses the first matching entry, including when a
			// channel contains duplicate model IDs.
			if (!pricingByModel.has(model.id)) pricingByModel.set(model.id, model);
		}
		pricingByChannel.set(channel.id, pricingByModel);

		const models = parsedModels
			.filter((model) => model.enabled !== false)
			.sort((left, right) => compareText(left.id, right.id));
		const channelAliases = aliasGroups.get(channel.id);

		for (const model of models) {
			const aliasInfo = channelAliases?.get(model.id);
			if (!aliasInfo?.alias_only) {
				addRoute(routes, model.id, {
					channel,
					realModelId: model.id,
					kind: "native",
				});
			}

			for (const alias of [...(aliasInfo?.aliases ?? [])].sort(compareText)) {
				addRoute(routes, alias, {
					channel,
					realModelId: model.id,
					kind: "alias",
				});
			}
		}
	}

	const catalog: ModelCatalog = new Map();
	for (const callableName of [...routes.keys()].sort(compareText)) {
		const channelRoutes = routes.get(callableName);
		if (!channelRoutes) continue;

		const sortedRoutes = [...channelRoutes.values()].sort((left, right) =>
			compareText(left.channel.id, right.channel.id),
		);
		let realModelId: string | null = null;
		for (const route of sortedRoutes) {
			if (route.kind !== "alias") continue;
			if (
				realModelId === null ||
				compareText(route.realModelId, realModelId) < 0
			) {
				realModelId = route.realModelId;
			}
		}

		const channelInfos = sortedRoutes.map((route) => {
			const effective = resolveEffectiveModelPriceWithOverride({
				override: pricingByChannel
					.get(route.channel.id)
					?.get(route.realModelId),
				modelId: route.realModelId,
				defaultPrices,
			});
			return {
				id: route.channel.id,
				name: route.channel.name,
				input_price: effective.price?.input_price ?? null,
				output_price: effective.price?.output_price ?? null,
				cache_read_price: effective.price?.cache_read_price ?? null,
				cache_write_price: effective.price?.cache_write_price ?? null,
				price_source: effective.price_source,
				override_fields: effective.override_fields,
			};
		});

		catalog.set(callableName, { realModelId, channels: channelInfos });
	}

	return catalog;
}
