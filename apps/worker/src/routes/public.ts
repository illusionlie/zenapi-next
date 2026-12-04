import { Hono } from "hono";
import type { AppEnv } from "../env";
import { listActiveChannels } from "../services/channel-repo";
import { loadAllChannelAliasesGrouped } from "../services/model-aliases";
import { buildModelCatalog } from "../services/model-catalog";
import { parseModelDefaultPrices } from "../services/model-pricing";
import {
	getAnnouncement,
	getLdcPaymentEnabled,
	getModelDefaultPrices,
	getRegistrationMode,
	getRequireInviteCode,
	getTurnstileConfig,
} from "../services/settings";
import { isTurnstileEnforced } from "../services/turnstile";

const publicRoutes = new Hono<AppEnv>();

/**
 * Lightweight site info endpoint — always accessible.
 */
publicRoutes.get("/site-info", async (c) => {
	const registrationMode = await getRegistrationMode(c.env.DB);
	const linuxdoEnabled = Boolean(c.env.LINUXDO_CLIENT_ID);
	const requireInviteCode = await getRequireInviteCode(c.env.DB);
	const ldcPaymentEnabled = await getLdcPaymentEnabled(c.env.DB);
	const announcement = await getAnnouncement(c.env.DB);
	const turnstileConfig = await getTurnstileConfig(c.env.DB);
	const turnstileEnabled = isTurnstileEnforced(
		turnstileConfig,
		c.env.TURNSTILE_DISABLED,
	);
	return c.json({
		registration_mode: registrationMode,
		linuxdo_enabled: linuxdoEnabled,
		require_invite_code: requireInviteCode,
		ldc_payment_enabled: ldcPaymentEnabled,
		announcement,
		// 有效启用判定（含 TURNSTILE_DISABLED 与键完整性）；secret 永不下发
		turnstile_enabled: turnstileEnabled,
		turnstile_site_key: turnstileEnabled ? turnstileConfig.siteKey : "",
	});
});

/**
 * Public models endpoint — show models with prices and channel names.
 */
publicRoutes.get("/models", async (c) => {
	const [channels, aliasGroups, defaultPricesRaw] = await Promise.all([
		listActiveChannels(c.env.DB),
		loadAllChannelAliasesGrouped(c.env.DB),
		getModelDefaultPrices(c.env.DB),
	]);
	const catalog = buildModelCatalog(
		channels,
		aliasGroups,
		parseModelDefaultPrices(defaultPricesRaw),
	);

	const models = [...catalog].map(([id, entry]) => ({
		id,
		channels: entry.channels.map(
			({
				id: channelId,
				name,
				input_price,
				output_price,
				cache_read_price,
				cache_write_price,
			}) => ({
				id: channelId,
				name,
				input_price,
				output_price,
				cache_read_price,
				cache_write_price,
			}),
		),
	}));

	return c.json({ models });
});

export default publicRoutes;
