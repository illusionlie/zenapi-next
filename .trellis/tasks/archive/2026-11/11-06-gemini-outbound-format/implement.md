# Implement: Gemini 原生协议 A 档（出站渠道格式）

> 执行计划。以评估报告 §8.1 A1–A8 为 checklist 基准（PRD 验收指定），
> 偏差与理由见 §3。设计与决策依据见 `design.md`（D1–D12）。

## 1. 有序执行清单

### S1 常量与路由插位（报告 A1，0.5 人日）

- [x] `apps/worker/src/services/channel-types.ts`：type union（:3）+ `API_FORMAT_WHITELIST`（:45）+ `CANONICAL_ORDER`（:56，插 anthropic 后 custom 前）+ `ENDPOINT_OVERRIDE_KEYS`（:148）加 `gemini`；确认 `normalizeEndpointOverrides`（:229）gemini 走 openai 分支（不剥版本路径）。
- [x] `apps/worker/src/services/channel-routing.ts`：`FORMAT_PREFERENCE`（:34）chat/responses/anthropic 三条数组在 anthropic 后插 `gemini`；passthrough 域不动。`selectTargetFormat` / `inboundProtocolForPath` 零改动。
- [x] `apps/ui/src/core/constants.ts` 5 处（表单默认 :50 / 多选数组 :61-64 / 覆盖键 :69-71 / 标签 :76-79 / 徽章 :84-87）加 gemini。
- [x] 验证：`bun run typecheck` 过（EndpointOverrideKey 派生自动跟随）；既有测试零回归。

### S2 请求转换原语 `openaiToGeminiRequest`（报告 A2，1.5–2 人日）

- [x] `apps/worker/src/services/format-converter.ts` 新增导出（映射细则 = design D5）：messages→contents / systemInstruction hoist / tool_call_id 回溯 / 多模态部件 / Schema 大写归一（递归）/ toolConfig / generationConfig / reasoning_effort→`thinkingLevel`（复用 `utils/reasoning.ts` 的 `extractReasoningEffort`，离散档直映**不钳制**：minimal→MINIMAL / low→LOW / medium→MEDIUM / high→HIGH / xhigh·max→XHIGH，缺省/none/未知不发字段）/ safetySettings 丢弃 + warn。**`thinkingConfig` 仅在映射出档位时下发**（`{ thinkingLevel, includeThoughts: true }`；缺省 / none / 未知 → 整个 `thinkingConfig` 不设——API 参考：对不支持思考的模型设此字段即报错）；枚举用 API 参考大写形式（`MINIMAL` / `LOW` / `MEDIUM` / `HIGH` / `XHIGH`，`research/gemini-official-docs-verify.md` Q1.1 逐字引文），不得凭记忆写。**functionResponse 形状**（research Q3）：并行 tool_calls 的 tool 消息归并进紧随 model 回合的同一个 `role:"user"` content；`name` 必填、`response` 为 JSON object；上游 id 回写以「该 assistant 消息带可解码的真实签名载体」为前提（design D5 2026-11-26 修订，S4b 接线落实）；此前自生成 id 与无载体两种情况两处都不写；`role` 只用 `user` / `model`。JSON 字段名统一 lowerCamelCase。
- [x] 纯函数单测（Schema 大小写全树、role 映射、fileData vs inlineData 分支、tool_choice 四态、**档位直映全表 + 不钳制断言（`minimal` 原样发出）+ 缺省/none/数值不发 `thinkingLevel`**、无 `max_tokens` 时 reasoning_effort 仍正常映射、多 system 合并、未知部件丢弃 warn、**并行 tool_calls → 同一个 user content 内等量 functionResponse part、紧跟 model 回合**、**无 reasoning_effort 时请求体不含 `thinkingConfig` 键**、枚举大写快照、`id` 同写同不写断言）。
- [x] S2 增补（A1a 报告 Deviation 6，design D5 可空类型改写）：`normalizeGeminiSchema` 把数组形态 `type`（`["string","null"]`）与 `nullable: true` 改写为 `anyOf`。
- [x] S1 补漏（A1a 报告 Deviation 2）：`apps/worker/src/services/channel-validation.ts` 的 `FORMAT_WHITELIST`（备份导入专用白名单）加 `gemini`，同步其错误文案；否则含 gemini 渠道的备份导入整体 400 `invalid_backup_channel`。

### S3 响应与流转换原语（报告 A3，1.5 人日）

- [x] `geminiToOpenaiResponse`：candidates/parts 拼接、thought→reasoning_content、functionCall→tool_calls（优先上游 `functionCall.id`，缺省生成确定性 id）、finishReason 映射、promptFeedback.blockReason→content_filter、usageMetadata 六字段口径（design D6）。`thoughtSignature` 不进产物。
- [x] `createGeminiToOpenaiStreamTransform`：text/thought/functionCall delta、终止 chunk（finish_reason + usage 尾帧 OpenAI 形状 + 恰一次 [DONE]）、usage 只取末帧不累计、脏帧 fail-open（design D7）；签名外带选项 `opts.emitThoughtSignatures`（默认关，design D7 / D13）。
- [x] 单测：非流全字段断言（含 cached→prompt_tokens_details.cached_tokens、thoughts→reasoning_tokens）；流式帧序列断言（usage 尾帧、[DONE] 恰一次、脏帧跳过）。
- [x] S3 增补（A2 报告，design D6 工具调用升格）：`mapGeminiFinishReason` 增「本响应是否产出过 functionCall」入参——`STOP` 且有 → `tool_calls`（非流式与流式终止 chunk 同口径）；更新锁定「恒为 stop」的断言，补两跳后 anthropic 流 `stop_reason === "tool_use"` 的锚点。

### S4 斜边组合 + 流式串联（报告 A4，0.5–1 人日）

- [x] `responsesToGeminiRequest` / `geminiToResponsesResponse`：3–6 行纯组合（照 :2943-2984 pivot 形态）+ 两跳端到端形状单测（不必逐字段——单跳已有覆盖）。
- [x] `anthropicToGeminiRequest` / `geminiToAnthropicResponse`：**D13 签名感知版本**——前者在两跳之间按 1:1 对齐给 chat assistant 消息挂内部载体字段，后者在两跳之后注入载体 thinking 块（签名逻辑调用 S4b 的模块，组合函数本身保持薄）。随 S4b 一并完成与测试。

### S4b 思考签名透传 + 占位兜底（design D13，2026-11-25 拍板并入，1–1.5 人日）

- [x] 新模块 `apps/worker/src/services/gemini-thought-signature.ts`（纯函数，不读 DB / settings）：载体 codec（`zgs1.<slot>.<base64url(key)>.<base64url(签名)>`，`;` 连接，坏 token 丢弃不抛，长度与数量上限兜底）、响应采集（`fc` 按 tool_call id 对应 / `fin`）、请求侧应用（`fc` → tool_call id 相同的 functionCall part，无匹配丢弃；`fin` → 回合内最后一个无签名 part）、占位兜底（当前 turn 内每个 model content 的首个 functionCall part 仍无签名 → `skip_thought_signature_validator`）。规则与逐字引文以 design D13 + `research/gemini-official-docs-verify.md` Q2/Q3 为准，不得凭记忆写。
- [x] 接线：`openaiToGeminiRequest` 消费 assistant 消息内部字段 `thought_signature` 并接入占位兜底；`anthropicToGeminiRequest` 挂载体；`geminiToAnthropicResponse` 注入载体块；`createOpenaiToAnthropicStreamTransform` 增量扩展（读到 chunk 顶层 `thought_signature` → finishReason / flush 时补发恰一个载体 thinking 块；**字段缺席 → 字节一致**）。**id 回放收紧**（design D5 2026-11-26 修订）：仅当 assistant 消息解码出 ≥1 个真实签名时才回写 `functionCall.id` / `functionResponse.id`（不外发无法证明来自 Gemini 的外来 id）。
- [x] 单测 `tests/gemini-thought-signature.test.ts`：codec 往返 / 坏 token / 非本网关签名被忽略；采集（并行调用只在首个 part、末 part 签名、流式空 text part 带签名）；回放（`fc` 无匹配 id 丢弃、`fin` 落点、真实签名优先于占位、tool_use 块被客户端重排仍落对）；当前 turn 判定（`functionResponse`-only 的 user 回合不开新 turn、无普通 user 消息时全量视为当前 turn、历史回合不注入）；`createOpenaiToAnthropicStreamTransform` 在无签名字段时对 text + tool 流的输出与扩展前**逐字节一致**（先在改动前固化基线快照，再改）。

### S5 请求构造 / 响应转换接线（报告 A5，1 人日）

- [x] `apps/worker/src/routes/proxy.ts` `buildChannelRequest`（:209）gemini 分支：URL `models/{model}:generateContent|streamGenerateContent?alt=sse`、`x-goog-api-key`、剥 Authorization（design D3）。
- [x] `convertResponse`（:560）gemini 目标分支：chat 入站单跳（#3 / #5）；responses 入站两跳（组合函数 / geminiSSE→chatSSE→responsesSSE 串联，照 :628-633 pivot 接线）。
- [x] `apps/worker/src/routes/anthropic-proxy.ts`：anthropic 入站 → gemini 目标分支（`apiFormat === "gemini"`，插在 responses 分支之后、custom 兜底之前，照既有 pivot 分支模式）。请求体必须用 **`anthropicToGeminiRequest(parsedBody)`（原始 anthropic 体）——不能用 `channelOpenaiBody`**，签名载体只存在于原始 thinking 块；流式 `pipeThrough(createGeminiToOpenaiStreamTransform({ emitThoughtSignatures: true })).pipeThrough(createOpenaiToAnthropicStreamTransform(model))`；非流 `geminiToAnthropicResponse`。
- [x] **强制流式预设防御**（design D10，2026-11-26 修订为引擎层 fail-safe）：① `client-presets.ts` `applyClientPreset` 对 `targetFormat === "gemini"` 走与 custom 同款的仅头生效分支（`forceUpstreamStream: false` + noop `transformBody`，UA 取 chat 段）；② proxy.ts:940 / :1087 两处 `isStreamForcingPreset` 判定并列排除 gemini；③ 既有四种格式的预设行为逐字节不变（测试锁定）。

### S6 count_tokens gemini 透传（PRD Req 7；§8.1 未单列 → 偏差 #3，0.5 人日）

- [x] `anthropic-proxy.ts` `/messages/count_tokens`（:997）：anthropic 目标池为空、gemini 目标池非空时透传 `POST {base}/models/{model}:countTokens`（池选择顺序与上游模型名改写链见 design D9；`{base}` 含版本路径、同 D3，**勿拼 `/v1beta`**）+ `x-goog-api-key`，body 用 `generateContentRequest` 形态 `{ generateContentRequest: { model: "models/{model}", contents, systemInstruction, tools } }`（取 `anthropicToGeminiRequest` 产物、不含 generationConfig，design D9），响应 `{totalTokens}` → `{input_tokens}`；失败照旧本地粗估，零计费零冷却。
- [x] 单测：gemini 目标透传分支（URL 无重复版本段 + body 为 `generateContentRequest` 形态）+ 非 gemini 目标照旧粗估。

### S7 探测 / 模型拉取（报告 A6，0.5 人日）

- [x] `apps/worker/src/services/channel-testing.ts` `probeChannelFormat`（:55）gemini 分支：`GET {resolveEndpointBaseUrl(row,"gemini")}/models` + `x-goog-api-key`（**只发这一个鉴权头，不双发 Bearer**，design D8）；响应解析（:116）识别 `payload.models` + `name` 剥 `models/` 前缀。
- [x] 单测：models 形状解析、前缀剥离、「有响应即可达」语义。channel-probe / channels.ts / newapiChannels.ts 确认零改动（自动跟随）。

### S8 集成锚点测试（报告 A7，1.5–2 人日）

- [x] `tests/proxy-gemini.test.ts`（照 `tests/proxy-pivot.test.ts` 模板，makeChannel/makeDb 最小 mock）：三入站 × gemini 目标 × 非流/流 / usage 接缝 prompt>0 + cached 折价 / 工具往返 / error 终止形态 / 偏好序位次 / 回滚兜底（残留 `["gemini"]` → `["openai"]`）/ 预设强制流式跳过守卫 / **签名闭环经真实路由**（anthropic-proxy：上游 functionCall 带签名 → 客户端响应含载体 thinking 块，流式经两段 transform 后 `signature_delta` 可重组） / **chat 入站占位兜底经真实路由**（无载体 → 发往上游的请求体中当前 turn 首个 functionCall part 带占位签名、历史回合不带） / 带 signature 回灌的请求上 usage 接缝不变。

### S9 收尾（报告 A8，0.5 人日）

- [x] UI 表单手工验证（gemini 多选出现、覆盖输入框、徽章渲染）——dev:ui 起本地或代码走查（数据驱动，风险低）。
- [x] A1a 报告遗留的收尾项：`ChannelsView` 的 Base URL placeholder 选择逻辑覆盖纯 gemini 渠道（现仍显示 OpenAI 形态占位）；`format-converter.ts` 文件头注释补 Gemini 覆盖说明。
- [x] `bun run check && bun run typecheck && bun run test` 全绿。
- [x] AGENTS.md §6/§8/§10 同步（路由矩阵 gemini 插位、转换口径含 `thinkingLevel` 直映不钳制与 2.5 系 400 面、**签名透传 + 占位兜底**、渠道配套探测）+ §10 表格 channels 说明。spec 更新走 Phase 3.3（`format-conversion.md` / `channel-routing.md` 增补 gemini 节）。

### S10 全范围检查轮（Phase 2.2，2026-11-27，trellis-check 报告的处置）

- [x] **P0 已修（主会话追认）**：`normalizeGeminiSchema` 递归无界——工具 schema 嵌套约 5000 层即 `RangeError`，proxy 侧冒成 HTTP 500、anthropic 路由侧被当成可重试失败并给每把 key 记 60s 冷却。修法：深度上限 64 层（`GEMINI_SCHEMA_MAX_DEPTH`），超出部分原样拷贝 + warn（fail-open，交上游裁决）。
- [x] **P0 已修**：`countTokensViaGemini` 的转换调用在 try 外——结构畸形的 JSON body 让 count_tokens 返回 500（契约恒 200）。修法：转换挪进 try，失败回退本地粗估。
- [x] 测试缺陷：`anthropic-count-tokens.test.ts` 两条 `expect(<object>).not.toContain(...)` 恒真，改为字符串形态；为两处 P0 补 3 条锚点。
- [x] AGENTS.md 三处事实修正（:140 预设排除项、:119 count_tokens 例外、:123 schema 深度上限）。
- [x] **anthropic 入站斜边缓存读拆分**（design D11 修订）：此前这条路径丢掉缓存读、不折价，与 PRD 的 `cachedContentTokenCount → cached_input_tokens` 矛盾，且被测试锁成预期。修法：`geminiToAnthropicResponse` 非流拆分 + `createOpenaiToAnthropicStreamTransform` 新选项 `carryCachedTokens`（默认关，仅 gemini 斜边开启）+ 路由级计费锚点。
- [x] `playground.ts` / `channels.ts` 两处 `isStreamForcingPreset` 判定对称排除 gemini（design D10）。
- [x] proxy 的 gemini 分支剥离 chat / responses 入站消息里客户端自带的 `thought_signature`（design D13 载体来源，浅拷贝不污染共享 parsedBody）。
- **既有行为观察（不在本任务范围，仅记录）**：`buildChannelRequest`（proxy.ts）与循环前的 `anthropicToOpenaiRequest`（anthropic-proxy.ts）均在 try 之外，畸形 body 对所有目标格式都会 500；约 2 万层以上的嵌套会让 `JSON.stringify` 自身溢出（各格式一致）。

## 2. 验证命令

```bash
bun run check        # Biome（tab / 双引号 / organizeImports）
bun run typecheck    # tsc --noEmit
bun run test         # Vitest 全量（含新锚点 tests/proxy-gemini.test.ts）
```

## 3. 与报告 §8.1 的偏差记录（PRD 验收要求）

| # | 偏差 | 理由 |
|---|------|------|
| 1 | 新写原语 **3 个**（#1/#3/#5），非报告 §4.1 全量 6 个 | 出站场景 gemini 恒为目标，反向三件套（#2/#4/#6）仅在 gemini 入站（B 档，已挂起）需要；§8.1 A2/A3 本就只列 3 个，PRD 原「6 个」表述失准（S2/S3 修正） |
| 2 | 斜边组合 **4 函数 + 2 处流式串联**，非「8 个」 | 8 个含依赖 #2 的反向组合（B 档域）；§8.1 A4 实际交付即 4+2（S4 修正） |
| 3 | count_tokens gemini 透传单列为 S6 | §8.1 未单列但 PRD Req 7 明确要求（报告 §3 countTokens 行裁定「进范围」），量 0.5 人日，从 A5 拆出独立可验证 |
| 4 | effort 映射改 `thinkingLevel` 离散直映、**不钳制**；`thinkingConfig` 仅在映射出档位时下发 | 报告建议的 `thinkingBudget` 已被官方弃用（Gemini 4 deprecated、与 level 同传 400），且原公式在 `max_tokens` 缺省时底数未定义；不钳制及其 2.5 系 400 面为用户拍板（design D5，research Q1） |
| 5 | **新增**思考签名透传（anthropic 入站）+ 全协议占位兜底（S4b），+1–1.5 人日 | 报告 §8.3 #2 列为「已知限制」，2026-11-25 官方核验为硬 400（工具循环第二步必挂），用户拍板并入（design D13） |
| 6 | countTokens body 定稿 `generateContentRequest` 形态、URL 去掉重复的版本段 | design D9 笔误修正 + 官方核验（research Q4） |

另有报告未尽的补充项（非偏差）：S5 的强制流式预设 gemini 防御（design D10 新定决策）。总量：报告估 8–10 人日 + 签名 1–1.5 人日。

## 4. 风险文件 / 回滚点

| 文件 | 风险 | 回滚 |
|---|---|---|
| `format-converter.ts`（3050 行 +新增 ~600-800 行） | 大文件追加，须只增不改既有导出 | 纯删新增段 |
| `proxy.ts` / `anthropic-proxy.ts` | 分支链插入，勿动既有分支字节 | revert 分支段 |
| `channel-types.ts` / `channel-routing.ts` | 常量数组插入点（规范序位置错误 → 路由位次错） | revert 常量 |
| `apps/ui/src/core/constants.ts` | 5 处数据驱动常量 | revert |
| `createOpenaiToAnthropicStreamTransform`（既有导出，增量扩展） | 所有 chat→anthropic 流式路径共用 | 新字段缺席即字节一致（测试锁定）；revert 扩展段 |

**整体回滚 = 纯代码 revert**（零迁移零 settings，残留声明经三级兜底回落 `["openai"]` fail-open，design D4/D12）。每步（S1–S9）完成即独立可 revert，S2/S3 原语纯函数可独立合入。

## 5. start 前检查

- [x] prd.md / design.md / implement.md 齐备（complex 任务三件套）
- [x] implement.jsonl / check.jsonl 已 curate（真实 spec/research 条目）
- [x] 用户批准启动（2026-11-25 评审门：thinkingLevel 直映、不钳制、签名透传并入、占位兜底范围均经用户拍板，且选「改完直接启动」）→ `task.py start`
