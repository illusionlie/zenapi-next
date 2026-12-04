# 技术设计：模型级默认定价与渠道覆盖

## 1. 目标与边界

实现“模型默认价 + 渠道覆盖”的两级定价：

- 模型默认价按真实模型 ID 存储，模型广场一次配置，未覆盖渠道全部继承。
- 渠道覆盖继续存 `channels.models_json`，只覆盖显式配置的字段。
- 别名卡片定价写入真实模型 ID；`alias_only` 隐藏原始卡片不影响定价入口。
- 同一对外 ID 同时是别名和普通模型时，别名身份优先，只展示一张别名卡片。
- OpenAI、Anthropic 代理与三类模型列表使用同一套有效价格解析。

不做：DDL 迁移、存量价格自动搬迁、别名路由规则变更、同 ID 普通身份独立卡片、批量强制同价。

## 2. 现状与证据

- 渠道价存 `channels.models_json`，解析只保留 `Number(x) > 0`：`apps/worker/src/services/channel-models.ts:119-155`。
- `getModelPrice(modelsJson, modelId)` 只查单渠道：`apps/worker/src/services/pricing.ts:28-48`。
- 两代理按最终选中渠道的 `selectedModelName` 取价：`apps/worker/src/routes/proxy.ts:1391-1399`、`apps/worker/src/routes/anthropic-proxy.ts:975-983`。
- 模型广场只按 `callableName` 聚合，`realModelId` 首次写入后不更新：`apps/worker/src/routes/models.ts:105-143`。
- 公开/用户模型列表各自复制了渠道别名聚合：`apps/worker/src/routes/public.ts:46-114`、`apps/worker/src/routes/user-api.ts:45-118`。
- 现有定价弹层实质是逐渠道批量改写：`apps/ui/src/features/ModelsView.tsx:398-502`，保存传卡片 ID：`:863-868`。
- settings 已有 30s 代理热缓存与备份白名单：`apps/worker/src/services/settings.ts:997-1042`、`apps/worker/src/routes/backup.ts:44-69`。

## 3. 产品决策

1. 模型默认价键为真实模型 ID；别名共用真实模型价格。
2. 渠道价是字段级覆盖：输入、输出、缓存读、缓存写分别回退。
3. 存量渠道价保留为覆盖，不自动迁移；空默认价时行为与现状逐字节一致。
4. 同一 callable ID 的别名身份优先于普通身份；普通身份不单独展示。
5. 代理仍按实际选中渠道解析出的真实模型 ID 计费，不改路由。
6. 公开/用户端展示有效价，避免显示与扣费不一致。

## 4. 数据契约

### 4.1 模型默认价存储

新增 settings 键：`model_default_prices`。

值为 JSON 对象，键是真实模型 ID：

```json
{
  "gpt-a": {
    "input_price": 1,
    "output_price": 2,
    "cache_read_price": 0.1,
    "cache_write_price": 1.25
  }
}
```

语义：

- 只接受有限正数；0、负数、字符串数字、非法值视为未配置，延续现有价格语义。
- 每条默认价至少配置输入或输出之一；缓存-only 条目不构成已定价模型。
- 缓存读/写可选；缺省时继续跟随全局缓存倍率。
- 读取侧宽容：JSON 损坏、条目非法、超限条目逐项忽略，不抛错。
- 写入侧严格：拒绝非法字段、非有限数字、负数、超长模型 ID 与过大载荷。
- 建议上限：最多 1000 个模型、JSON 不超过 256KB；超过返回 400 `invalid_model_default_prices`。

### 4.2 渠道覆盖

继续使用 `channels.models_json` 的既有字段，不新增列：

```json
[{ "id": "gpt-a", "input_price": 3, "output_price": 10 }]
```

字段级覆盖优先级：

| 字段 | 优先级 |
|---|---|
| input_price | 渠道显式值 → 模型默认值 → 未定价 |
| output_price | 渠道显式值 → 模型默认值 → 未定价 |
| cache_read_price | 渠道绝对价 → 模型默认绝对价 → input_price × 全局读倍率 |
| cache_write_price | 渠道绝对价 → 模型默认绝对价 → input_price × 全局写倍率 |

“已定价”判定沿用输入/输出至少其一存在；缓存字段不单独触发计费。

### 4.3 模型广场响应扩展

`GET /api/models` 的 `ModelItem` 增加：

```ts
default_price: ModelPrice | null;
```

`channels[]` 增加：

```ts
price_source: "override" | "default" | "none";
override_fields: Array<"input_price" | "output_price" | "cache_read_price" | "cache_write_price">;
```

`channels[]` 的四个价格字段改为有效价（覆盖已合并），UI 直接展示即可。

## 5. 纯函数与服务

### 5.1 新增 `services/model-pricing.ts`

职责：

- `parseModelDefaultPrices(raw)`：解析 settings JSON，输出 `Record<realModelId, ModelPriceInfo>`。
- `serializeModelDefaultPrices(map)`：管理台写入前规范化序列化。
- `resolveEffectiveModelPrice({ modelsJson, modelId, defaultPrices })`：字段级合并，返回有效价与来源。
- `resolveEffectiveModelPriceWithOverride({ override, modelId, defaultPrices })`：消费已解析渠道条目，供模型目录每渠道只解析一次 `models_json` 后复用。
- `getModelPrice(modelsJson, modelId, defaultPrices?)`：保留旧签名兼容，内部委托有效价解析。
- `getModelPriceSource(...)`：供模型广场标注默认/覆盖。

所有函数 DB-free，便于 Vitest 直测。

### 5.2 新增 `services/model-catalog.ts`

收敛三处模型列表聚合：

- 输入：启用渠道、渠道别名分组、模型默认价。
- 输出：callable name → `{ realModelId, channels, routeKinds }`。
- 管理端额外叠加 usage/latency；公开端与用户端只做响应投影。
- 每渠道只调用一次 `extractModelPricings` 并构建 `Map<modelId, ModelPricing>`，所有 callable route 复用，禁止逐 route 重复 JSON parse。
- 公开端/用户端响应字段保持不变，避免前端契约扩散。

确定性规则：

1. 渠道按 `id` 升序、模型按 ID 升序处理，消除 D1 无 `ORDER BY` 带来的顺序依赖。
2. 同一 callable 同时有 native 与 alias 身份时，alias 优先写 `realModelId`。
3. 同一渠道内 native 与 alias 碰撞时，alias 路由信息覆盖 native。
4. 若同一 callable 映射到多个不同真实模型，按真实模型 ID 字典序取首个作为展示/定价目标；路由与代理计费仍按各渠道实际真实 ID，不受该展示选择影响。

## 6. API

### 6.1 模型默认价

新增：

- `GET /api/models/default-prices/:modelId`
  - 返回 `{ model_id, price: ModelPrice | null }`。
- `PUT /api/models/default-prices/:modelId`
  - 请求体：`{ input_price?, output_price?, cache_read_price?, cache_write_price? }`。
  - 全量替换该真实模型默认价；输入/输出均空时删除该键。
  - 返回 `{ ok: true, price }`。
- `DELETE /api/models/default-prices/:modelId`
  - 清除默认价，返回 `{ ok: true }`。

校验失败统一 400 `invalid_model_default_prices`；模型 ID 空/空白/超长返回 400 `invalid_model_id`；CAS 3 次均冲突返回 409 `model_default_prices_conflict`。别名 ID 不被拒绝，但 UI 会先解析为真实 ID。

默认价写入使用 null-safe CAS（`INSERT ... ON CONFLICT(key) DO UPDATE ... WHERE settings.value IS ?`），最多 3 次读-改-CAS 重试，避免不同模型并发编辑互相覆盖。

### 6.2 渠道覆盖

保留 `PUT /api/models/prices/:modelId`，保持旧客户端兼容。

扩展每个 price item：

```ts
{ channel_id: string; reset?: boolean; ... }
```

- `reset: true`：清除该渠道此模型四个价格字段，恢复继承默认价。
- 旧字段语义不变：input/output 为 `null` 时保留；cache 字段 `undefined` 保留、`null` 清除。

### 6.3 模型列表

- `/api/models`：返回有效价、默认价、价格来源与确定性的 `real_model_id`。
- `/api/public/models`：复用共享聚合，返回有效价，字段形状不变。
- `/api/u/models`：复用共享聚合，保留用户白名单过滤，字段形状不变。

## 7. 设置、热缓存与备份

- `MODEL_DEFAULT_PRICES_KEY = "model_default_prices"` 加入 `PROXY_SETTING_KEYS`。
- 代理复用 `loadProxySettingsCached` 的 raw map，不新增 DB 查询；解析纯函数每请求执行，生效窗口 ≤30s。
- 加入 `BACKUP_SETTINGS_EXPORT_KEYS`，导入按既有“载荷内键替换”语义 round-trip。
- 不把原始 JSON 塞进 `/api/settings` 表单；由专用模型定价 API 管理，避免设置页承载大对象。

## 8. 代理计费接线

OpenAI：

```ts
const defaults = parseModelDefaultPrices(proxySettings[MODEL_DEFAULT_PRICES_KEY]);
const price = resolveEffectiveModelPrice({
  modelsJson: channelForUsage.models_json,
  modelId: selectedModelName ?? "",
  defaultPrices: defaults,
});
```

Anthropic 同构，消费 `hotState.proxySettings`。

约束：

- 仍使用 `selectedModelName`（实际选中渠道的真实模型 ID）。
- 不把 requested/callable ID 用于定价。
- 错误路径与成功路径共用同一解析闭包。
- `calculateCost` 与缓存倍率逻辑零改动。

## 9. UI 设计

### 9.1 卡片按钮

- “别名”：仅真实模型卡片显示，条件 `!model.real_model_id`。
- “定价”：所有卡片显示（前提是保存回调存在），不再受 `real_model_id` 限制。
- 抽出 `getModelCardActions` 纯函数供组件与 Vitest 共用，锁定原始 bug。

### 9.2 定价弹层

模型广场弹层改为“模型默认价”：

- 标题显示 callable ID；别名卡片额外显示“实际定价模型：gpt-a”。
- 四个默认价输入框。
- 下方只读展示各渠道有效价，并用“默认 / 渠道覆盖”徽章区分。
- 保存调用 `PUT /api/models/default-prices/:realModelId`。
- 保存失败时 `AdminApp` toast 后 rethrow，弹层捕获错误并保留输入草稿；仅成功时关闭。
- 渠道覆盖仍在渠道编辑页维护，不在模型广场弹层里逐渠道改写。

### 9.3 渠道页

- 模型定价区块标注“渠道覆盖价（优先于模型默认价）”。
- 保留现有编辑能力。
- 若需要清除覆盖，沿用扩展后的 `reset: true` 能力；本任务可在模型广场弹层提供“恢复默认”操作作为后续增强，MVP 不强制做批量重置 UI。

## 10. 兼容、迁移与回滚

- 无 DDL，无数据迁移。
- 默认价缺失时，字段级合并退化为旧渠道价解析，存量账单不变。
- 新渠道自动继承模型默认价。
- 部署顺序：先后端（新 API + 计费 + 列表），后前端（新弹层）；旧前端仍可调用旧渠道价 API。
- 回滚：纯代码 revert；settings 中的默认价保留但不再读取，渠道覆盖不受影响。

## 11. 风险与处置

| 风险 | 处置 |
|---|---|
| settings JSON 过大影响热路径 | 写入限制 1000 条/256KB；读取逐项宽容；后续可换独立表+缓存 |
| 目录构建重复解析 JSON | 每渠道只解析一次并复用 Map；纯函数测试锁定 |
| 默认价并发写丢更新 | null-safe CAS + 3 次重试，耗尽 409；真实 SQLite 测试覆盖 |
| 同 callable 多别名目标歧义 | 展示目标字典序确定性选择；计费按实际渠道真实 ID，不依赖展示目标 |
| 三处列表聚合重构回归 | 抽取共享服务，补 admin/public/user 三组契约测试 |
| 部分渠道覆盖导致 UI 误判 | 返回 `override_fields`，UI 显示“部分覆盖”而非笼统覆盖 |
| 0 价语义被误改 | 沿用 `>0` 才视为价格；缓存免费仍走全局倍率 0 |
| 普通同 ID 模型失去独立入口 | 用户已选择别名身份优先，作为明确接受的取舍 |
| 保存失败丢失草稿 | 回调 rethrow，弹层失败时保持打开，仅成功关闭 |

## 12. 测试策略

- `tests/model-pricing.test.ts`：解析、字段级优先级、缓存回退、非法数据、旧签名兼容。
- `tests/model-catalog.test.ts`：alias_only、native/alias 碰撞顺序无关、多别名确定性、公开/用户投影。
- `tests/model-default-prices-api.test.ts`：GET/PUT/DELETE、严格校验、settings upsert、备份白名单。
- `tests/settings-cas.test.ts`：真实 SQLite null-safe CAS、缺失键插入、陈旧写拒绝。
- `tests/model-card-actions.test.ts`：原生模型双按钮、别名仅定价、无回调无按钮。
- 扩展现有代理测试：OpenAI/Anthropic 各覆盖默认价、渠道覆盖、缓存价、别名真实 ID。
- 全量门禁：`bun run check`、`bun run typecheck`、`bunx vitest run`。
