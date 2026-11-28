# Design: Gemini 原生协议 A 档（出站渠道格式）

> 技术设计定稿。需求与范围见 `prd.md`；完整调研依据见评估报告
> `.trellis/tasks/archive/2026-11/10-28-gemini-native-protocol/research/gemini-native-protocol-evaluation.md`
> （下称「报告」）。本文只写 **A 档定稿决策、与报告的偏差、报告未尽的接缝**，不复抄报告论证。
> 代码锚点均为 2026-11-14 核实值（报告 11-06 撰写，期间仅 UI/归档提交，行号全部复核仍准）。
> **2026-11-25 修订**（评审门复核）：D5（`thinkingLevel` 直映不钳制、`thinkingConfig` 条件化、functionResponse 形状）、D6/D7（签名单列）、新增 D13（签名透传 + 占位兜底）、D9（countTokens 笔误）。官方文档逐字引文见任务目录 `research/gemini-official-docs-verify.md`（文档站已自 ai.google.dev 迁至 aistudio.google.com）。

## 1. 架构定位

gemini 是 chat 枢纽（`format-converter.ts`，3050 行）的**第 4 条辐条**：出站目标格式，入站协议恒为既有三种（chat/responses/anthropic）。复用既有四套机械，各零改动或仅扩常量：

| 机械 | A 档改动量 |
|---|---|
| 路由选择 `selectTargetFormat`（channel-routing.ts:65） | **零改动**（纯查表），只扩 `FORMAT_PREFERENCE`（:34）三条数组 |
| SSE 管线（TransformStream 串联 / `parseUsageFromSse` / 20s 闲置超时 / waitUntil 收尾） | **零改动**（`alt=sse` 把 gemini 流抹平为标准 SSE） |
| 计费 `calculateCost` 六参签名（pricing.ts:64）+ `normalizeUsage` 别名链（usage.ts:48） | **零改动**（usage 由转换器产 OpenAI 形状） |
| 冷却 / 重试 / 多 Key / 白名单 / RPM | **零改动**（`isRetryableStatus` 格式无关，报告 §1.3 已核验） |

## 2. 定稿决策（D1–D12）

### D1 新写原语 = 3 个，不是报告 §4.1 的 6 个 【PRD 偏差 #1】

出站场景 gemini 永远是**目标**格式，需要的是「入站协议 → gemini 请求」与「gemini 响应 → 入站协议」：

| 原语 | 角色 |
|---|---|
| `openaiToGeminiRequest` | chat 入站请求 → gemini（单跳辐条） |
| `geminiToOpenaiResponse` | gemini 非流响应 → chat（单跳辐条） |
| `createGeminiToOpenaiStreamTransform` | gemini SSE → chat SSE（单跳辐条） |

反向三件套（`geminiToOpenaiRequest` / `openaiToGeminiResponse` / `createOpenaiToGeminiStreamTransform`，报告 #2/#4/#6）仅在 **gemini 入站（B 档）** 需要——B 档挂起，本任务不写。PRD 原「6 个原语」表述源自报告 §4.1 全量清单，以 §8.1 A 档拆分（验收基准）为准修正。

### D2 斜边组合 = 4 函数 + 2 处流式串联 【PRD 偏差 #2】

照 pivot 先例（format-converter.ts:2943-2984 每个 3-6 行纯组合）：

```
responsesToGeminiRequest  = responsesToOpenaiRequest → openaiToGeminiRequest
anthropicToGeminiRequest  = anthropicToOpenaiRequest → openaiToGeminiRequest
geminiToResponsesResponse = geminiToOpenaiResponse → openaiToResponsesResponse   （非流）
geminiToAnthropicResponse = geminiToOpenaiResponse → openaiToAnthropicResponse   （非流）
流式斜边 = transform 串联（geminiSSE→chatSSE→responsesSSE / →anthropicSSE），
           接线照 proxy.ts:628-633 pivot 双 transform 串联模式
```

报告 §4.2 的 `geminiToResponsesRequest` / `geminiToAnthropicRequest` 等反向组合依赖 D1 排除的 #2，属 B 档。PRD 原「8 个斜边」修正为「4 个 + 2 处串联」。

### D3 URL 与头（buildChannelRequest gemini 分支，proxy.ts:209 起分支链）

- 非流：`POST {base}/models/{model}:generateContent`
- 流：`POST {base}/models/{model}:streamGenerateContent?alt=sse`（**流式恒加 `alt=sse`**，报告 §2.2 官方核验）
- 头：`x-goog-api-key: {key}`；**剥除 `Authorization`**（照 anthropic 分支剥法），`applyHeaderPolicy` 五层照常
- `base_url` 消费语义归 **openai 类**（`resolveEndpointBaseUrl` channel-routing.ts:95 仅 trim 去尾斜杠、保留 `/v1beta` 版本路径；**不走** anthropic 的 `normalizeBaseUrl` 剥版本）
- 模型名进 URL 路径段（不进 body / 不进 query）——注意 URL 编码用编码安全拼接

### D4 路由插位（channel-routing.ts:34 `FORMAT_PREFERENCE`）

```
chat:        openai > responses > anthropic > gemini > custom   （gemini 新单跳）
responses:   responses > openai > anthropic > gemini > custom   （gemini 两跳 pivot 位）
anthropic:   anthropic > openai > responses > gemini > custom   （同上）
passthrough: openai > responses > custom                        （维持排除：无透传边）
```

`selectTargetFormat` / `inboundProtocolForPath`（:46）本体零改动；A 档无 gemini 入站，`InboundProtocol` 无新增。

### D5 请求转换映射（`openaiToGeminiRequest`）

- **messages → contents**：`system` → `systemInstruction` hoist（多条合并策略照 `openaiToAnthropicRequest` developer 并入 system 惯例）；`assistant` → `role:"model"`；`tool` → `functionResponse` part——**tool_call_id 回溯**匹配最近 assistant 的 `tool_calls` 取函数名，`response` 为 JSON object（如 `{ content: 文本 }`），无匹配 id 时该 part 丢弃 + `[format-converter]` warn。**摆放形状**（research Q3 引文）：一条 assistant 消息 → 恰一个 `role:"model"` content；其后紧跟的连续 `tool` 消息 → **归并进同一个 `role:"user"` content 的 parts**（并行调用的全部 `functionResponse` 同 content、顺序照 tool_calls、不与 `functionCall` 交错）；`role` 只用 `user` / `model`。**id 回放**（2026-11-26 修订，收紧）：**仅当该 assistant 消息带有可解码的真实签名载体**（D13）时，才把非网关自生成形态（`^call_\d+$`）的 tool_call id 视为 Gemini 上游 id，回放时写入 model 回合的 `functionCall.id` 且 `functionResponse.id` 同值；其余情况（自生成 id、无载体）→ 两处都不写，靠 `name` + 顺序对应。为什么收紧：无载体时无法区分「Gemini 自己的 id」与「跨渠道换到 gemini 之前别的上游产生的 id」（OpenAI `call_9KvJ…`、Anthropic `toolu_…`），Gemini 是否接受外来 id 无文档陈述（research NOT FOUND #5），未核验不外发；无 id 形态有效——官方 thought-signatures 文档的并行调用历史示例本身就不带 id。空内容且无 tool_calls 的 assistant 消息不产 content。
- **多模态部件**：`image_url` http(s) → `fileData{fileUri}`、data URL → `inlineData{mimeType,data}`；`input_audio` → `inlineData`；`file` → `inlineData`（仅 base64 PDF）。未知部件丢弃 + warn（照既有惯例，前缀 `[format-converter]`）。
- **tools**：`function.parameters` JSON Schema → Gemini Schema，`type` 小写 → 大写枚举（`string`→`STRING`…）递归归一（`items`/`properties`/`required` 全树）。**可空类型改写**（2026-11-26 增补，A1a 报告 Deviation 6）：数组形态 `type`（`["string","null"]`）与 `nullable: true` → `anyOf: [{ type: 首个非空类型, …其余同级关键字 }, { type: "NULL" }]`——Gemini 的 `type` 是单值枚举，数组原样送出必被拒。只下钻承载子 schema 的关键字（`items` / `properties` / `anyOf` / `oneOf` / `allOf` / `$defs` / `additionalProperties` / `prefixItems`），`required` / `enum` / `const` / `default` / `examples` 里的 `type` 是数据不动；其余关键字原样透传（Gemini 是否接受 `additionalProperties` / `$ref` 等未核验，拒绝即上游 400 透出）。
- **tool_choice**：`auto`→`AUTO`、`required`→`ANY`、`none`→`NONE`（且照 chat→anthropic 惯例保留 tools）、`{type:"function",function:{name}}`→`ANY` + `allowedFunctionNames:[name]`（报告未列，按语义补全）。
- **generationConfig**：`max_tokens`/`max_completion_tokens`→`maxOutputTokens`（缺省不设，不照 anthropic 的 8192 缺省——gemini 上游有自己的模型级默认）；`temperature`→`temperature`、`top_p`→`topP`（Gemini 3.6+ 忽略仍照发，不特判）；`stop`→`stopSequences`；`response_format` `json_schema`→`responseMimeType:"application/json"`+`responseJsonSchema`、`json_object`→仅 `responseMimeType`。
- **reasoning_effort → thinkingLevel**（2026-11-25 改定，取代原 thinkingBudget 口径）：离散档**直映、不钳制**——`minimal→MINIMAL` / `low→LOW` / `medium→MEDIUM` / `high→HIGH` / `xhigh·max→XHIGH`。取值复用 `utils/reasoning.ts` 的 `extractReasoningEffort`（已覆盖 `reasoning_effort ?? reasoningEffort`、字符串 `reasoning`、`reasoning.effort` 三种形态），档位全集即既有 `EFFORT_BUDGET_RATIOS` 键集。客户端不发、发 `none`、数值或未知值 → **整个 `thinkingConfig` 都不设**（上游动态思考，官方默认行为）。映射出档位时发 `thinkingConfig: { thinkingLevel, includeThoughts: true }`——`includeThoughts` **只随档位同行**：API 参考原文 `thinkingConfig`「An error will be returned if this field is set for models that don't support thinking」，无条件单独下发会让非思考模型全量 400（上游自发返回的 thought parts 仍由 D6 映射）。枚举取 **API 参考的大写形式**（`MINIMAL` / `LOW` / `MEDIUM` / `HIGH` / `XHIGH`，research Q1.1）；官方指南 REST 示例写小写（`"low"` / `"xhigh"`），两种写法是否等价**无文档陈述**——锚点测试锁定大写。
  - **为什么弃 budget**：① 现行官方指南（aistudio.google.com/docs/thinking，2026-11-25 核验；文档站已自 ai.google.dev 迁走）控制思考的唯一文档化旋钮是 `thinking_level`，`thinking_budget` 通篇未提；② 原「比值 × maxOutputTokens」公式在 `max_tokens` 缺省时底数为 `undefined`，而同条决策规定缺省不设 `maxOutputTokens`。
  - **不钳制是用户拍板**：各模型支持档位不同（Gemini 4 全系 / 3.8-flash / 3.1-pro 不支持 `minimal`；`xhigh` 仅 gemini-4-neon / hydrogen；清单非穷举——如 `gemini-3.1-flash-lite-image` 只支持 `minimal` / `high`，以 research Q1.2 逐模型表为准），映射后撞上不支持档位 → 上游 400 原样透出（请求级错误：不冷却、不重试、不换渠道），**不维护按模型能力表**。连带后果（当时未查到，如实声明）：**Gemini 2.5 及更早模型只认 `thinkingBudget`**（API 参考「Use with earlier models results in an error」；指南「Gemini 2.5 series models don't support thinkingLevel; use thinkingBudget instead」）→ 这类模型只要客户端带 `reasoning_effort` 即 400 透出。
  - **anthropic 入站斜边不设档位**：既有 `anthropicToOpenaiRequest` 不读 `body.thinking`（format-converter.ts:504-658，全目标格式一致的既有行为），chat 中间体无 `reasoning_effort` → gemini 走上游动态思考。本任务不扩，记为已知缺口。
- **safetySettings**：chat 侧无对应面，字段级丢弃 + warn（报告 §3 裁定）。
- **透传不解释**：body 内若客户端已带 gemini 形状字段（如 `systemInstruction`）——不合并不透传，转换产物只含白名单映射字段（与既有转换器产物构造口径一致）。

### D6 响应转换映射（`geminiToOpenaiResponse`）

- `candidates[0].content.parts`：text 拼接 → `message.content`；`thought:true` parts → `message.reasoning_content`；`functionCall` → `tool_calls`（优先用上游 `functionCall.id`，缺省时生成确定性 id `call_{n}`）；`thoughtSignature` **不进 chat 形状**——由斜边组合函数经 D13 载体透传（仅 anthropic 入站）；citations 等其余元数据不回传。
- `finishReason` → `finish_reason`：`STOP`→`stop`、`MAX_TOKENS`→`length`、其余（`SAFETY`/`RECITATION`/`OTHER`/`MALFORMED_FUNCTION_CALL`…）→ `stop` + **`choices[0].finish_message` 扩展字段 = 原始 finishReason 原文**（报告 §4.1 #3 口径；**不**写进 `message.content`——尾注会污染正文与工具调用链）。两跳经 chat 枢纽时该扩展字段自然丢失，responses / anthropic 客户端只见健康终止——已声明。流式终止 chunk 同口径。**工具调用升格**（2026-11-27 修订，A2 报告）：`STOP` 且本响应产出过 ≥1 个 `functionCall` → `finish_reason: "tool_calls"`（流式看整个响应是否出现过 functionCall part）。依据：Gemini 没有 Anthropic 那种显式的 `tool_use` 停止原因，而 OpenAI 语义是「模型调用了工具即 `tool_calls`」，与 anthropic→chat 方向 `mapStopReason("tool_use") → "tool_calls"` 的既有先例对齐。不升格的后果：`createOpenaiToAnthropicStreamTransform` 把 `stop` 1:1 映成 `end_turn`，靠 `stop_reason === "tool_use"` 驱动工具循环的流式客户端（Claude Code 恒流式）拿到 gemini 响应后不执行工具；非流路径只是靠 `openaiToAnthropicResponse` 的强制改写歪打正着。仅 `STOP` 升格——`MAX_TOKENS` 保持 `length`，其余保持 `stop` + `finish_message`。
- `promptFeedback.blockReason`（无 candidates 时）→ `choices[0].finish_reason:"content_filter"` + `finish_message: blockReason 原文` + 空 content。
- **usageMetadata → usage（OpenAI 形状，报告 §5.2 口径）**：
  - `prompt_tokens = promptTokenCount + (toolUsePromptTokenCount ?? 0)`
  - `completion_tokens = candidatesTokenCount + thoughtsTokenCount`
  - `total_tokens = totalTokenCount`（上游原值，不重算——它含 toolUse 项，≠ prompt+completion 简单和；anthropic 入站路由例外：Anthropic usage 形状无 total 计数器，`normalizeUsage` 以 prompt + completion 推得，该路由既有行为）
  - `prompt_tokens_details.cached_tokens = cachedContentTokenCount`（纯缓存读，官方核验无缓存写字段）
  - `completion_tokens_details.reasoning_tokens = thoughtsTokenCount`（照 anthropic thinking→reasoning_tokens 惯例）
  - `cache_creation_tokens` 恒 NULL

### D7 流转换（`createGeminiToOpenaiStreamTransform`）

gemini SSE `data: {GenerateContentResponse}` → chat SSE chunk：

- text part → `delta.content`；thought part → `delta.reasoning_content`；functionCall → `delta.tool_calls` 增量
- `finishReason` 帧 → 终止 chunk：`finish_reason` + 恰一次 `[DONE]`（flush 不补发）。**usage 同时挂在终止 chunk 与其后的 `choices: []` 尾帧上**（2026-11-26 实施期修订，A1b Deviation 1）：`createOpenaiToAnthropicStreamTransform` 只在带 `finish_reason` 的 chunk 上读 usage（format-converter.ts:1433-1446），usage 只放尾帧会让 anthropic 入站斜边的流式请求**计费记零**；尾帧照发（OpenAI `include_usage` 形状，`parseUsageFromSse` 逐字段合并不重复计）。锚点 `tests/format-converter-gemini-response.test.ts` 锁定两跳后 anthropic / responses 两条腿的 usage。流内 error 的终止 chunk 不带 usage（照 anthropic 腿惯例——错误流的已见部分用量不入账）。
- 逐帧自带 usageMetadata——**只取末帧**（每帧整帧替换、不相加；终止 chunk 时点落 usage）
- 流内脏帧 fail-open 跳过 + warn（照 stream-aggregate 逐事件惯例）
- **签名外带（opt-in）**：`opts.emitThoughtSignatures` 开启时，采集到的签名随对应 delta 的**同一 chat chunk 顶层**输出 `thought_signature: { slot, index?, value }`（D13）；默认关闭，chat / responses 入站的 chunk 字节干净。

### D8 探测 / 模型拉取（channel-testing.ts:55 `probeChannelFormat`）

- gemini 分支：`GET {resolveEndpointBaseUrl(row,"gemini")}/models` + `x-goog-api-key` 头（不用 `?key=` 避免进 URL 日志）。**只发 `x-goog-api-key`，不双发 `Authorization: Bearer`**（2026-11-25 定稿）：官方端点对两种鉴权头并存时的行为无文档陈述，主流中转（new-api / CLIProxyAPI）的 gemini 协议同样读 `x-goog-api-key`——未核验的行为不引入，与 D3「剥除 Authorization」一致；只认 Bearer 的中转站属非标准实现，不在本任务兼容面。
- 响应解析（:116 `payload.data ?? payload` 处小适配）：识别 `payload.models` 数组；`name` 剥 `models/` 前缀。`fetchChannelModels`（:139）的 allSettled 循环与并集去重自动覆盖；channel-probe / channels.ts / newapiChannels.ts 零改动。「有响应即可达」语义不变（401/403 也算可达）。
- **模型清单不按 `supportedGenerationMethods` 过滤**（2026-11-27 定稿，批次 B 报告）：与 openai 格式渠道拉取时忠实列出上游全部模型的行为一致，embedding / TTS / 图像类模型照列，由管理员挑选；探测内部把 Gemini 的 `{ models: [...] }` 归一化为 `{ data: [{ id }] }` 再返回——`channels.ts` / `newapiChannels.ts` 落 `models_json` 时读的是 `payload.data`，原样透传会把列表写成空数组。

### D9 count_tokens（anthropic-proxy.ts:997 `/messages/count_tokens`）

- 目标格式为 gemini 时：透传 `POST {base}/models/{model}:countTokens` + `x-goog-api-key`。**`{base}` 与 D3 同义**（含 `/v1beta` 版本路径，勿再拼一层）——2026-11-25 修订：原文 `{base}/v1beta/models/...` 与 D3 的 base 语义冲突，照字面实现必 404，再被「失败照旧粗估」静默吞掉。
- body 用 **`generateContentRequest` 形态**：`{ generateContentRequest: { model: "models/{model}", contents, systemInstruction?, tools? } }`，取 `anthropicToGeminiRequest`（D2 组合）产物、不含 generationConfig。2026-11-25 官方核验（aistudio.google.com/api-reference/tokens/count-tokens）：顶层 `contents` 与 `generateContentRequest` **互斥二选一**（设了后者则前者被忽略），顶层 `contents` 形态下没有 `systemInstruction` 挂载点——系统提示词与工具声明都占输入 token，Claude Code 类客户端工具声明体量大，漏算会系统性低估。
- 响应 `{totalTokens}` → anthropic 形状 `{input_tokens: totalTokens}`（照 `estimateCountTokensResponse` :191 响应形态）。
- **池的选择顺序**：anthropic 目标池优先（既有行为零变化）；为空时取 gemini 目标池（同样经冷却过滤、单次加权挑选，不重试不换渠道）；两者皆空 → 本地粗估。
- 上游模型名与 `/messages` 同一条改写链（`channel/model` 路由语法优先、其次该渠道的 per-channel 别名命中），同时用于 URL 路径段与 `generateContentRequest.model`。
- 非 gemini 目标 / 上游失败：照旧本地粗估恒 200，不重试不换渠道、零计费零冷却。

### D10 强制流式预设 × gemini 目标防御 【报告未尽接缝，本设计新定】

`stream-aggregate.ts:29 protocolForTargetFormat` 缺省兜底 chat——gemini 目标若被预设强制流式（`forceUpstreamStream`），上游回 gemini SSE，聚合器按 chat 协议解析产出垃圾。**决策：gemini 目标跳过预设的 stream 改写**（预设指纹头/身份头照常生效，仅 body 的 stream:true 强制与工具合规注入跳过）。落点（2026-11-26 修订为**引擎层 fail-safe**）：① `applyClientPreset` 对 `targetFormat === "gemini"` 走与 custom 同款的「仅头生效」分支——`forceUpstreamStream: false` + noop `transformBody`，UA 取 chat 段。理由（亲读 client-presets.ts 核实）：引擎只对 `custom` 短路（:94），其余格式一律进 chat 分支——`forceUpstreamStream = !isStream`（:101）对非流客户端恒真，`ensureToolConformance` 会往 gemini 形状的 body 里注入 chat 形状的工具定义（:119）；守卫放在引擎才不依赖每个调用点记得。② proxy.ts:940 / :1087 两处 `isStreamForcingPreset` 判定并列排除 gemini（`stream_options` 注入与网关侧聚合都不触发）；playground.ts:164 / channels.ts:704 两处同款判定对称排除（2026-11-27 全范围检查补——引擎守卫下它们本就安全，对称排除是为了聚合器将来加分支时不出错）。③ `protocolForTargetFormat` 与聚合器零改动（gemini 永不进聚合）。既有四种格式的预设行为逐字节不变。

理由：聚合器加 gemini 分支 ≈ 0.5 人日，服务的是一个管理员可配但非预期的组合（预设白名单现仅 opencode，其场景是 openai 系上游）；跳过改写语义安全——非流请求走 gemini 非流响应 + `convertResponse` 非流分支，全链路正常。工具合规注入（bash/read/edit）对 gemini 形状 body 的移植留 B 档或真实需求出现再做。

### D11 usage / 计费口径（`pricing.ts` / `normalizeUsage` 零改动）

出站 gemini 响应经 D6/D7 已产 OpenAI 形状 usage → `normalizeUsage` 别名链现成消费；`extractRawUsage` 无需 `usageMetadata` 分支（那是 B 档入站侧义务，报告 §5.2 末段）。`calculateCost(price, prompt, completion, total, cachedInput?, cacheCreation?)` 直接调用：`cachedInput = cachedContentTokenCount`、`cacheCreation` 缺省——双零短路守卫覆盖无缓存请求原路径。per-model `cache_read_price` / 全局 `cache_read_ratio` 对 gemini 模型照常生效（implicit caching 折扣旋钮）。`reasoning` 记录照旧经 `extractReasoningEffort` 从入站请求体读取。
- **anthropic 入站斜边的缓存读拆分**（2026-11-27 全范围检查发现并修订）：既有 chat→anthropic 转换只带 input / output（枢纽规则，spec `format-conversion.md` §3.2），会让这条路径丢掉缓存读、不折价——与本节及 PRD 的 `cachedContentTokenCount → cached_input_tokens` 矛盾（此前的测试把丢失锁成了预期）。该枢纽规则的理由是「OpenAI 形态下缓存拆分不精确」，对 Gemini 不成立：只有缓存读、读数精确。修订：gemini→anthropic 斜边按 Anthropic 语义拆分——`input_tokens = prompt − cached`、`cache_read_input_tokens = cached`；非流在 `geminiToAnthropicResponse` 内完成，流式经 `createOpenaiToAnthropicStreamTransform` 的新选项 `carryCachedTokens`（**默认关**，旧格式字节不变；仅 anthropic-proxy 的 gemini 分支开启）。**不动枢纽方向**（那会改变 anthropic 客户端 × openai 目标的既有计费，属产品决策，不在本任务）。落地依据：计费管线从客户端可见的已转换响应读 usage（anthropic-proxy.ts `parseUsageFromSse(lastResponse.clone())` / 非流 `normalizeUsage`），`normalizeUsage` 对 input 别名 + `cache_read_input_tokens` 折算总量并取缓存读。

### D12 UI / 常量（apps/ui/src/core/constants.ts，5 处——报告说 3 处，实测 5 处）

| 位置 | 改动 |
|---|---|
| :49-50 表单默认值 | `endpoint_overrides` 对象加 `gemini: ""` |
| :59-65 格式多选数组 | 加 `"gemini"` |
| :67-71 覆盖键数组 | 加 `"gemini"`（顺序照规范序插 anthropic 后） |
| :76-79 格式标签 map | `gemini: "Gemini"` |
| :84-87 徽章样式 map | `gemini` 配色（照既有色系挑一色，如 emerald） |

ChannelsView 表单多选 + 覆盖输入框本身数据驱动渲染。

**另有 4 处不在 constants.ts 的 UI 落点**（2026-11-26 实施期 typecheck 暴露，原「零组件改动」判断失准）：`core/types.ts` 的 `ChannelApiFormat` 联合加 `"gemini"`；`core/utils.ts` 的 `parseEndpointOverrides` 结果字面量加 `gemini: ""`；`features/ChannelsView.tsx` 的 `baseUrlPlaceholders` 加 `gemini: "https://generativelanguage.googleapis.com/v1beta"`、`endpointOverridePlaceholders` 加 gemini 占位文案。后三者是 `Record<格式联合, string>` 的穷举对象——联合扩了键就必然缺属性（TS2741），合计 UI 侧 9 处。

worker 侧 `channel-types.ts` 4 处：type union（:3）、`API_FORMAT_WHITELIST`（:45）、`CANONICAL_ORDER`（:56，gemini 插 anthropic 后、custom 前）、`ENDPOINT_OVERRIDE_KEYS`（:148）。`EndpointOverrideKey` 派生类型自动跟随。`normalizeEndpointOverrides`（:229）gemini 走 openai 分支（不剥版本路径）。

### D13 思考签名透传 + 占位兜底 【2026-11-25 新增，用户拍板并入；取代 D6 原「thoughtSignature 不回传」】

**依据**（逐字引文见 `research/gemini-official-docs-verify.md` Q2 / Q3）：Gemini 4 / 3 对带 function call 的响应**总会**在**首个** `functionCall` part 上返回 `thoughtSignature`（并行调用也只在第一个）；无 function call 时签名在响应**最后一个** part；回传要求「原 part 原位原样」；**强制校验只覆盖当前 turn**（最近一条含普通内容的 user 消息之后，`functionResponse` 不开新 turn），当前 turn 内每个 step 的首个 `functionCall` part 缺签名 → **上游 400**（"Function call `FC1` in the `1.` content block is missing a `thought_signature`"）。非 function call part 上的签名建议回传、不校验。

**事实基础**（亲读核实）：`anthropicToOpenaiRequest` 整块跳过 assistant 的 `thinking` 块（format-converter.ts:590），且**每条 anthropic assistant 消息恒产出恰一条 chat assistant 消息**（:566-600，无合并无丢弃）——逐条按序对齐的锚点；`openaiToAnthropicResponse`（:828-892）不产 thinking 块、`tool_calls[].id` 原样成为 `tool_use.id`；`createOpenaiToAnthropicStreamTransform`（:1225-1471）只认 `delta.content` / `delta.tool_calls`。即：签名的载体在既有枢纽里**两个方向都是断的**，必须由斜边组合函数自己穿线。

**载体编码**（纯函数 codec）
- anthropic `thinking` 块的 `signature` 字段承载自分隔 token 串：`zgs1.<slot>.<base64url(key)>.<base64url(原始签名)>`，多 token 以 `;` 连接。
- slot 两种：`fc`（key = 该 functionCall 进 chat `tool_calls` 的 id——**按 id 对应而非按序号**，客户端重排 tool_use 块、上游缺 name 的调用被丢弃都不影响落点；2026-11-26 修订）；`fin`（key 为空）= 非 functionCall part 上的签名（多个取最后一个）。
- 解码：按 `;` 切分，只认 `zgs1.` 前缀 token；前缀不符 / base64 非法 / 空值 → 丢弃不抛。非本网关载体的 `signature`（如真 Anthropic 签名）天然被忽略 → 零签名，等同今日行为。载体来自客户端属**不可信输入**：解码全程不抛，单 token 编码长度上限与 token 数上限兜底（超限丢弃 + warn）。

**采集**（gemini 响应 → token）
- 顺序扫 `candidates[0].content.parts`：part 带 `thoughtSignature` 且含 `functionCall` → `fc`（id = 该调用进 chat `tool_calls` 的 id，即响应转换器既有的 id 规则：上游 `functionCall.id` 优先，缺省 `call_{n}`）；否则 → `fin`（后者覆盖）。thought part（`thought:true`）与流式下的空 text part（官方 FAQ 所述签名可落在空 text part）上的签名并入 `fin`（重建的 model 回合不回放 thought part）。
- 客户端回传的 tool_use id 即回放对齐键。

**响应侧（gemini → anthropic）**
- 非流 `geminiToAnthropicResponse(g)`：`openaiToAnthropicResponse(geminiToOpenaiResponse(g))` 之后，若有 token → `content.unshift({ type: "thinking", thinking: <reasoning_content 或 "">, signature: 载体 })`。
- 流式：`createGeminiToOpenaiStreamTransform(opts?: { emitThoughtSignatures?: boolean })` 开启时在对应 part 的同一 chunk 顶层带 `thought_signature: { slot: "fc", id, value }` 或 `{ slot: "fin", value }`（不产 chunk 的空 text part 单独发一个仅载该字段的 chunk）。`createOpenaiToAnthropicStreamTransform` **增量扩展**：读到该字段 → 收集 token，在 finishReason（或 flush 且已发过 message_start）时、`message_delta` 之前补发恰一个载体 thinking 块（`content_block_start{thinking:""}` → `signature_delta` → `content_block_stop`，index 取递增的下一个）；**该字段缺席时输出与现状逐字节一致**（既有全量测试 + 新增显式回归锚点锁定）。
- 流式载体块是**最后一个** content block、非流式是**第一个**——客户端组装出的 content 位置不同；回放侧扫描任意位置的 thinking 块，不依赖顺序。流式载体块的 `thinking` 恒为空串（`createOpenaiToAnthropicStreamTransform` 不映射 `delta.reasoning_content`）；非流在有签名时带 thought 文本。

**请求侧（anthropic → gemini）**
- `anthropicToGeminiRequest(body)`：`chat = anthropicToOpenaiRequest(body)`；按 1:1 对齐 assistant 消息，把该 anthropic 消息内**所有** `thinking` 块的 `signature` 拼接挂到对应 chat assistant 消息的内部字段 `thought_signature`（仅存在于两跳之间，不出网关）；再 `openaiToGeminiRequest(chat)`。
- `openaiToGeminiRequest`：assistant 消息带 `thought_signature` → 解码：`fc` → tool_call id 相同的那个 functionCall part（无匹配 → 丢弃）；`fin` → 该 model 回合内**最后一个尚无签名的 part**（全部已有 → 丢弃）。解码出 ≥1 个合法 token 即视为「带真实签名载体」，满足 D5 的 id 回放前提。

**占位兜底**（全入站协议，用户拍板）
- `openaiToGeminiRequest` 构建 contents 时维护「当前 turn」：遇到含**非 `functionResponse` part** 的 user content 即重置，其后的 model content 都属于当前 turn；历史里没有这样的 user content → 全部 model content 视为当前 turn（fail-safe）。
- 当前 turn 内每个 model content：应用真实签名后，**首个 `functionCall` part 仍无签名** → 注入 `thoughtSignature: "skip_thought_signature_validator"`。历史回合不注入（上游不校验）。
- 语义：真实签名优先；占位只消除硬 400，该步推理连续性降级。

**范围**：真实签名透传仅 anthropic 入站斜边；chat / responses 入站靠占位兜底维持工具循环（无推理连续性），记为已知限制。

**载体来源**（2026-11-27 全范围检查补）：只有 `anthropicToGeminiRequest` 会挂内部字段 `thought_signature`。proxy.ts 的 gemini 分支在转换前剥离 chat / responses 入站消息里客户端自带的同名字段——否则 chat 入站客户端可以伪造「真实签名」让网关回放任意签名并回写外来 id（只影响其自身请求、量受 codec 上限约束，属低优先级，顺手闭合）。剥离必须浅拷贝：`parsedBody` 的 `messages` 数组跨重试轮 / 跨渠道共享，不得原地修改。

## 3. 转换接缝矩阵（convertResponse 接线总表）

> anthropic 入站行的三个产物均为 D13 签名感知版本：请求侧挂内部载体字段、响应侧注入载体 thinking 块、流式开启 `emitThoughtSignatures`。

| 入站 \ 目标 | gemini 单跳 | 经 chat 两跳 |
|---|---|---|
| chat（proxy.ts:560） | #1 请求 / #3 响应 / #5 流 | — |
| responses（proxy.ts） | `responsesToGeminiRequest` / `geminiToResponsesResponse` / geminiSSE→chatSSE→responsesSSE 串联 | 同左（就是两跳） |
| anthropic（anthropic-proxy.ts） | `anthropicToGeminiRequest` / `geminiToAnthropicResponse` / geminiSSE→chatSSE→anthropicSSE 串联 | 同左 |

`stream_options.include_usage` 注入 gate（「最终上游体为 chat completions 形状」）对 gemini 上游体天然跳过，零改动（与 anthropic/responses 上游同理）。

## 4. 兼容性 / 回滚（照 pivot 哲学，报告 §8.2）

- **零迁移**：`api_formats` / `endpoint_overrides` 均字符串 JSON 列，无 schema 变更、无新表、无新 settings 键。
- **回滚 = 纯代码 revert**：白名单/偏好序/转换器/分支/UI 常量一并回退后，存量渠道残留 `["gemini"]` 经 `filterWhitelisted`（channel-types.ts:66）剔除 → `parseApiFormats`（:92）三级兜底回落 `["openai"]`，fail-open 可路由；`endpoint_overrides` 残留 `gemini` 键被读侧 `ENDPOINT_OVERRIDE_KEYS` 白名单过滤（:186），无害。
- 行为回滚语义同 pivot：斜边回 503 `no_available_channels`。
- **D13 零残留**：载体是网关自有编码——回滚后客户端回传的旧载体 thinking 块被既有转换器整块跳过（即今日行为）；`createOpenaiToAnthropicStreamTransform` 的扩展以「新字段缺席即字节一致」为界，revert 扩展段即复原。

## 5. 风险清单（承接报告 §8.3，全部如实声明；2026-11-25 重写 1–2 并增补）

1. **档位不钳制的 400 面**（用户拍板）：`minimal` 在 Gemini 4 全系 / 3.8-flash / 3.1-pro、`xhigh` 在非 4-neon / hydrogen、`medium` 在旧款 3-pro-preview，以及 **Gemini 2.5 及更早模型的任意档位**（只认 `thinkingBudget`）——上游 400 原样透出。枚举大小写取 API 参考大写形式，等价性无文档陈述。`geminiToOpenaiRequest` 反推不做（B 档才涉及）。
2. **签名透传的客户端依赖**：真实签名闭环仅 anthropic 入站，且依赖客户端原样回传 `thinking` 块（Claude Code 类会做；会剥离 thinking 的客户端退化为占位兜底）。流式载体块是**最后一个** content block（官方 Anthropic 流 thinking 恒在首位），载体块 `thinking` 文本可为空——**均未对真实客户端验证**，上线后须用真实 Claude Code × gemini 渠道跑工具回环冒烟。chat / responses 入站仅占位兜底：循环可继续、该步推理连续性降级。官方对注入占位签名的定位是「无法避免时的逃生口」，对自定义 function call block 的措辞为 "strongly discouraged"。
3. **https URL → fileData 兼容性**：Gemini 官方文档 fileUri 声明 gs:// 与 Files API URI；http(s) 直填 fileData 是 new-api/CLIProxyAPI 参考实现口径（报告 §4.1），本仓库未独立核验——若上游拒收，降级 = 丢弃该部件 + warn（照未知部件惯例），不阻塞主链路。锚点测试只锁网关侧转换形状，不锁上游行为。
4. **totalTokenCount ≠ prompt+completion**（含 toolUse）——统计对账页若做加和校验会出差异，AGENTS.md 补记时标注。
5. **countTokens 形态**——已闭合（2026-11-25 核验，官方文档站已迁至 aistudio.google.com）：顶层 `contents` / `generateContentRequest` 互斥二选一，定稿后者（D9）。残余风险仅中转站对该形态的兼容性，失败有本地粗估兜底。
6. **`temperature` / `topP` 的前瞻性 400**：Gemini 4 / 3.6+ 目前静默忽略并返回弃用警告头，官方称 "will return 400 errors in a future release"；本任务照发不特判，届时需另立项剥离。
7. **小 `max_tokens` × 思考模型**：`maxOutputTokens` 含 thought tokens（官方引文），客户端给的额度可能被思考吃光导致空输出（`MAX_TOKENS`）且照常计费——忠实映射不特判。

## 6. 测试锚点设计

`tests/proxy-gemini.test.ts`（照 `proxy-pivot.test.ts` 1193 行模板）：

- **矩阵**：chat/responses/anthropic 入站 × gemini 目标 × 非流/流；usage 接缝 prompt>0 + cached 折价断言；工具往返（tools 定义 + tool_calls 响应 + tool 消息回灌）；error 终止形态（gemini 上游错误 → 各入站协议健康终止/透传）；偏好序（多格式声明渠道选 gemini 的位次）。
- **单测**：转换原语纯函数（Schema 大小写归一、role 映射、fileData/inlineData 分支、finishReason 映射、usageMetadata 六字段口径）；探测响应解析（`payload.models` + 前缀剥离）；count_tokens gemini 透传分支；预设强制流式跳过守卫。
- **回滚形状**：白名单剔除 + 三级兜底回落断言（D12）。
- **签名透传闭环**（D13）：非流式 + 流式 ×（响应携带载体 thinking 块 → 请求回灌后对应 functionCall part 的 `thoughtSignature` 与上游原值逐字节相同）；并行调用只在首个 part 带签名；载体块位于 assistant content 任意位置均可被回放侧找到。
- **占位兜底**：chat 入站无载体 → 当前 turn 内每个 step 的首个 functionCall part 带占位签名；历史回合不注入；真实签名在场时不被占位覆盖；`functionResponse`-only 的 user 回合不开新 turn。
- **零回归**：请求与响应均无签名时，gemini 转换产物与 anthropic 转换流（text + tool）同扩展前**逐字节一致**。
