import type { D1Database } from "@cloudflare/workers-types";
import {
	parseDisguiseHeaders,
	resolveDisguiseTemplate,
} from "../utils/client-disguise";
import { safeJsonParse } from "../utils/json";
import { nowIso } from "../utils/time";
import {
	extractModelPricings,
	type ModelPricing,
	modelsToJson,
	normalizeModelsInput,
} from "./channel-models";
import {
	type EndpointBaseUrlSource,
	resolveEndpointBaseUrl,
} from "./channel-routing";
import type { ChannelApiFormat } from "./channel-types";

export type ChannelFormatProbe = {
	api_format: ChannelApiFormat;
	ok: boolean;
	model_count: number;
	error?: string;
};

export type ChannelTestResult = {
	ok: boolean;
	elapsed: number;
	models: string[];
	payload?: unknown[] | { data?: unknown[] };
	/** 部分格式探测失败时的警告（"{format}: {原因}"）；全部成功时缺席 */
	probe_warnings?: string[];
	/** 逐格式探测结果（多格式渠道按声明格式逐项给出） */
	results?: ChannelFormatProbe[];
};

type SingleProbeSuccess = {
	ok: true;
	models: string[];
	payload?: unknown[] | { data?: unknown[] };
};

type SingleProbeFailure = { ok: false; error: string };

/** A models-list response body as the probes read it (array or `{ data }`). */
type ModelsListPayload = unknown[] | { data?: unknown[] };

/**
 * Gemini `models.list` 条目 → 模型 id：`name` 剥 `models/` 前缀（任务 11-06
 * design D8）。没有可用 name 的条目跳过（null）。
 */
function geminiListModelId(item: unknown): string | null {
	const name =
		item !== null && typeof item === "object" && !Array.isArray(item)
			? (item as { name?: unknown }).name
			: item;
	if (typeof name !== "string") {
		return null;
	}
	const id = name.startsWith("models/") ? name.slice("models/".length) : name;
	return id.trim() === "" ? null : id;
}

/**
 * 单格式探测：URL / 头规则与既有单格式实现逐字保持。
 * baseUrl 前缀经 resolveEndpointBaseUrl 按格式解析（无覆盖时与既有
 * 逐字行为一致；有 endpoint_overrides 覆盖时命中该格式专用端点）。
 * 语义与现状一致——服务器有响应（任意状态码）即视为可达（该格式探测
 * 成功，模型列表可能为空）；仅网络层失败（fetch reject）才算该格式失败。
 * 伪装头对所有格式生效，但全局头策略从不在此生效（spec：探测不得收敛到
 * applyHeaderPolicy——避免全局注入/剔除泄漏进探测）。
 * gemini 格式（任务 11-06 design D8）：`GET {base}/models`（base 含版本路径），
 * 鉴权头**只发 `x-goog-api-key`**（不双发 Authorization / x-api-key——两者并存
 * 时上游的行为无文档陈述，不引入未核验行为；也免得 key 进 URL 日志）；响应
 * 识别 `{ models: [{ name: "models/<id>" }] }`，剥前缀后以 `{ data: [{ id }] }`
 * 形态返回——下游（channels / newapiChannels 的 models_json 落库）读的是
 * `payload.data`，原样透传 Gemini 形态会把模型列表写成空数组。
 */
async function probeChannelFormat(
	row: EndpointBaseUrlSource,
	apiKey: string,
	format: ChannelApiFormat,
	customHeadersJson: string | null | undefined,
	disguiseHeadersJson: string | null | undefined,
): Promise<SingleProbeSuccess | SingleProbeFailure> {
	// custom：resolver 返回 base_url 原样（不接受覆盖），与既有行为一致
	const baseUrl = resolveEndpointBaseUrl(row, format);
	let target: string;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};

	if (format === "custom") {
		target = baseUrl;
	} else if (
		format === "openai" ||
		format === "responses" ||
		format === "gemini"
	) {
		// openai / responses / gemini format: base_url already includes version
		// path (e.g. /v1, /v1beta)
		target = `${baseUrl}/models`;
	} else {
		// anthropic format: resolver already stripped /v1, then add /v1/models
		target = `${baseUrl}/v1/models`;
	}

	if (format === "anthropic") {
		headers["x-api-key"] = apiKey;
		headers["anthropic-version"] = "2023-06-01";
	} else if (format === "gemini") {
		headers["x-goog-api-key"] = apiKey;
	} else {
		headers.Authorization = `Bearer ${apiKey}`;
		headers["x-api-key"] = apiKey;
	}

	// Disguise headers first, channel-level custom headers after (same
	// "later applier wins" order as the proxy chain); malformed disguise
	// JSON is treated as empty config (fail-open). Disguise values go
	// through template resolution (per-probe freshness); custom headers
	// below stay literal.
	const disguiseHeaders = parseDisguiseHeaders(disguiseHeadersJson);
	for (const [key, value] of Object.entries(disguiseHeaders)) {
		headers[key] = resolveDisguiseTemplate(value);
	}

	if (format === "custom" && customHeadersJson) {
		const custom = safeJsonParse<Record<string, string>>(customHeadersJson, {});
		for (const [key, value] of Object.entries(custom)) {
			headers[key] = value;
		}
	}

	try {
		const response = await fetch(target, { method: "GET", headers });

		if (!response.ok) {
			// Server responded — channel is reachable, just no model list
			return { ok: true, models: [] };
		}

		const rawPayload = (await response
			.json()
			.catch(() => ({ data: [] }))) as unknown;
		if (format === "gemini") {
			// Gemini models.list: { models: [{ name: "models/<id>", … }] }. The
			// ids come back in the `{ data: [{ id }] }` shape every consumer of
			// `payload` already reads (see the doc comment). Anything else
			// (non-JSON, another shape) is a reachable upstream with no list.
			const body = rawPayload as { models?: unknown } | null;
			const listed =
				body !== null &&
				typeof body === "object" &&
				!Array.isArray(body) &&
				Array.isArray(body.models)
					? (body.models as unknown[])
					: [];
			const models = listed
				.map(geminiListModelId)
				.filter((id): id is string => id !== null);
			return {
				ok: true,
				models,
				payload: { data: models.map((id) => ({ id })) },
			};
		}
		const payload = rawPayload as ModelsListPayload;
		const models = normalizeModelsInput(
			Array.isArray(payload) ? payload : (payload.data ?? payload),
		);
		return { ok: true, models, payload };
	} catch (error) {
		// Network error — this format's probe failed
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Tests channel connectivity by probing each declared API format.
 * - custom 只能独占（写侧校验保证），单独探测 base_url 本身；
 *   其余格式经 Promise.allSettled 逐个探测，逐格式解析各自端点
 *   （endpointOverridesJson 提供该渠道的每格式端点覆盖，缺省 = 无覆盖，
 *   全部走 base_url 推导）。
 * - 成功结果按模型 id 去重取并集（按声明顺序先到先得）。
 * - 部分失败不整体失败：结果附 probe_warnings（含失败格式与原因）。
 * - 全部失败（所有探测均网络层失败）→ 整体 ok:false，与既有单格式
 *   「网络不可达」语义一致，路由侧继续走 502 channel_unreachable。
 */
export async function fetchChannelModels(
	baseUrl: string,
	apiKey: string,
	apiFormats: ChannelApiFormat[],
	customHeadersJson?: string | null,
	disguiseHeadersJson?: string | null,
	endpointOverridesJson?: string | null,
): Promise<ChannelTestResult> {
	const nonCustom = apiFormats.filter((format) => format !== "custom");
	const probeFormats: ChannelApiFormat[] =
		nonCustom.length > 0 ? nonCustom : ["custom"];

	const row: EndpointBaseUrlSource = {
		base_url: baseUrl,
		endpoint_overrides: endpointOverridesJson ?? null,
	};

	const start = Date.now();
	const settled = await Promise.allSettled(
		probeFormats.map((format) =>
			probeChannelFormat(
				row,
				apiKey,
				format,
				customHeadersJson,
				disguiseHeadersJson,
			),
		),
	);
	const elapsed = Date.now() - start;

	const results: ChannelFormatProbe[] = [];
	const warnings: string[] = [];
	const models: string[] = [];
	const seen = new Set<string>();
	let firstPayload: unknown[] | { data?: unknown[] } | undefined;
	let firstError: string | null = null;

	for (let i = 0; i < probeFormats.length; i++) {
		const format = probeFormats[i];
		const outcome = settled[i];
		// probeChannelFormat 自捕获网络错误，reject 分支纯防御
		const probe: SingleProbeSuccess | SingleProbeFailure =
			outcome.status === "fulfilled"
				? outcome.value
				: {
						ok: false,
						error:
							outcome.reason instanceof Error
								? outcome.reason.message
								: String(outcome.reason),
					};
		if (probe.ok) {
			results.push({
				api_format: format,
				ok: true,
				model_count: probe.models.length,
			});
			for (const model of probe.models) {
				if (!seen.has(model)) {
					seen.add(model);
					models.push(model);
				}
			}
			if (probe.payload !== undefined && firstPayload === undefined) {
				firstPayload = probe.payload;
			}
		} else {
			results.push({
				api_format: format,
				ok: false,
				model_count: 0,
				error: probe.error,
			});
			warnings.push(`${format}: ${probe.error}`);
			if (firstError === null) {
				firstError = probe.error;
			}
		}
	}

	const allFailed = results.every((entry) => !entry.ok);
	if (allFailed) {
		return {
			ok: false,
			elapsed,
			models: [],
			probe_warnings: warnings,
			results,
		};
	}

	return {
		ok: true,
		elapsed,
		models,
		payload: firstPayload,
		...(warnings.length > 0 ? { probe_warnings: warnings } : {}),
		results,
	};
}

export async function updateChannelTestResult(
	db: D1Database,
	id: string,
	result: {
		ok: boolean;
		elapsed: number;
		models?: string[];
		modelsJson?: string;
		existingModelsJson?: string | null;
	},
): Promise<void> {
	const now = Math.floor(Date.now() / 1000);
	const status = result.ok ? "active" : "error";

	let modelsJson: string | undefined;
	if (result.modelsJson) {
		// When raw JSON is provided (from test payload), merge with existing prices
		if (result.existingModelsJson) {
			const existingPricings = extractModelPricings({
				models_json: result.existingModelsJson,
			});
			const existingMap = new Map<
				string,
				{
					input_price?: number;
					output_price?: number;
					enabled?: boolean;
				}
			>();
			for (const p of existingPricings) {
				existingMap.set(p.id, {
					input_price: p.input_price,
					output_price: p.output_price,
					enabled: p.enabled,
				});
			}
			const newModels = safeJsonParse<Array<{ id?: string }>>(
				result.modelsJson,
				[],
			);
			const merged: ModelPricing[] = (
				Array.isArray(newModels) ? newModels : []
			).map((m) => {
				const mid = typeof m === "string" ? m : String(m?.id ?? "");
				const existing = existingMap.get(mid);
				const entry: ModelPricing = { id: mid };
				if (existing?.input_price != null)
					entry.input_price = existing.input_price;
				if (existing?.output_price != null)
					entry.output_price = existing.output_price;
				// Preserve existing enabled flag
				if (existing?.enabled != null) {
					entry.enabled = existing.enabled;
				}
				return entry;
			});
			modelsJson = JSON.stringify(merged);
		} else {
			modelsJson = result.modelsJson;
		}
	} else if (result.models) {
		modelsJson = modelsToJson(result.models);
	}

	const sql = modelsJson
		? "UPDATE channels SET status = ?, models_json = ?, test_time = ?, response_time_ms = ?, updated_at = ? WHERE id = ?"
		: "UPDATE channels SET status = ?, test_time = ?, response_time_ms = ?, updated_at = ? WHERE id = ?";

	const stmt = db.prepare(sql);
	if (modelsJson) {
		await stmt
			.bind(status, modelsJson, now, result.elapsed, nowIso(), id)
			.run();
	} else {
		await stmt.bind(status, now, result.elapsed, nowIso(), id).run();
	}
}
