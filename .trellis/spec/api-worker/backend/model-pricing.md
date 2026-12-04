# Model Pricing — 模型默认价与渠道覆盖契约

> 来自任务 `12-04-model-level-pricing`。修改模型定价、模型广场聚合、公开/用户模型列表或两条代理计费前必读。

## 1. Scope / Trigger

- 新增/修改模型默认价、渠道覆盖价、缓存绝对价或价格来源展示。
- 修改 `/api/models`、`/api/public/models`、`/api/u/models` 的聚合或价格字段。
- 修改 OpenAI / Anthropic 代理的最终计费取价。
- 修改 `model_default_prices` settings 键或备份白名单。

## 2. Signatures

```ts
// apps/worker/src/services/model-pricing.ts
parseModelDefaultPrices(raw: string | null | undefined): ModelDefaultPrices;
serializeModelDefaultPrices(input: unknown): { ok: true; value: string } | { ok: false };
resolveEffectiveModelPrice(input: {
  modelsJson: string | null | undefined;
  modelId: string;
  defaultPrices?: ModelDefaultPrices | null;
}): EffectiveModelPrice;
resolveEffectiveModelPriceWithOverride(input: {
  override?: ModelPricing | null;
  modelId: string;
  defaultPrices?: ModelDefaultPrices | null;
}): EffectiveModelPrice;
isValidModelId(modelId: string): boolean;

// apps/worker/src/services/model-catalog.ts
buildModelCatalog(
  channels: readonly ModelCatalogChannelInput[],
  aliasGroups: ChannelAliasGroups,
  defaultPrices?: ModelDefaultPrices | null,
): ModelCatalog;

// apps/worker/src/services/settings.ts
compareAndSwapSetting(
  db: D1Database,
  key: string,
  expectedValue: string | null,
  value: string,
): Promise<boolean>;
```

API：

- `GET /api/models/default-prices/:modelId` → `{ model_id, price }`
- `PUT /api/models/default-prices/:modelId` → `{ ok, price }`
- `DELETE /api/models/default-prices/:modelId` → `{ ok }`
- `PUT /api/models/prices/:modelId` 保留旧渠道覆盖语义，item 新增 `reset?: boolean`

## 3. Contracts

### 3.1 存储

- 模型默认价存 settings 键 `model_default_prices`，值为 JSON 对象，键为真实模型 ID。
- 渠道覆盖继续存 `channels.models_json`，不新增表或迁移。
- 默认价写入使用单条 null-safe CAS：`INSERT ... ON CONFLICT(key) DO UPDATE ... WHERE settings.value IS ?`；路由最多重试 3 次。

### 3.2 价格优先级

字段级合并：

1. 渠道显式正数；
2. 模型默认价正数；
3. 缓存字段缺省 → `input_price ×` 全局缓存倍率；
4. 输入/输出均缺失 → 未定价，既有 `cost = 0` 语义不变。

只接受有限正数；0、负数、字符串数字、非法值均视为未配置。缓存-only 条目不构成已定价模型。

### 3.3 别名与模型目录

- 模型默认价按真实模型 ID 建键；别名卡片保存 `real_model_id ?? id`。
- `alias_only` 隐藏原生卡片，但别名卡片保留定价入口。
- 同一 callable ID 同时存在 native 与 alias 身份时，alias 优先，只展示一张别名卡片。
- 多渠道/多模型按 ID 排序，消除 D1 无 `ORDER BY` 带来的顺序依赖。
- 多别名目标按真实模型 ID 字典序取展示目标；各渠道价格仍按该渠道实际真实模型 ID 解析。
- 每渠道只调用一次 `extractModelPricings` 并构建 Map，禁止每个 route 重复解析 JSON。

### 3.4 响应字段

`/api/models` 的 `ModelItem` 新增 `default_price`；`channels[]` 新增：

- `price_source: "override" | "default" | "none"`
- `override_fields: ModelPriceField[]`
- 四个价格字段为有效价

`/api/public/models` 与 `/api/u/models` 复用同一聚合，但保持原响应形状，不暴露内部身份字段。

### 3.5 热缓存与备份

- `model_default_prices` 加入 `PROXY_SETTING_KEYS`，复用 30s TTL，不新增代理 DB 查询。
- 加入 `BACKUP_SETTINGS_EXPORT_KEYS`，导出/导入按原 JSON 字符串 round-trip。

## 4. Validation & Error Matrix

| 条件 | 结果 |
|---|---|
| 模型 ID 空/空白/超长 | 400 `invalid_model_id` |
| 默认价字段非法、未知字段、条目/字节超限 | 400 `invalid_model_default_prices` |
| 输入/输出均空或 0 | 删除该模型默认价 |
| CAS 3 次均冲突 | 409 `model_default_prices_conflict` |
| 渠道 item `reset: true` | 清除该渠道此模型四个价格字段 |
| settings JSON 损坏/脏条目 | 读侧忽略，fail-open，不阻断请求 |

## 5. Good / Base / Bad Cases

- Good：模型默认价 `1/2`，渠道只覆盖输入价 `3` → 有效价 `3/2`，缓存价继续继承默认价。
- Base：无默认价、无渠道价 → 价格 null，代理成本 0，行为与旧版一致。
- Bad：模型广场按 callable alias 存价，或每个 route 重新 `JSON.parse(models_json)`；前者导致别名保存 404，后者造成模型多时目录构建明显变慢。

## 6. Tests Required

- `tests/model-pricing.test.ts`：解析、字段级优先级、缓存回退、0 价、旧签名兼容、已解析 override 路径。
- `tests/model-catalog.test.ts`：alias_only、native/alias 碰撞顺序无关、多别名字典序、单渠道只解析一次、价格来源。
- `tests/model-catalog-routes.test.ts`：admin/public/user 三处投影与响应形状。
- `tests/model-default-prices-api.test.ts`：GET/PUT/DELETE、ID 校验、CAS 重试/409、旧 `/prices` 与 reset。
- `tests/settings-cas.test.ts`：真实 SQLite null-safe CAS、缺失键插入、陈旧写拒绝。
- `tests/proxy-model-pricing.test.ts`：两代理默认价、覆盖价、缓存价、别名真实 ID、未定价=0。
- `tests/model-card-actions.test.ts`：原生双按钮、别名仅定价、无回调无按钮。

## 7. Wrong vs Correct

### Wrong

```ts
// 别名卡片直接保存 callable ID
onPriceSave(model.id, price);
// 每个路由重复解析同一份 models_json
for (const route of routes) {
  resolveEffectiveModelPrice({ modelsJson: channel.models_json, ... });
}
```

### Correct

```ts
// 别名定价写真实模型 ID
onDefaultPriceSave(model.real_model_id ?? model.id, price);

// 每渠道解析一次，路由复用 Map
const pricingByModel = new Map(extractModelPricings(channel).map((m) => [m.id, m]));
resolveEffectiveModelPriceWithOverride({
  override: pricingByModel.get(route.realModelId),
  modelId: route.realModelId,
  defaultPrices,
});
```
