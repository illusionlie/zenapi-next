# 实施计划：模型级默认定价与渠道覆盖

## 0. 前置门禁

- [ ] `prd.md`、`design.md` 已完成并获用户批准。
- [ ] `implement.jsonl`、`check.jsonl` 已填入真实 spec/research 条目。
- [ ] 再读 `design.md` §4/§5/§8/§9，确认价格优先级与别名身份规则。
- [ ] 用户明确批准最新规划摘要后，运行 `task.py start` 才进入实施。

## 1. 纯价格解析服务（先锁契约）

- [ ] 新增 `apps/worker/src/services/model-pricing.ts`。
- [ ] 实现 `parseModelDefaultPrices`、`serializeModelDefaultPrices`、`resolveEffectiveModelPrice`、`getModelPriceSource`。
- [ ] `getModelPrice` 增加可选默认价参数，旧调用保持兼容。
- [ ] 新增 `tests/model-pricing.test.ts`：
  - [ ] 缺失/损坏 JSON fail-open。
  - [ ] 0/负数/非法值忽略。
  - [ ] 输入/输出字段级覆盖。
  - [ ] 缓存绝对价三级优先级。
  - [ ] cache-only 不构成已定价。
  - [ ] 单边缺失补 0。
  - [ ] 旧两参数签名行为不变。

Review gate：纯函数测试全绿后再接路由/代理。

## 2. settings 键与备份

- [ ] 在 `services/settings.ts` 增加 `MODEL_DEFAULT_PRICES_KEY`。
- [ ] 将键加入 `PROXY_SETTING_KEYS`，复用 30s TTL。
- [ ] 在 `routes/backup.ts` 的 `BACKUP_SETTINGS_EXPORT_KEYS` 登记该键。
- [ ] 增加/更新测试，断言：
  - [ ] 代理 settings 单次 `key IN` 查询包含新键。
  - [ ] 备份导出包含模型默认价。
  - [ ] 导入 round-trip 后值保持不变。

涉及文件：`apps/worker/src/services/settings.ts`、`apps/worker/src/routes/backup.ts`、相关 settings/backup 测试。

## 3. 共享模型目录聚合

- [ ] 新增 `apps/worker/src/services/model-catalog.ts`。
- [ ] 迁移 `routes/models.ts` 的 `computeEffectiveMapping` 到共享服务。
- [ ] 实现确定性规则：
  - [ ] 渠道/模型排序。
  - [ ] alias 身份优先于 native。
  - [ ] 同渠道 alias 路由覆盖 native。
  - [ ] 多别名目标按真实 ID 字典序取展示目标。
- [ ] 有效价与 `price_source`、`override_fields` 在共享层计算。
- [ ] 新增 `tests/model-catalog.test.ts`：
  - [ ] `alias_only` 隐藏原始模型。
  - [ ] 纯别名卡片 `real_model_id` 正确。
  - [ ] native/alias 同 ID 碰撞两种遍历顺序结果一致。
  - [ ] 同渠道碰撞 alias 优先。
  - [ ] 多别名目标展示确定性。
  - [ ] 默认价/覆盖价/none 三态。

Review gate：共享服务测试通过后，再改三个路由投影。

## 4. 三个模型列表路由收敛

- [ ] `routes/models.ts` 使用共享聚合，保留 usage/latency/daily 叠加。
- [ ] `ModelResult` 增加 `default_price`。
- [ ] `ChannelInfo` 增加 `price_source`、`override_fields`，价格改为有效价。
- [ ] `routes/public.ts` 使用共享聚合，响应字段保持原形。
- [ ] `routes/user-api.ts` 使用共享聚合，保留用户白名单过滤。
- [ ] 补路由测试：
  - [ ] `/api/models` 返回确定性的 `real_model_id`。
  - [ ] `/api/models` 别名卡片带真实模型默认价。
  - [ ] `/api/public/models` 与 `/api/u/models` 展示有效价且形状不破。

涉及文件：`apps/worker/src/routes/models.ts`、`public.ts`、`user-api.ts`、`services/model-catalog.ts`。

## 5. 模型默认价 API 与渠道重置

- [ ] 在 `routes/models.ts` 增加：
  - [ ] `GET /default-prices/:modelId`。
  - [ ] `PUT /default-prices/:modelId`。
  - [ ] `DELETE /default-prices/:modelId`。
- [ ] 写入侧严格校验并调用 settings upsert。
- [ ] 扩展 `PUT /prices/:modelId` 的 item 支持 `reset: true`。
- [ ] 新增 `tests/model-default-prices-api.test.ts`：
  - [ ] GET 缺失返回 `price: null`。
  - [ ] PUT 合法值 upsert。
  - [ ] PUT 非法数字/负值/超大载荷 400。
  - [ ] PUT 空输入输出删除默认价。
  - [ ] DELETE 清除。
  - [ ] 旧 `/prices` 行为零回归。
  - [ ] `reset: true` 清除渠道四字段。

Review gate：API 测试通过后再接代理，确保计费源已稳定。

## 6. OpenAI / Anthropic 代理计费

- [ ] `routes/proxy.ts` 计费闭包改为 `resolveEffectiveModelPrice`。
- [ ] `routes/anthropic-proxy.ts` 同构接线。
- [ ] 默认价从各自 `proxySettings` raw map 解析，不新增 DB 查询。
- [ ] 保持 `selectedModelName` 为实际真实模型 ID。
- [ ] 扩展代理测试：
  - [ ] 无覆盖时使用模型默认价。
  - [ ] 有渠道覆盖时使用覆盖价。
  - [ ] 缓存读/写优先级正确。
  - [ ] 别名请求按真实模型 ID 取价。
  - [ ] 未定价模型 cost 仍为 0。
  - [ ] OpenAI 与 Anthropic 结果一致。

涉及文件：`apps/worker/src/routes/proxy.ts`、`anthropic-proxy.ts`、代理测试。

## 7. 前端类型与按钮回归 seam

- [ ] `apps/ui/src/core/types.ts` 增加 `ModelPrice`、`default_price`、`price_source`、`override_fields`。
- [ ] 抽取 `getModelCardActions` 纯函数。
- [ ] `ModelsView` 使用该函数：
  - [ ] 原生模型显示“别名 + 定价”。
  - [ ] 别名模型只显示“定价”。
- [ ] 新增 `tests/model-card-actions.test.ts`，直接锁定本次原始 bug。

Review gate：按钮纯函数测试先红后绿，确认修复的是用户原始症状。

## 8. 模型广场定价弹层

- [ ] `PriceEditModal` 改为模型默认价表单。
- [ ] 标题显示 callable ID；别名显示真实定价模型 ID。
- [ ] 四个默认价字段。
- [ ] 渠道列表只读展示有效价与“默认/渠道覆盖/部分覆盖”。
- [ ] 保存调用新的默认价 API。
- [ ] `AdminApp` 增加 `handleDefaultPriceSave`，保存后刷新模型列表。
- [ ] 移除 ModelsView 对旧逐渠道批量保存回调的依赖；旧渠道覆盖入口保留在渠道页。
- [ ] 渠道页定价帮助文案标注“覆盖模型默认价”。

涉及文件：`apps/ui/src/features/ModelsView.tsx`、`AdminApp.tsx`、`ChannelsView.tsx`、`core/types.ts`。

## 9. 文档与规范同步

- [ ] 更新 `AGENTS.md` §8 计费段：模型默认价 + 渠道覆盖优先级、settings 键、30s TTL。
- [ ] 更新 `.trellis/spec/api-worker/backend/settings-config.md` 或新增 model-pricing 契约页。
- [ ] 更新 `.trellis/spec/api-worker/backend/usage-accounting.md` 的计费取价说明。
- [ ] 更新前端 spec 中模型广场定价入口约定（如现有页面文档有对应章节）。

## 10. 验证命令

按顺序执行：

```bash
bun run check
bun run typecheck
bunx vitest run
```

可选定向验证：

```bash
bunx vitest run tests/model-pricing.test.ts tests/model-catalog.test.ts tests/model-default-prices-api.test.ts tests/model-card-actions.test.ts
```

UI 人工验证：

- [ ] 原生模型卡片显示“别名 + 定价”。
- [ ] 别名模型卡片只显示“定价”。
- [ ] `alias_only` 场景仅别名卡片时可定价。
- [ ] 保存默认价后，无覆盖渠道按默认价计费。
- [ ] 渠道覆盖价优先，其他渠道仍继承默认价。
- [ ] 公开页/用户端模型价格与计费一致。

## 11. 风险文件与回滚点

- 高风险：`routes/proxy.ts`、`anthropic-proxy.ts`（计费热路径，禁止顺手改重试/冷却）。
- 高风险：`routes/models.ts`、`public.ts`、`user-api.ts`（聚合契约，保持响应字段兼容）。
- 中风险：`ModelsView.tsx`（弹层状态与 Modal 关闭动画，沿用现有 conditional mount + closing 包装）。
- 回滚点：每个 Review gate 后提交一个可独立回退的提交；最终回滚纯代码 revert，settings 默认价保留为惰性数据。

## 12. 完成定义

- [ ] 所有 Acceptance Criteria 有对应实现与测试/人工验证。
- [ ] `check`、`typecheck`、`vitest` 全绿。
- [ ] 无临时调试代码、无写入生产数据。
- [ ] 由 `trellis-check` 做独立审查。
- [ ] 更新任务状态与 journal，按项目流程提交。
