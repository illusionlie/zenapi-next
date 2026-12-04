import type { D1Database } from "@cloudflare/workers-types";
import {
	DEBUG_LOG_FLAG_CACHE_TTL_MS,
	getTtlCache,
	PROXY_SETTINGS_CACHE_TTL_MS,
	type TtlCache,
} from "../utils/cache";
import {
	PROXY_EXTRA_HEADERS_KEY,
	PROXY_REMOVE_HEADERS_KEY,
} from "../utils/proxy-headers";
import { nowIso } from "../utils/time";
import { MODEL_TEST_DEFAULT_PROMPT } from "./model-testing";

const DEFAULT_LOG_RETENTION_DAYS = 30;
const DEFAULT_SESSION_TTL_HOURS = 12;
const RETENTION_KEY = "log_retention_days";
const SESSION_TTL_KEY = "session_ttl_hours";
const ADMIN_PASSWORD_HASH_KEY = "admin_password_hash";

async function readSetting(
	db: D1Database,
	key: string,
): Promise<string | null> {
	const setting = await db
		.prepare("SELECT value FROM settings WHERE key = ?")
		.bind(key)
		.first<{ value?: string }>();
	return setting?.value ? String(setting.value) : null;
}

async function readRawSetting(
	db: D1Database,
	key: string,
): Promise<string | null> {
	const setting = await db
		.prepare("SELECT value FROM settings WHERE key = ?")
		.bind(key)
		.first<{ value?: string | null }>();
	return setting?.value == null ? null : String(setting.value);
}

async function upsertSetting(
	db: D1Database,
	key: string,
	value: string,
): Promise<void> {
	await db
		.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
		)
		.bind(key, value, nowIso())
		.run();
}

/**
 * Atomically replaces a setting only when its stored value still matches the
 * caller's read snapshot. `IS ?` makes the comparison null-safe: a missing key
 * (or a legacy NULL value) matches an expected null without a separate query.
 * Returns false when another writer changed the value after it was read.
 */
export async function compareAndSwapSetting(
	db: D1Database,
	key: string,
	expectedValue: string | null,
	value: string,
): Promise<boolean> {
	const result = await db
		.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE settings.value IS ?",
		)
		.bind(key, value, nowIso(), expectedValue)
		.run();
	return result.meta.changes === 1;
}

/** Raw settings-table read: key → stored value (null for a NULL column). */
export type SettingsRawMap = Record<string, string | null>;

/**
 * Reads the given settings keys with a single `key IN` SQL query.
 * Absent keys are simply missing from the returned map — callers normalize
 * to null when looking values up.
 */
async function readSettingsRawMap(
	db: D1Database,
	keys: readonly string[],
): Promise<SettingsRawMap> {
	const placeholders = keys.map(() => "?").join(", ");
	const result = await db
		.prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
		.bind(...keys)
		.all<{ key: string; value: string | null }>();
	const map: SettingsRawMap = {};
	for (const row of result.results ?? []) {
		map[String(row.key)] = row.value ?? null;
	}
	return map;
}

function parsePositiveNumber(value: string | null, fallback: number): number {
	if (!value) {
		return fallback;
	}
	const parsed = Number(value);
	if (!Number.isNaN(parsed) && parsed > 0) {
		return parsed;
	}
	return fallback;
}

/**
 * Returns the log retention days from settings or default fallback.
 */
export async function getRetentionDays(db: D1Database): Promise<number> {
	const value = await readSetting(db, RETENTION_KEY);
	return parsePositiveNumber(value, DEFAULT_LOG_RETENTION_DAYS);
}

/**
 * Updates the log retention days setting.
 */
export async function setRetentionDays(
	db: D1Database,
	days: number,
): Promise<void> {
	const value = Math.max(1, Math.floor(days)).toString();
	await upsertSetting(db, RETENTION_KEY, value);
}

/**
 * Returns the session TTL hours from settings or default fallback.
 */
export async function getSessionTtlHours(db: D1Database): Promise<number> {
	const value = await readSetting(db, SESSION_TTL_KEY);
	return parsePositiveNumber(value, DEFAULT_SESSION_TTL_HOURS);
}

/**
 * Updates the session TTL hours setting.
 */
export async function setSessionTtlHours(
	db: D1Database,
	hours: number,
): Promise<void> {
	const value = Math.max(1, Math.floor(hours)).toString();
	await upsertSetting(db, SESSION_TTL_KEY, value);
}

/**
 * Returns the admin password hash.
 */
export async function getAdminPasswordHash(
	db: D1Database,
): Promise<string | null> {
	return readSetting(db, ADMIN_PASSWORD_HASH_KEY);
}

/**
 * Updates the admin password hash.
 */
export async function setAdminPasswordHash(
	db: D1Database,
	hash: string,
): Promise<void> {
	if (!hash) {
		return;
	}
	await upsertSetting(db, ADMIN_PASSWORD_HASH_KEY, hash);
}

/**
 * Returns whether the admin password is set.
 */
export async function isAdminPasswordSet(db: D1Database): Promise<boolean> {
	const hash = await getAdminPasswordHash(db);
	return Boolean(hash);
}

const REGISTRATION_MODE_KEY = "registration_mode";
export type RegistrationMode = "open" | "linuxdo_only" | "closed";
const VALID_REGISTRATION_MODES: RegistrationMode[] = [
	"open",
	"linuxdo_only",
	"closed",
];

/**
 * Returns the registration mode setting.
 */
export async function getRegistrationMode(
	db: D1Database,
): Promise<RegistrationMode> {
	const value = await readSetting(db, REGISTRATION_MODE_KEY);
	if (value && VALID_REGISTRATION_MODES.includes(value as RegistrationMode)) {
		return value as RegistrationMode;
	}
	return "open";
}

/**
 * Updates the registration mode setting.
 */
export async function setRegistrationMode(
	db: D1Database,
	mode: RegistrationMode,
): Promise<void> {
	if (!VALID_REGISTRATION_MODES.includes(mode)) {
		return;
	}
	await upsertSetting(db, REGISTRATION_MODE_KEY, mode);
}

/**
 * Loads generic settings as a key/value map.
 */
export async function listSettings(
	db: D1Database,
): Promise<Record<string, string>> {
	const result = await db.prepare("SELECT key, value FROM settings").all();
	const map: Record<string, string> = {};
	for (const row of result.results ?? []) {
		map[String(row.key)] = String(row.value);
	}
	return map;
}

const CHECKIN_REWARD_KEY = "checkin_reward";
const DEFAULT_CHECKIN_REWARD = 0.5;

/**
 * Returns the check-in reward amount from settings or default fallback.
 */
export async function getCheckinReward(db: D1Database): Promise<number> {
	const value = await readSetting(db, CHECKIN_REWARD_KEY);
	return parsePositiveNumber(value, DEFAULT_CHECKIN_REWARD);
}

/**
 * Updates the check-in reward amount setting.
 */
export async function setCheckinReward(
	db: D1Database,
	amount: number,
): Promise<void> {
	const value = Math.max(0.01, amount).toString();
	await upsertSetting(db, CHECKIN_REWARD_KEY, value);
}

const REQUIRE_INVITE_CODE_KEY = "require_invite_code";

/**
 * Returns whether invite code is required for registration.
 */
export async function getRequireInviteCode(db: D1Database): Promise<boolean> {
	const value = await readSetting(db, REQUIRE_INVITE_CODE_KEY);
	return value === "true";
}

/**
 * Updates the require invite code setting.
 */
export async function setRequireInviteCode(
	db: D1Database,
	required: boolean,
): Promise<void> {
	await upsertSetting(db, REQUIRE_INVITE_CODE_KEY, required ? "true" : "false");
}

// LDC Payment settings
const LDC_PAYMENT_ENABLED_KEY = "ldc_payment_enabled";
const LDC_EPAY_PID_KEY = "ldc_epay_pid";
const LDC_EPAY_KEY_KEY = "ldc_epay_key";
const LDC_EPAY_GATEWAY_KEY = "ldc_epay_gateway";
const LDC_EXCHANGE_RATE_KEY = "ldc_exchange_rate";
const DEFAULT_LDC_EPAY_GATEWAY = "https://credit.linux.do/epay";
const DEFAULT_LDC_EXCHANGE_RATE = 0.1;

export async function getLdcPaymentEnabled(db: D1Database): Promise<boolean> {
	const value = await readSetting(db, LDC_PAYMENT_ENABLED_KEY);
	return value === "true";
}

export async function setLdcPaymentEnabled(
	db: D1Database,
	enabled: boolean,
): Promise<void> {
	await upsertSetting(db, LDC_PAYMENT_ENABLED_KEY, enabled ? "true" : "false");
}

export async function getLdcEpayPid(db: D1Database): Promise<string> {
	const value = await readSetting(db, LDC_EPAY_PID_KEY);
	return value ?? "";
}

export async function setLdcEpayPid(
	db: D1Database,
	pid: string,
): Promise<void> {
	await upsertSetting(db, LDC_EPAY_PID_KEY, pid);
}

export async function getLdcEpayKey(db: D1Database): Promise<string> {
	const value = await readSetting(db, LDC_EPAY_KEY_KEY);
	return value ?? "";
}

export async function setLdcEpayKey(
	db: D1Database,
	key: string,
): Promise<void> {
	await upsertSetting(db, LDC_EPAY_KEY_KEY, key);
}

export async function getLdcEpayGateway(db: D1Database): Promise<string> {
	const value = await readSetting(db, LDC_EPAY_GATEWAY_KEY);
	return value || DEFAULT_LDC_EPAY_GATEWAY;
}

export async function setLdcEpayGateway(
	db: D1Database,
	gateway: string,
): Promise<void> {
	await upsertSetting(db, LDC_EPAY_GATEWAY_KEY, gateway);
}

export async function getLdcExchangeRate(db: D1Database): Promise<number> {
	const value = await readSetting(db, LDC_EXCHANGE_RATE_KEY);
	if (!value) return DEFAULT_LDC_EXCHANGE_RATE;
	const parsed = Number(value);
	if (!Number.isNaN(parsed) && parsed > 0) return parsed;
	return DEFAULT_LDC_EXCHANGE_RATE;
}

export async function setLdcExchangeRate(
	db: D1Database,
	rate: number,
): Promise<void> {
	const value = Math.max(0.001, rate).toString();
	await upsertSetting(db, LDC_EXCHANGE_RATE_KEY, value);
}

// Default balance for new users
const DEFAULT_BALANCE_KEY = "default_balance";

/**
 * Returns the default balance for new users.
 */
export async function getDefaultBalance(db: D1Database): Promise<number> {
	const value = await readSetting(db, DEFAULT_BALANCE_KEY);
	if (!value) return 0;
	const parsed = Number(value);
	if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
	return 0;
}

/**
 * Updates the default balance for new users.
 */
export async function setDefaultBalance(
	db: D1Database,
	amount: number,
): Promise<void> {
	const value = Math.max(0, amount).toString();
	await upsertSetting(db, DEFAULT_BALANCE_KEY, value);
}

// Proxy header policy (global inject / remove, raw JSON strings)

/**
 * Returns the global proxy extra headers JSON (empty string if not set).
 */
export async function getProxyExtraHeaders(db: D1Database): Promise<string> {
	const value = await readSetting(db, PROXY_EXTRA_HEADERS_KEY);
	return value ?? "";
}

/**
 * Updates the global proxy extra headers JSON. Pass empty string to clear.
 */
export async function setProxyExtraHeaders(
	db: D1Database,
	value: string,
): Promise<void> {
	await upsertSetting(db, PROXY_EXTRA_HEADERS_KEY, value);
}

/**
 * Returns the global proxy remove headers JSON (empty string if not set).
 */
export async function getProxyRemoveHeaders(db: D1Database): Promise<string> {
	const value = await readSetting(db, PROXY_REMOVE_HEADERS_KEY);
	return value ?? "";
}

/**
 * Updates the global proxy remove headers JSON. Pass empty string to clear.
 */
export async function setProxyRemoveHeaders(
	db: D1Database,
	value: string,
): Promise<void> {
	await upsertSetting(db, PROXY_REMOVE_HEADERS_KEY, value);
}

// Announcement
const ANNOUNCEMENT_KEY = "announcement";

/**
 * Returns the current site announcement text (empty string if not set).
 */
export async function getAnnouncement(db: D1Database): Promise<string> {
	const value = await readSetting(db, ANNOUNCEMENT_KEY);
	return value ?? "";
}

/**
 * Updates the site announcement. Pass empty string to clear.
 */
export async function setAnnouncement(
	db: D1Database,
	text: string,
): Promise<void> {
	await upsertSetting(db, ANNOUNCEMENT_KEY, text);
}

// Model test prompt (default text for channel model testing)
const MODEL_TEST_PROMPT_KEY = "model_test_prompt";

/**
 * Returns the model test prompt from settings, falling back to the built-in
 * default when the key is missing or blank.
 */
export async function getModelTestPrompt(db: D1Database): Promise<string> {
	const value = await readSetting(db, MODEL_TEST_PROMPT_KEY);
	return value && value.trim().length > 0 ? value : MODEL_TEST_DEFAULT_PROMPT;
}

/**
 * Updates the model test prompt. Pass empty string to reset to the default.
 */
export async function setModelTestPrompt(
	db: D1Database,
	text: string,
): Promise<void> {
	await upsertSetting(db, MODEL_TEST_PROMPT_KEY, text);
}

// Proxy retry rounds / delay (global retry behavior for the proxy paths)

export const PROXY_RETRY_ROUNDS_KEY = "proxy_retry_rounds";
export const PROXY_RETRY_DELAY_MS_KEY = "proxy_retry_delay_ms";
export const DEFAULT_PROXY_RETRY_ROUNDS = 2;
export const DEFAULT_PROXY_RETRY_DELAY_MS = 200;
export const MIN_PROXY_RETRY_ROUNDS = 1;
export const MAX_PROXY_RETRY_ROUNDS = 10;
export const MIN_PROXY_RETRY_DELAY_MS = 0;
export const MAX_PROXY_RETRY_DELAY_MS = 60000;

export type ProxyRetryConfig = { rounds: number; delayMs: number };

/** Raw env-var fallback (`PROXY_RETRY_ROUNDS` / `PROXY_RETRY_DELAY_MS`). */
export type ProxyRetryEnvFallback = {
	rounds?: string;
	delayMs?: string;
};

/**
 * Parses a stored/env-provided raw value into a bounded integer.
 * Missing/blank/non-integer input returns null (= fall through the fallback
 * chain); out-of-range integers are clamped into [min, max] instead of
 * failing, so dirty stored values never break proxy requests.
 */
function parseBoundedRetryInt(
	raw: string | null | undefined,
	min: number,
	max: number,
): number | null {
	if (raw === null || raw === undefined || raw === "") {
		return null;
	}
	const parsed = Number(raw);
	if (!Number.isInteger(parsed)) {
		return null;
	}
	return Math.min(max, Math.max(min, parsed));
}

/**
 * Loads the proxy retry configuration (rounds + delay ms) with the fallback
 * chain: settings value → env var fallback → built-in default. Single SQL
 * query with both keys bound (same per-request preheat pattern as
 * loadProxyHeaderPolicy); out-of-range stored values are clamped on read.
 */
export async function loadProxyRetryConfig(
	db: D1Database,
	envFallback?: ProxyRetryEnvFallback,
): Promise<ProxyRetryConfig> {
	const raw = await readSettingsRawMap(db, [
		PROXY_RETRY_ROUNDS_KEY,
		PROXY_RETRY_DELAY_MS_KEY,
	]);
	return resolveProxyRetryConfig(raw, envFallback);
}

/**
 * Pure resolver for the retry config: raw settings map (+ optional env
 * fallback) → config, walking settings → env → default with read-side
 * clamping. Kept DB-free so callers reading the settings table through the
 * shared cached snapshot (loadProxySettingsCached) get the exact same
 * fallback-chain semantics, re-evaluated on every call.
 */
export function resolveProxyRetryConfig(
	raw: SettingsRawMap,
	envFallback?: ProxyRetryEnvFallback,
): ProxyRetryConfig {
	const rounds =
		parseBoundedRetryInt(
			raw[PROXY_RETRY_ROUNDS_KEY] ?? null,
			MIN_PROXY_RETRY_ROUNDS,
			MAX_PROXY_RETRY_ROUNDS,
		) ??
		parseBoundedRetryInt(
			envFallback?.rounds,
			MIN_PROXY_RETRY_ROUNDS,
			MAX_PROXY_RETRY_ROUNDS,
		) ??
		DEFAULT_PROXY_RETRY_ROUNDS;
	const delayMs =
		parseBoundedRetryInt(
			raw[PROXY_RETRY_DELAY_MS_KEY] ?? null,
			MIN_PROXY_RETRY_DELAY_MS,
			MAX_PROXY_RETRY_DELAY_MS,
		) ??
		parseBoundedRetryInt(
			envFallback?.delayMs,
			MIN_PROXY_RETRY_DELAY_MS,
			MAX_PROXY_RETRY_DELAY_MS,
		) ??
		DEFAULT_PROXY_RETRY_DELAY_MS;
	return { rounds, delayMs };
}

/**
 * Updates the proxy retry rounds setting.
 */
export async function setProxyRetryRounds(
	db: D1Database,
	rounds: number,
): Promise<void> {
	await upsertSetting(db, PROXY_RETRY_ROUNDS_KEY, rounds.toString());
}

/**
 * Updates the proxy retry delay (ms) setting.
 */
export async function setProxyRetryDelayMs(
	db: D1Database,
	delayMs: number,
): Promise<void> {
	await upsertSetting(db, PROXY_RETRY_DELAY_MS_KEY, delayMs.toString());
}

// Developer role passthrough normalization (settings 开关：透传路径把
// role:"developer" 原位改名为 "system"，兼容不识别 developer 的上游)

export const DEVELOPER_NORMALIZE_ROLE_KEY = "normalize_developer_role";

/**
 * Pure resolver for the developer-role normalization flag. Two-level chain:
 * a stored value wins only when it is the strict "true"/"false" pair, and a
 * missing or dirty stored value degrades straight to the default false. No
 * env fallback tier (unlike resolveDebugLogFlag): env tiers exist solely to
 * serve the env→settings migration of legacy keys, and this key was born in
 * settings with nothing to migrate — the third tier would be dead weight
 * (settings-config.md 三级链的合法两级退化，读宽写严不变). Kept DB-free so
 * callers reading through the cached snapshot re-evaluate it on every call.
 */
export function resolveDeveloperNormalizeFlag(raw: SettingsRawMap): boolean {
	return (raw[DEVELOPER_NORMALIZE_ROLE_KEY] ?? null) === "true";
}

/**
 * Updates the developer-role normalization flag (stored strictly as
 * "true"/"false").
 */
export async function setDeveloperNormalizeFlag(
	db: D1Database,
	enabled: boolean,
): Promise<void> {
	await upsertSetting(
		db,
		DEVELOPER_NORMALIZE_ROLE_KEY,
		enabled ? "true" : "false",
	);
}

// Client-side rate limiting (token RPM default + IP auth-failure throttle,
// consumed by the tokenAuth hot path; see services/rate-limiter.ts)

export const TOKEN_RPM_DEFAULT_KEY = "token_rpm_default";
export const IP_AUTH_FAIL_LIMIT_KEY = "ip_auth_fail_limit";
export const MIN_RATE_LIMIT_VALUE = 0;
export const MAX_RATE_LIMIT_VALUE = 1_000_000;

export type RateLimitConfig = {
	/** 令牌级 RPM 全局默认（0 = 关闭；NULL rpm_limit 的令牌跟随此值） */
	tokenRpmDefault: number;
	/** 60s 窗口内同 IP 鉴权失败节流阈值（0 = 关闭） */
	ipAuthFailLimit: number;
};

/**
 * Read-side parser for the two rate-limit keys: Number parse, integers only,
 * clamped into [0, MAX]; missing / blank / non-integer / negative values
 * degrade to 0 (= limiter off, fail-open) — the two-level born-in-settings
 * shape of normalize_developer_role (no env tier: nothing was migrated).
 * Kept DB-free so tokenAuth re-evaluates it on every request against the
 * loadProxySettingsCached snapshot.
 */
function parseRateLimitInt(raw: string | null | undefined): number {
	if (raw === null || raw === undefined || raw === "") {
		return 0;
	}
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 0) {
		return 0;
	}
	return Math.min(MAX_RATE_LIMIT_VALUE, parsed);
}

/**
 * Pure resolver for the client-side rate-limit config. The all-default state
 * (both keys missing) yields { 0, 0 } — both limiters off, the exact
 * pre-feature behavior (prd.md acceptance anchor).
 */
export function resolveRateLimitConfig(raw: SettingsRawMap): RateLimitConfig {
	return {
		tokenRpmDefault: parseRateLimitInt(raw[TOKEN_RPM_DEFAULT_KEY] ?? null),
		ipAuthFailLimit: parseRateLimitInt(raw[IP_AUTH_FAIL_LIMIT_KEY] ?? null),
	};
}

/**
 * Uncached read for the admin settings form ("admin form truth", same
 * contract as loadDeveloperNormalizeFlagDirect): a PUT followed by a GET on
 * the same isolate must observe the new value immediately. The /v1 hot path
 * reads the same keys through loadProxySettingsCached (30s staleness bound).
 */
export async function loadRateLimitConfigDirect(
	db: D1Database,
): Promise<RateLimitConfig> {
	const raw = await readSettingsRawMap(db, [
		TOKEN_RPM_DEFAULT_KEY,
		IP_AUTH_FAIL_LIMIT_KEY,
	]);
	return resolveRateLimitConfig(raw);
}

/**
 * Updates the token RPM default setting (write-side strict integer; PUT
 * route validation rejects non-integers / out-of-range before this).
 */
export async function setTokenRpmDefault(
	db: D1Database,
	value: number,
): Promise<void> {
	await upsertSetting(db, TOKEN_RPM_DEFAULT_KEY, value.toString());
}

/**
 * Updates the IP auth-failure throttle limit setting (same write contract).
 */
export async function setIpAuthFailLimit(
	db: D1Database,
	value: number,
): Promise<void> {
	await upsertSetting(db, IP_AUTH_FAIL_LIMIT_KEY, value.toString());
}

// Webhook alerting config (channel failure-rate alerts evaluated by the
// every-5-minutes cron; see services/alerts.ts) + optional daily usage
// report flag. Born in settings with no env tier; the evaluator is a cron
// path (not the request hot path), so these keys are deliberately NOT in
// PROXY_SETTING_KEYS — reads go through the uncached direct loader below
// (design: 评估器走直读).

export const ALERT_FAILURE_RATE_PCT_KEY = "alert_failure_rate_pct";
export const ALERT_MIN_SAMPLES_KEY = "alert_min_samples";
export const ALERT_SILENCE_MINUTES_KEY = "alert_silence_minutes";
export const ALERT_WINDOW_MINUTES_KEY = "alert_window_minutes";
export const DAILY_REPORT_ENABLED_KEY = "daily_report_enabled";

/** 0 = alerting off (still clears stale alert states on evaluation). */
export const MIN_ALERT_FAILURE_RATE_PCT = 0;
export const MAX_ALERT_FAILURE_RATE_PCT = 100;
export const DEFAULT_ALERT_FAILURE_RATE_PCT = 50;
export const MIN_ALERT_MIN_SAMPLES = 0;
export const MAX_ALERT_MIN_SAMPLES = 10_000;
export const DEFAULT_ALERT_MIN_SAMPLES = 5;
export const MIN_ALERT_SILENCE_MINUTES = 1;
export const MAX_ALERT_SILENCE_MINUTES = 1440;
export const DEFAULT_ALERT_SILENCE_MINUTES = 30;
export const MIN_ALERT_WINDOW_MINUTES = 5;
export const MAX_ALERT_WINDOW_MINUTES = 120;
export const DEFAULT_ALERT_WINDOW_MINUTES = 15;

export type AlertConfig = {
	/** 渠道失败率报警阈值百分比；0 = 关闭报警 */
	failureRatePct: number;
	/** 触发报警的最小窗口样本数（防误报） */
	minSamples: number;
	/** 同渠道同类型报警的静默窗口（分钟） */
	silenceMinutes: number;
	/** 失败率评估窗口（分钟） */
	windowMinutes: number;
};

/**
 * Parses one bounded integer settings value (two-level born-in-settings
 * shape, same read-wide posture as parseBoundedRetryInt): missing / blank /
 * non-integer input falls back to the key default; an in-range or out-of-range
 * integer is clamped into [min, max] — dirty stored values never break the
 * evaluator. 0 is a legal stored value where the range allows it (failure
 * rate 0 = alerting off, min samples 0 = no sample floor).
 */
function parseBoundedAlertInt(
	raw: string | null | undefined,
	min: number,
	max: number,
	fallback: number,
): number {
	if (raw === null || raw === undefined || raw === "") {
		return fallback;
	}
	const parsed = Number(raw);
	if (!Number.isInteger(parsed)) {
		return fallback;
	}
	return Math.min(max, Math.max(min, parsed));
}

/**
 * Pure resolver for the four alert-config keys. Kept DB-free for direct
 * unit testing; each key independently falls back to its default and clamps.
 */
export function resolveAlertConfig(raw: SettingsRawMap): AlertConfig {
	return {
		failureRatePct: parseBoundedAlertInt(
			raw[ALERT_FAILURE_RATE_PCT_KEY] ?? null,
			MIN_ALERT_FAILURE_RATE_PCT,
			MAX_ALERT_FAILURE_RATE_PCT,
			DEFAULT_ALERT_FAILURE_RATE_PCT,
		),
		minSamples: parseBoundedAlertInt(
			raw[ALERT_MIN_SAMPLES_KEY] ?? null,
			MIN_ALERT_MIN_SAMPLES,
			MAX_ALERT_MIN_SAMPLES,
			DEFAULT_ALERT_MIN_SAMPLES,
		),
		silenceMinutes: parseBoundedAlertInt(
			raw[ALERT_SILENCE_MINUTES_KEY] ?? null,
			MIN_ALERT_SILENCE_MINUTES,
			MAX_ALERT_SILENCE_MINUTES,
			DEFAULT_ALERT_SILENCE_MINUTES,
		),
		windowMinutes: parseBoundedAlertInt(
			raw[ALERT_WINDOW_MINUTES_KEY] ?? null,
			MIN_ALERT_WINDOW_MINUTES,
			MAX_ALERT_WINDOW_MINUTES,
			DEFAULT_ALERT_WINDOW_MINUTES,
		),
	};
}

/**
 * Uncached read for the alert evaluator and the admin settings form (the
 * evaluator runs on the every-5-minutes cron, not per-request — no TTL
 * cache needed; admin form truth contract identical to
 * loadRateLimitConfigDirect).
 */
export async function loadAlertConfigDirect(
	db: D1Database,
): Promise<AlertConfig> {
	const raw = await readSettingsRawMap(db, [
		ALERT_FAILURE_RATE_PCT_KEY,
		ALERT_MIN_SAMPLES_KEY,
		ALERT_SILENCE_MINUTES_KEY,
		ALERT_WINDOW_MINUTES_KEY,
	]);
	return resolveAlertConfig(raw);
}

/**
 * Pure resolver for the daily usage report flag: strict "true"/"false" pair,
 * missing/dirty values degrade to the default false (same two-level chain as
 * resolveDeveloperNormalizeFlag — no env tier, nothing was migrated).
 */
export function resolveDailyReportFlag(raw: SettingsRawMap): boolean {
	return (raw[DAILY_REPORT_ENABLED_KEY] ?? null) === "true";
}

/** Uncached read of the daily report flag (admin form truth + cron chain). */
export async function loadDailyReportFlagDirect(
	db: D1Database,
): Promise<boolean> {
	const raw = await readSettingsRawMap(db, [DAILY_REPORT_ENABLED_KEY]);
	return resolveDailyReportFlag(raw);
}

/** Updates the daily usage report flag (stored strictly as "true"/"false"). */
export async function setDailyReportFlag(
	db: D1Database,
	enabled: boolean,
): Promise<void> {
	await upsertSetting(db, DAILY_REPORT_ENABLED_KEY, enabled ? "true" : "false");
}

/** Updates the alert failure-rate threshold (0–100, 0 = off). */
export async function setAlertFailureRatePct(
	db: D1Database,
	value: number,
): Promise<void> {
	await upsertSetting(db, ALERT_FAILURE_RATE_PCT_KEY, value.toString());
}

/** Updates the alert minimum-sample floor. */
export async function setAlertMinSamples(
	db: D1Database,
	value: number,
): Promise<void> {
	await upsertSetting(db, ALERT_MIN_SAMPLES_KEY, value.toString());
}

/** Updates the alert silence window (minutes). */
export async function setAlertSilenceMinutes(
	db: D1Database,
	value: number,
): Promise<void> {
	await upsertSetting(db, ALERT_SILENCE_MINUTES_KEY, value.toString());
}

/** Updates the alert evaluation window (minutes). */
export async function setAlertWindowMinutes(
	db: D1Database,
	value: number,
): Promise<void> {
	await upsertSetting(db, ALERT_WINDOW_MINUTES_KEY, value.toString());
}

// Channel active health probe (the */5 cron tick scheduler in
// services/channel-probe.ts consumes the interval; the per-channel
// probe_enabled switch lives on the channels table, not here)

export const PROBE_INTERVAL_MINUTES_KEY = "probe_interval_minutes";
/** 0 = 全局总闸关闭（即使渠道开了探测也不跑） */
export const MIN_PROBE_INTERVAL_MINUTES = 0;
export const MAX_PROBE_INTERVAL_MINUTES = 1440;
export const DEFAULT_PROBE_INTERVAL_MINUTES = 30;

/**
 * Pure resolver for the probe interval: two-level born-in-settings shape
 * (same posture as the alert keys — no env tier, nothing was migrated).
 * Missing / blank / non-integer input falls back to the 30-minute default;
 * an in-range or out-of-range integer is clamped into [0, 1440] — 0 is a
 * legal stored value (the global off switch), not dirt. Kept DB-free for
 * direct unit testing.
 */
export function resolveProbeIntervalMinutes(raw: SettingsRawMap): number {
	return parseBoundedAlertInt(
		raw[PROBE_INTERVAL_MINUTES_KEY] ?? null,
		MIN_PROBE_INTERVAL_MINUTES,
		MAX_PROBE_INTERVAL_MINUTES,
		DEFAULT_PROBE_INTERVAL_MINUTES,
	);
}

/**
 * Uncached read for the probe scheduler and the admin settings form ("admin
 * form truth", same contract as loadAlertConfigDirect): the scheduler runs on
 * the every-5-minutes cron tick, not per-request — no TTL cache needed.
 */
export async function loadProbeIntervalMinutesDirect(
	db: D1Database,
): Promise<number> {
	const raw = await readSettingsRawMap(db, [PROBE_INTERVAL_MINUTES_KEY]);
	return resolveProbeIntervalMinutes(raw);
}

/** Updates the probe interval setting (write-side strict integer; the PUT
 * route validation rejects non-integers / out-of-range before this). */
export async function setProbeIntervalMinutes(
	db: D1Database,
	value: number,
): Promise<void> {
	await upsertSetting(db, PROBE_INTERVAL_MINUTES_KEY, value.toString());
}

// Stats rollup retention (usage_stats_daily prune horizon consumed by the
// daily 03:17 UTC cron in services/usage-stats.ts). Deliberately independent
// of log_retention_days — that key governs the raw usage_logs prune only.
// Born in settings with no env tier, and the cron path is cold (once a day),
// so the key is NOT in PROXY_SETTING_KEYS — reads go through the uncached
// getter below (same posture as the alert / probe cron keys).

export const STATS_RETENTION_KEY = "stats_retention_days";
export const MIN_STATS_RETENTION_DAYS = 1;
export const MAX_STATS_RETENTION_DAYS = 365;
/** 180 = the pre-feature hard-coded horizon; a missing key keeps the exact
 * pre-feature behavior (prd AC2, migration 0026's original 180d retention). */
export const DEFAULT_STATS_RETENTION_DAYS = 180;

/**
 * Returns the stats rollup retention days from settings, falling back to the
 * 180-day default (same readSetting shape as getRetentionDays). Read-side
 * lenient: missing / blank / non-integer values degrade to the default, an
 * out-of-range integer is clamped into [1, 365] (write-side strictness plus
 * this clamp = the settings-config.md matrix; dirty hand-edited rows never
 * break the cron prune).
 */
export async function getStatsRetentionDays(db: D1Database): Promise<number> {
	const value = await readSetting(db, STATS_RETENTION_KEY);
	return parseBoundedAlertInt(
		value,
		MIN_STATS_RETENTION_DAYS,
		MAX_STATS_RETENTION_DAYS,
		DEFAULT_STATS_RETENTION_DAYS,
	);
}

/** Updates the stats rollup retention setting (write-side strict 1–365
 * integer; the PUT route validation rejects anything else before this). */
export async function setStatsRetentionDays(
	db: D1Database,
	days: number,
): Promise<void> {
	await upsertSetting(db, STATS_RETENTION_KEY, days.toString());
}

// Cache token billing ratios (cache read/write price = input_price × ratio;
// consumed by the post-response billing path in routes/proxy.ts and
// routes/anthropic-proxy.ts). Born in settings with no env tier.

export const CACHE_READ_RATIO_KEY = "cache_read_ratio";
export const CACHE_WRITE_RATIO_KEY = "cache_write_ratio";
export const MIN_CACHE_RATIO = 0;
export const MAX_CACHE_RATIO = 100;
export const DEFAULT_CACHE_RATIO = 1;

export type CacheRatioConfig = {
	/** 缓存读价 = input_price × readRatio（0 = 缓存读免费，合法存储值） */
	readRatio: number;
	/** 缓存写价 = input_price × writeRatio（1.25 等小数合法，写倍率可 >1） */
	writeRatio: number;
};

/**
 * Parses one cache-ratio settings value: missing / blank / non-numeric /
 * non-finite / negative input degrades to the default 1 (full input price —
 * the pre-feature behavior), an in-range or out-of-range non-negative number
 * is clamped into [0, 100]. Fractions are legal (write ratio 1.25); 0 is a
 * legal stored value (cache free), not dirt.
 */
function parseCacheRatio(raw: string | null | undefined): number {
	if (raw === null || raw === undefined || raw === "") {
		return DEFAULT_CACHE_RATIO;
	}
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) {
		return DEFAULT_CACHE_RATIO;
	}
	return Math.min(MAX_CACHE_RATIO, parsed);
}

/**
 * Pure resolver for the cache-ratio pair. Kept DB-free so the post-response
 * billing paths re-evaluate it on every call against the
 * loadProxySettingsCached snapshot.
 */
export function resolveCacheRatioConfig(raw: SettingsRawMap): CacheRatioConfig {
	return {
		readRatio: parseCacheRatio(raw[CACHE_READ_RATIO_KEY] ?? null),
		writeRatio: parseCacheRatio(raw[CACHE_WRITE_RATIO_KEY] ?? null),
	};
}

/**
 * Uncached read for the admin settings form ("admin form truth", same
 * contract as loadRateLimitConfigDirect): a PUT followed by a GET on the
 * same isolate must observe the new value immediately. The billing paths
 * read the same keys through loadProxySettingsCached (30s staleness bound).
 */
export async function loadCacheRatioConfigDirect(
	db: D1Database,
): Promise<CacheRatioConfig> {
	const raw = await readSettingsRawMap(db, [
		CACHE_READ_RATIO_KEY,
		CACHE_WRITE_RATIO_KEY,
	]);
	return resolveCacheRatioConfig(raw);
}

/** Updates the cache-read ratio setting (write-side strict validation; the
 * PUT route rejects non-numeric / negative / out-of-range before this). */
export async function setCacheReadRatio(
	db: D1Database,
	value: number,
): Promise<void> {
	await upsertSetting(db, CACHE_READ_RATIO_KEY, value.toString());
}

/** Updates the cache-write ratio setting (same write contract). */
export async function setCacheWriteRatio(
	db: D1Database,
	value: number,
): Promise<void> {
	await upsertSetting(db, CACHE_WRITE_RATIO_KEY, value.toString());
}

// Model default prices (raw JSON; validation lives in services/model-pricing.ts)

export const MODEL_DEFAULT_PRICES_KEY = "model_default_prices";

/** Reads the serialized model default-price map (null when unset). */
export async function getModelDefaultPrices(
	db: D1Database,
): Promise<string | null> {
	return readRawSetting(db, MODEL_DEFAULT_PRICES_KEY);
}

/** Stores an already validated/serialized model default-price map. */
export async function setModelDefaultPrices(
	db: D1Database,
	value: string,
): Promise<void> {
	await upsertSetting(db, MODEL_DEFAULT_PRICES_KEY, value);
}

// Proxy runtime settings snapshot (header policy ×2 + retry ×2 + developer
// normalize flag + client rate limits ×2 + cache billing ratios ×2 + model
// default prices, cached read)

/**
 * The ten settings keys the proxy hot path consumes, read in one query:
 * global header policy (extra/remove) + retry config (rounds/delay) + the
 * developer-role normalization flag + the client rate-limit pair
 * (token RPM default, IP auth-failure limit) + the cache billing ratio pair +
 * the model default-price map.
 */
export const PROXY_SETTING_KEYS = [
	PROXY_EXTRA_HEADERS_KEY,
	PROXY_REMOVE_HEADERS_KEY,
	PROXY_RETRY_ROUNDS_KEY,
	PROXY_RETRY_DELAY_MS_KEY,
	DEVELOPER_NORMALIZE_ROLE_KEY,
	TOKEN_RPM_DEFAULT_KEY,
	IP_AUTH_FAIL_LIMIT_KEY,
	CACHE_READ_RATIO_KEY,
	CACHE_WRITE_RATIO_KEY,
	MODEL_DEFAULT_PRICES_KEY,
] as const;

const PROXY_SETTINGS_CACHE_KEY = "proxy";

/**
 * Per-db cache registry. Production binds one D1Database object per isolate,
 * so entries persist across requests; tests pass distinct mock dbs and never
 * share cached state.
 */
const proxySettingsCaches = new WeakMap<D1Database, TtlCache<SettingsRawMap>>();

/**
 * Loads the ten proxy runtime settings keys with a single SQL query,
 * memoized PROXY_SETTINGS_CACHE_TTL_MS per db binding. Only the raw
 * settings-table read is cached — callers re-run the pure fallback-chain /
 * clamp / fail-open parsers (resolveProxyRetryConfig,
 * parseHeaderPolicyFromRaw, resolveRateLimitConfig,
 * resolveCacheRatioConfig, parseModelDefaultPrices) on every call, so the
 * tiered fallback semantics are untouched. Management edits become visible
 * within the TTL window (documented staleness bound, AGENTS §8).
 */
export async function loadProxySettingsCached(
	db: D1Database,
): Promise<SettingsRawMap> {
	const cache = getTtlCache(
		proxySettingsCaches,
		db,
		PROXY_SETTINGS_CACHE_TTL_MS,
	);
	const hit = cache.get(PROXY_SETTINGS_CACHE_KEY);
	if (hit !== undefined) {
		return hit;
	}
	const raw = await readSettingsRawMap(db, PROXY_SETTING_KEYS);
	cache.set(PROXY_SETTINGS_CACHE_KEY, raw);
	return raw;
}

// Turnstile (login/register human verification)

export const TURNSTILE_ENABLED_KEY = "turnstile_enabled";
export const TURNSTILE_SITE_KEY_KEY = "turnstile_site_key";
export const TURNSTILE_SECRET_KEY_KEY = "turnstile_secret_key";

export type TurnstileKeysConfig = {
	/** 存储态开关（严格 "true" 才为 true；脏值一律视为未启用） */
	enabled: boolean;
	siteKey: string;
	secretKey: string;
};

/**
 * Loads the three turnstile settings keys with a single SQL query
 * (same `key IN` pattern as loadProxyRetryConfig). Read-side lenient:
 * missing keys / dirty values degrade to disabled + empty keys.
 */
export async function getTurnstileConfig(
	db: D1Database,
): Promise<TurnstileKeysConfig> {
	const result = await db
		.prepare("SELECT key, value FROM settings WHERE key IN (?, ?, ?)")
		.bind(
			TURNSTILE_ENABLED_KEY,
			TURNSTILE_SITE_KEY_KEY,
			TURNSTILE_SECRET_KEY_KEY,
		)
		.all<{ key: string; value: string | null }>();
	let enabledRaw: string | null = null;
	let siteKey = "";
	let secretKey = "";
	for (const row of result.results ?? []) {
		if (row.key === TURNSTILE_ENABLED_KEY) {
			enabledRaw = row.value ?? null;
		} else if (row.key === TURNSTILE_SITE_KEY_KEY) {
			siteKey = row.value ?? "";
		} else if (row.key === TURNSTILE_SECRET_KEY_KEY) {
			secretKey = row.value ?? "";
		}
	}
	return { enabled: enabledRaw === "true", siteKey, secretKey };
}

/**
 * Updates the turnstile enabled flag.
 */
export async function setTurnstileEnabled(
	db: D1Database,
	enabled: boolean,
): Promise<void> {
	await upsertSetting(db, TURNSTILE_ENABLED_KEY, enabled ? "true" : "false");
}

/**
 * Updates the turnstile site key. Pass empty string to clear.
 */
export async function setTurnstileSiteKey(
	db: D1Database,
	siteKey: string,
): Promise<void> {
	await upsertSetting(db, TURNSTILE_SITE_KEY_KEY, siteKey);
}

/**
 * Updates the turnstile secret key. Pass empty string to clear.
 */
export async function setTurnstileSecretKey(
	db: D1Database,
	secretKey: string,
): Promise<void> {
	await upsertSetting(db, TURNSTILE_SECRET_KEY_KEY, secretKey);
}

// Debug request body log (index.ts [request] middleware two-state switch)

export const DEBUG_REQUEST_BODY_LOG_KEY = "debug_request_body_log";

/** Raw env-var fallback (`DEBUG_REQUEST_BODY_LOG`). */
export type DebugLogEnvFallback = { debugRequestLog?: string };

const debugLogFlagCaches = new WeakMap<D1Database, TtlCache<SettingsRawMap>>();

/**
 * Env truthiness ("1" / "true" / "yes", case-insensitive) — same convention
 * as the TURNSTILE_DISABLED escape hatch (services/turnstile.ts).
 */
function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) {
		return false;
	}
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

/**
 * Pure resolver for the debug request body log flag, walking the standard
 * three-level fallback chain (settings-config.md): a stored settings value
 * wins when it parses as a strict boolean ("true"); a missing or dirty stored
 * value falls through to the env truthy check; otherwise the built-in default
 * false. Kept DB-free so callers reading through the cached snapshot get the
 * exact same chain semantics, re-evaluated on every call.
 */
export function resolveDebugLogFlag(
	raw: SettingsRawMap,
	envFallback?: DebugLogEnvFallback,
): boolean {
	const stored = raw[DEBUG_REQUEST_BODY_LOG_KEY] ?? null;
	if (stored === "true") {
		return true;
	}
	if (stored === "false") {
		return false;
	}
	// Missing or dirty stored value: keep walking the chain (env → default
	// false), same read-wide degradation as the numeric settings resolvers.
	return isTruthyEnvFlag(envFallback?.debugRequestLog);
}

/**
 * Loads the debug request body log flag with the settings → env → false
 * fallback chain, memoizing only the raw settings-table read per db binding
 * for DEBUG_LOG_FLAG_CACHE_TTL_MS (same cached-raw + pure-parse split as
 * loadProxySettingsCached — the middleware runs on every request before any
 * route, so the flag read must not add a per-request D1 round trip). The
 * management PUT becomes visible within the TTL window (documented staleness
 * bound, AGENTS §8).
 */
export async function loadDebugLogFlag(
	db: D1Database,
	envFallback?: DebugLogEnvFallback,
): Promise<boolean> {
	const cache = getTtlCache(
		debugLogFlagCaches,
		db,
		DEBUG_LOG_FLAG_CACHE_TTL_MS,
	);
	const hit = cache.get(DEBUG_REQUEST_BODY_LOG_KEY);
	let raw: SettingsRawMap;
	if (hit !== undefined) {
		raw = hit;
	} else {
		raw = await readSettingsRawMap(db, [DEBUG_REQUEST_BODY_LOG_KEY]);
		cache.set(DEBUG_REQUEST_BODY_LOG_KEY, raw);
	}
	return resolveDebugLogFlag(raw, envFallback);
}

/**
 * Uncached read for the admin settings form — the "admin form truth" posture
 * (same contract as loadProxyRetryConfig): a PUT followed by a GET on the same
 * isolate must observe the new value immediately, so this variant bypasses the
 * debugLogFlagCaches TTL memoization that serves the /v1 hot-path middleware.
 * Fallback-chain semantics are identical to loadDebugLogFlag.
 */
export async function loadDebugLogFlagDirect(
	db: D1Database,
	envFallback?: DebugLogEnvFallback,
): Promise<boolean> {
	const raw = await readSettingsRawMap(db, [DEBUG_REQUEST_BODY_LOG_KEY]);
	return resolveDebugLogFlag(raw, envFallback);
}

/**
 * Updates the debug request body log flag (stored strictly as "true"/"false").
 */
export async function setDebugRequestBodyLog(
	db: D1Database,
	enabled: boolean,
): Promise<void> {
	await upsertSetting(
		db,
		DEBUG_REQUEST_BODY_LOG_KEY,
		enabled ? "true" : "false",
	);
}

/**
 * Uncached read for the admin settings form — the "admin form truth" posture
 * (same contract as loadDebugLogFlagDirect): a PUT followed by a GET on the
 * same isolate must observe the new value immediately, so this variant
 * bypasses the loadProxySettingsCached TTL memoization that serves the proxy
 * hot path (30s staleness window). Resolver semantics are identical to
 * resolveDeveloperNormalizeFlag (two-level chain, no env fallback).
 */
export async function loadDeveloperNormalizeFlagDirect(
	db: D1Database,
): Promise<boolean> {
	const raw = await readSettingsRawMap(db, [DEVELOPER_NORMALIZE_ROLE_KEY]);
	return resolveDeveloperNormalizeFlag(raw);
}
