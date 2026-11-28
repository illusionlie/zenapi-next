# Gemini 原生协议 A 档：出站渠道格式

## Goal

渠道声明 `gemini`（`api_formats` 第 5 种）作为出站目标格式：openai chat 入站 ↔ gemini 上游双向转换、`alt=sse` 流式复用、逐格式探测接线、usage/计费口径接线。**本任务是评估报告 A 档的实施**——需求、范围、成本量级、任务拆分、风险清单的唯一事实来源是评估报告：`.trellis/tasks/archive/2026-11/10-28-gemini-native-protocol/research/gemini-native-protocol-evaluation.md`（规划 design.md / implement.md 时以其 §3–§8 为纲）。

B 档（入站 `/v1beta` 端点服务 Gemini CLI 类客户端）2026-11-06 拍板**挂起观察**，不在本任务范围。

## Requirements

- **格式声明**：`channel-types.ts` 白名单 + 规范序 + 覆盖键白名单 + 两处 normalize 顺延加 `gemini`（插入点见报告 §1.1）；`custom` 独占约束不变。
- **转换器**（报告 §4，A 档清单以 §8.1 为准——偏差见 implement.md §3）：新写 **3 个原语**（`openaiToGeminiRequest` / `geminiToOpenaiResponse` / `createGeminiToOpenaiStreamTransform`，出站方向辐条；反向三件套为 B 档 gemini 入站资产，不在本任务）+ **4 个斜边组合函数**（responses/anthropic 域经 chat 枢纽两跳）+ 2 处流式 transform 串联接线；`reasoning_effort → thinkingLevel` 离散档**直映、不钳制**（2026-11-25 拍板，取代报告的 thinkingBudget 口径，依据见 design D5）；Schema type 大小写归一坑见报告。
- **流式**：流式请求上游恒加 `?alt=sse` 参数，全复用既有 SSE 管线（报告 §2.2 官方核验）；usage 解析接 `usageMetadata`（经转换器产 OpenAI 形状，`normalizeUsage`/`pricing.ts` 零改动）。
- **强制流式预设防御**：渠道级预设（如 opencode）对 gemini 目标**跳过** `forceUpstreamStream` body 改写（预设指纹头照常生效）——`stream-aggregate` 无 gemini 聚合分支，跳过是 fail-safe 决策（design D10）。
- **路由**（报告 §5.1）：chat 偏好序 `openai>responses>anthropic>gemini>custom`；responses/anthropic 入站域 gemini 居 pivot 位；passthrough 域维持排除；`selectTargetFormat` 本体零改动（只扩常量数组）。
- **计费**（报告 §5.2）：`completion = candidatesTokenCount + thoughtsTokenCount`、`cachedContentTokenCount → cached_input_tokens`、`cache_creation_tokens` 恒 NULL；`pricing.ts` 零改动（单向依赖六参 `calculateCost`）。
- **思考签名透传（anthropic 入站，2026-11-25 拍板并入）**：gemini 上游响应 part 上的 `thoughtSignature` 经 anthropic `thinking` 块的 `signature` 字段回传客户端；客户端下一轮回灌时还原到 gemini 请求的对应 part。依据：官方明确无状态模式（本网关即是）下 MUST 回传 thought 签名，否则工具调用多轮回路可能中断。真实签名透传范围仅 anthropic 入站斜边；**占位兜底覆盖全部入站协议**——当前 turn 内首个仍无签名的 functionCall part 注入官方占位值 `skip_thought_signature_validator`，消除硬 400（该步推理连续性降级）；chat / responses 入站无真实签名透传（已知限制，design D13）。
- **探测**（报告 §7）：连通性测试 / 模型拉取 / channel-probe 加 gemini 分支（`{base}/models` + `x-goog-api-key` 头 + `payload.models` 数组识别 + `models/` 前缀剥离）；`endpoint_overrides` 键白名单顺延加 `gemini`。
- **count_tokens**：照 anthropic count_tokens 先例——gemini 目标透传 `{base}/models/{model}:countTokens`（`{base}` 含版本路径，与 generateContent 同义），非 gemini 目标本地粗估兜底，零计费。

## Acceptance Criteria

- [x] 评估报告 §8.1 列出的子任务全部落地（实施时以其为 checklist 基准，允许微调但须在 implement.md 记录偏差与理由）。
- [x] `bun run check && bun run typecheck && bun run test` 全绿；新增转换 / 路由 / 计费锚点测试（照 `tests/proxy-pivot.test.ts` 形态：两方向 × 非流式/流式 × usage 口径 × 工具往返 × error 终止形态）。
- [x] 回滚形状验证：纯代码 revert 后，存量渠道残留 `["gemini"]` 声明经三级兜底回落 `["openai"]` fail-open，零迁移、零 settings 残留。（以等价方式验证：已 revert 的白名单无法在树内执行，改用白名单外的格式名代餐，走的是同一条三级兜底代码路径——锚点 `tests/channel-formats.test.ts`「rollback shape」用例。）
- [x] 签名透传闭环锚点：非流式 + 流式 ×（响应携带载体 thinking 块 → 请求回灌后对应 functionCall part 的 `thoughtSignature` 与上游原值一致）；无载体时占位兜底生效（仅当前 turn，历史回合不注入）；请求与响应均无签名时与不透传路径**字节一致**（既有 chat→anthropic 转换零回归断言）。
- [x] AGENTS.md §6/§8/§10 相应小节（路由矩阵、格式转换、渠道配套）同步更新。

> 验收终态（2026-11-28）：58 个测试文件 / 1351 个用例全绿（基线 981），typecheck 0，biome 0 error；code-spec 见 `.trellis/spec/api-worker/backend/gemini-format.md`。**未对真实 Gemini 上游实测**（全程无可用 key）——上线后须用真实渠道冒烟，重点验证 Claude Code 的签名闭环与 `thinkingLevel` 枚举大小写。

## 非目标

- B 档入站 `/v1beta` 端点（挂起观察，需求出现再立项）。
- `cachedContents` 上下文缓存管理（评估已裁：Google 主推 Interactions API，显式缓存 Gemini 4+ 不受支持）。
- Vertex AI OAuth / 服务账号凭据（API key 直连 only）。
- Interactions API / Live API / embeddings / batch。
