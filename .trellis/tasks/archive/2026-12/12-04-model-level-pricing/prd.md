# 模型级默认定价与渠道覆盖

## Goal

让管理员在模型广场按真实模型 ID 配置统一定价，默认影响所有未覆盖渠道；同时保留渠道级定价作为例外。修复别名模型卡片没有定价入口的问题，并保证公开端、用户端展示价与代理实际计费一致。

## Background / Confirmed Facts

- 当前模型定价保存在每个渠道的 `channels.models_json` 中，按渠道独立读取；`getModelPrice(modelsJson, modelId)` 只查单渠道（`apps/worker/src/services/pricing.ts:28-48`）。
- OpenAI 与 Anthropic 代理按最终选中渠道读取价格（`apps/worker/src/routes/proxy.ts:1393-1396`、`apps/worker/src/routes/anthropic-proxy.ts:977-980`）。
- 模型广场、公开模型列表、用户端模型列表都直接使用渠道价；后两者各自复制了别名聚合（`apps/worker/src/routes/models.ts:114-181`、`apps/worker/src/routes/public.ts:46-114`、`apps/worker/src/routes/user-api.ts:45-118`）。
- 别名卡片的 `real_model_id` 非空；`ModelsView` 的“别名”和“定价”按钮同时被 `!model.real_model_id` 隐藏（`apps/ui/src/features/ModelsView.tsx:111-128`、`:766-780`）。
- 现有渠道定价保存接口按传入模型 ID 在 `models_json` 中查找；别名不在其中，直接显示按钮会保存 404（`apps/worker/src/routes/models.ts:315-324`、`apps/ui/src/features/ModelsView.tsx:863-868`）。
- `/api/models` 只按 `callableName` 聚合，`realModelId` 仅在首次创建时写入；native 与 alias 身份会合并，结果受遍历顺序影响（`apps/worker/src/routes/models.ts:105-143`）。
- 代理按选中渠道解析后的真实模型 ID 取价；同一对外 ID 在别名渠道与普通渠道可能分别解析为不同真实 ID（`apps/worker/src/routes/proxy.ts:1191-1198、1277-1278`；`anthropic-proxy.ts:361-372、466-467`）。
- 现有 `settings` 是 KV 式 TEXT 表，可零 DDL 存储模型默认价 JSON；代理 settings 已有 30s TTL 热缓存，备份使用显式白名单（`apps/worker/src/services/settings.ts:997-1042`、`apps/worker/src/routes/backup.ts:44-69`）。
- 当前价格解析只保留 `Number(x) > 0`，0/负数/非法值视为未定价（`apps/worker/src/services/channel-models.ts:119-155`）。

## Requirements

- R1：模型广场按真实模型 ID 配置模型级默认价，包含输入价、输出价、缓存读价、缓存写价。
- R2：渠道显式价格按字段优先于模型默认价；缓存绝对价缺失时继续跟随全局缓存倍率。
- R3：别名卡片显示“定价”入口，编辑与保存解析到 `real_model_id` 对应的真实模型默认价；同一真实模型的所有别名共用价格，别名卡片继续隐藏“别名”入口。
- R4：模型广场展示各渠道有效价，并区分“默认价”“渠道覆盖”“部分覆盖”“未定价”。
- R5：渠道页保留模型定价配置作为覆盖入口，并明确其优先级高于模型默认价。
- R6：存量渠道价格保留为覆盖，不自动迁移；模型默认价初始为空，升级后既有计费结果不变。
- R7：模型默认价纳入代理 settings 热缓存与备份/恢复范围，生效窗口不超过现有 30s TTL。
- R8：OpenAI、Anthropic 两条代理计费链路使用同一套有效价格解析规则。
- R9：`alias_only` 隐藏原始卡片时，别名卡片仍可定价；同一对外 ID 同时存在普通模型身份时，确定性地采用别名身份优先，只显示一张别名卡片，普通身份不单独展示。
- R10：模型广场聚合消除遍历顺序依赖；代理计费仍按实际选中渠道的真实模型 ID，不改动别名路由、权重、重试或冷却。
- R11：公开模型列表与用户端模型列表展示有效价，与代理计费使用同一优先级。

## Acceptance Criteria

- [ ] AC1：为真实模型设置默认价后，未配置渠道覆盖的同名模型请求按默认价计费。
- [ ] AC2：渠道覆盖价优先；其他渠道仍继承模型默认价。
- [ ] AC3：别名卡片显示“定价”、不显示“别名”；打开后编辑真实模型默认价，保存成功且不产生 404。
- [ ] AC4：模型广场渠道价格可区分默认、覆盖、部分覆盖与未定价。
- [ ] AC5：存量渠道价格保持原计费结果；无默认价且无渠道价时维持未定价行为。
- [ ] AC6：默认价修改在 30s 缓存窗口内生效，并在备份导出/导入中正确 round-trip。
- [ ] AC7：OpenAI 与 Anthropic 对默认价、覆盖价、缓存价、别名真实模型 ID 的计费结果一致。
- [ ] AC8：价格解析、优先级、按钮可见性等核心逻辑有 Vitest 回归测试。
- [ ] AC9：`alias_only` 场景仅出现别名卡片时可定价；native/alias 同 ID 碰撞时别名身份优先且不受遍历顺序影响。
- [ ] AC10：公开端与用户端展示的有效价格和代理计费一致。

## Out of Scope

- 不自动把存量渠道价格迁移为模型默认价。
- 不提供“一键强制同步所有渠道同价”的批量操作。
- 不改变 0/负数价格视为未定价的既有语义。
- 不改动模型别名路由规则、渠道权重、重试或冷却逻辑。
- 不为同一对外 ID 的普通模型身份提供独立卡片或独立定价入口；用户已选择别名身份优先。
