# Gemini Format — 渠道目标格式 `gemini`（Gemini generateContent 出站）契约

> 来自任务 `11-06-gemini-outbound-format`（design D1–D13，2026-11-27）。改动 `services/format-converter.ts` 末段 Gemini 出站节、`services/gemini-thought-signature.ts`、两条代理链路的 gemini 分支（`routes/proxy.ts` / `routes/anthropic-proxy.ts`）、`countTokensViaGemini`、`probeChannelFormat` gemini 分支、预设引擎的格式分支，或给 `api_formats` 再加取值之前必读。
> 枢纽通用契约（usage 末 chunk、fail-open 部件丢弃、流式不变量、pivot 组合规则）见 [format-conversion.md](./format-conversion.md)，路由位次与端点解析见 [channel-routing.md](./channel-routing.md)——本文件不重复，只写 gemini 独有的可执行契约。行为摘要见 AGENTS.md §8「gemini 渠道格式」。
> 枚举字符串、签名规则、countTokens 形态的依据是任务目录 `research/gemini-official-docs-verify.md`（官方文档逐字引文，2026-11-25 核验）——**不得凭记忆改写**。

---

## Scenario: gemini 目标格式（chat 枢纽的第 4 条辐条）

### 1. Scope / Trigger

- 跨层请求 / 响应契约变更（转换产物即上游请求体，转换响应即客户端可见协议），命中 code-spec 强制深度。
- gemini **恒为目标格式**：入站仍是 chat / responses / anthropic 三种，`InboundProtocol` 无新增（gemini 入站 = B 档，挂起）。
- 触发场景：新增 / 修改 Gemini 请求或响应映射、thinking 档位表、thought-signature 载体或占位规则、gemini 分支的 URL / 鉴权头、预设引擎格式分支、count_tokens / 探测分支、`api_formats` 再加取值。
- 零迁移、零 settings 键、零 env（`channels.api_formats` / `endpoint_overrides` 是既有字符串 JSON 列，`gemini` 只是新取值）；回滚 = 纯代码 revert。

### 2. Signatures

```ts
// apps/worker/src/services/format-converter.ts —— Gemini 出站节（文件末段；函数声明，与书写顺序无关）
// 单跳辐条 ×3（design D1）。Gemini 恒为目标：入站 chat / responses / anthropic 中后两者到达此处时已摊平到 chat 枢纽
export function openaiToGeminiRequest(body: OpenAIChatRequest): Record<string, unknown>;
export function geminiToOpenaiResponse(geminiBody: Record<string, unknown>): Record<string, unknown>;
export function createGeminiToOpenaiStreamTransform(opts?: {
	emitThoughtSignatures?: boolean; // 默认关：关时任何 chunk 都不带 thought_signature 键
}): TransformStream<Uint8Array, Uint8Array>;
// 斜边组合 ×4（design D2，纯组合，零新增单跳转换器）
export function responsesToGeminiRequest(body: ResponsesRequest): Record<string, unknown>;
export function geminiToResponsesResponse(geminiBody: Record<string, unknown>): ResponsesResponseBody;
export function anthropicToGeminiRequest(body: AnthropicRequest): Record<string, unknown>;
export function geminiToAnthropicResponse(geminiBody: Record<string, unknown>): Record<string, unknown>;
// Schema 归一：tools[].function.parameters 与 response_format json_schema 共用
export function normalizeGeminiSchema(schema: unknown): Record<string, unknown>;

// 既有导出，本任务的两处增量扩展——均「默认关 / 字段缺席 → 输出字节一致」
export function createOpenaiToAnthropicStreamTransform(
	model: string,
	opts: { carryCachedTokens?: boolean } = {}, // 默认关；仅 anthropic-proxy 的 gemini 分支传 true
): TransformStream<Uint8Array, Uint8Array>;

// apps/worker/src/services/gemini-thought-signature.ts —— 纯函数：不读 DB / settings / 网络 / crypto，任何输入不抛
export type GeminiThoughtSignature =
	| { slot: "fc"; id: string; value: string } // 属于某个 functionCall part；id = 该调用进 chat tool_calls 的 id
	| { slot: "fin"; value: string }; // 无 function call 的 step 的签名（落最后一个 part）
export const GEMINI_DUMMY_THOUGHT_SIGNATURE = "skip_thought_signature_validator";
export function readThoughtSignatureToken(value: unknown): GeminiThoughtSignature | null; // 流式 chunk 字段与 codec 共用的形状校验
export function encodeThoughtSignatureCarrier(tokens: readonly GeminiThoughtSignature[]): string;
export function decodeThoughtSignatureCarrier(signature: unknown): GeminiThoughtSignature[];
export function geminiToolCallId(upstreamId: unknown, index: number): string; // 上游 id 非空取之，否则 `call_${index}`
export function collectGeminiThoughtSignatures(geminiBody: unknown): GeminiThoughtSignature[];
export function applyThoughtSignatures(
	parts: GeminiPart[], // 被原地改写的「一个 model content」的 parts
	functionCallParts: ReadonlyMap<string, GeminiPart>, // chat tool call id → functionCall part
	tokens: readonly GeminiThoughtSignature[],
): number; // 应用的 token 数
export function injectDummyThoughtSignatures(contents: GeminiContent[]): number; // 原地改写；返回注入的 part 数

// apps/worker/src/routes/proxy.ts —— 模块内 helper（非导出），buildChannelRequest 的 gemini 分支在转换前调用
function stripClientThoughtSignatures(
	parsedBody: Record<string, unknown>,
): Record<string, unknown>; // 无消息带 thought_signature 键 → 原引用直通（零分配）；否则浅拷贝，仅带键的消息逐条浅拷贝并删键

// apps/worker/src/routes/anthropic-proxy.ts —— 模块内 helper（非导出）
async function countTokensViaGemini(params: {
	channel: ChannelRecord;
	upstreamModel: string;
	parsedBody: Record<string, unknown> | null;
	requestText: string;
	policy: ProxyHeaderPolicy;
}): Promise<Response>;
```

- **依赖方向（铁律）**：`format-converter.ts` import `gemini-thought-signature.ts`，**反向禁止**——id 规则 `geminiToolCallId` 放在后者的原因就是让响应转换器与签名采集派生**同一个** id。`GeminiPart` / `GeminiContent` 是两文件各自的模块内部类型（未导出）。
- **单一实现（非导出 helper，改映射只改这一处）**：`geminiUsageToChat`（非流响应与流式两个终止 chunk 共用）、`mapGeminiFinishReason(finishReason, hasFunctionCalls)`、`readGeminiResponseParts`、`resolveGeminiThinkingLevel`、`splitChatCachedTokens(usage): { inputTokens, cacheReadTokens } | undefined`（chat→anthropic 腿的缓存读拆分，§3.9）。
- **内部字段**：`OpenAIMessage.thought_signature?: string`——只由 `anthropicToGeminiRequest` 在两跳之间挂上、只被 `openaiToGeminiRequest` 读取，不出网关、不序列化给客户端；`proxy.ts` 的 gemini 分支在转换前剥离 chat / responses 入站消息里客户端自带的同名字段（`stripClientThoughtSignatures`，§3.8）。
- **DB / settings / env**：无新增。

模块内常量（非导出；改值必须同步 §6 的锚点）：

| 常量 | 值 | 作用 |
|---|---|---|
| `GEMINI_THINKING_LEVELS` | `minimal→MINIMAL` / `low→LOW` / `medium→MEDIUM` / `high→HIGH` / `xhigh→XHIGH` / `max→XHIGH` | 档位直映表（键集 = `EFFORT_BUDGET_RATIOS` 键集） |
| `GEMINI_GATEWAY_TOOL_CALL_ID` | `/^call_\d+$/` | 网关自生成 id 的形态——永不回放给上游 |
| `GEMINI_SHAPED_REQUEST_KEYS` | `contents` / `systemInstruction` / `generationConfig` / `safetySettings` / `toolConfig` / `cachedContent`（各含 snake_case 变体） | 客户端自带 gemini 形状字段：不合并、不透传 |
| `GEMINI_SCHEMA_TYPES` | `string→STRING` `number→NUMBER` `integer→INTEGER` `boolean→BOOLEAN` `array→ARRAY` `object→OBJECT` `null→NULL` | Schema `type` 大写枚举 |
| `GEMINI_SCHEMA_MAX_DEPTH` | `64` | Schema 递归深度上限 |
| `CARRIER_PREFIX` / `CARRIER_SEPARATOR` | `"zgs1."` / `";"` | 载体文法 |
| `CARRIER_TOKEN_LIMIT` / `CARRIER_TOKEN_ENCODED_LIMIT` | `64` / `65536` | 载体（不可信输入）的 token 数与单 token 编码长度上限 |

接线点：

| 接线点 | 职责 |
|---|---|
| `proxy.ts` `buildChannelRequest` 的 `apiFormat === "gemini"` 分支 | URL / 鉴权头 / 转换前 `stripClientThoughtSignatures` / 请求体转换（chat 单跳、responses 两跳）/ `injectSystemPromptGemini`；Playground 与 test-model 经同一函数生效 |
| `proxy.ts` `convertResponse` 的 gemini 分支 | 非流 `geminiToOpenaiResponse` / `geminiToResponsesResponse`；流式单 transform 或双 transform 串联（**不**开 `emitThoughtSignatures`） |
| `anthropic-proxy.ts` 的 `apiFormat === "gemini"` 分支 | 请求体取**原始 anthropic 体** `anthropicToGeminiRequest(parsedBody)`；流式 `createGeminiToOpenaiStreamTransform({ emitThoughtSignatures: true })` → `createOpenaiToAnthropicStreamTransform(model, { carryCachedTokens: true })` |
| `anthropic-proxy.ts` `countTokensViaGemini` | `/messages/count_tokens` 的 gemini 透传（仅 anthropic 目标池为空时） |
| `client-presets.ts` `applyOpencodeZenV1` | gemini 目标的引擎层守卫（仅头生效） |
| `channel-testing.ts` `probeChannelFormat` | `GET {base}/models` 探测与模型清单归一 |
| `utils/client-disguise.ts` `injectSystemPromptGemini` | 渠道伪装提示词前置进 `systemInstruction` |

零改动面（改 gemini 之前先确认没被顺手破坏）：`selectTargetFormat` / `inboundProtocolForPath`（只扩 `FORMAT_PREFERENCE`）、SSE 管线（`parseUsageFromSse` / 20s 闲置超时 / waitUntil 收尾）、`calculateCost` / `normalizeUsage`、冷却 / 重试 / 多 Key / 白名单 / RPM（`isRetryableStatus` 格式无关）、`protocolForTargetFormat` 与聚合器、channel-probe / channels.ts / newapiChannels.ts（经 `fetchChannelModels` 自动跟随）。

### 3. Contracts

#### 3.1 URL 与鉴权头

- 非流 `POST {base}/models/{model}:generateContent`；流式 `POST {base}/models/{model}:streamGenerateContent?alt=sse`。`alt=sse` **只出现在流式 URL**——流意图由端点表达，body 永不携带 `stream`。
- `{base}` = `resolveEndpointBaseUrl(channel, "gemini")`：**openai 类**规则（去尾斜杠、保留版本路径如 `/v1beta`），不得再手拼版本段；每格式端点覆盖键 `gemini`（值同样保留版本路径）。
- `{model}` 是 URL 路径段（`encodeURIComponent`），取已过 `channel/model` 路由语法 + per-channel 别名改写后的上游模型名；不进 body、不进 query。
- 鉴权头**只有** `x-goog-api-key: {key}`。`proxy.ts` 分支另 `headers.delete("Authorization")` + `headers.delete("x-api-key")`——兄弟分支会用上游 key 覆盖客户端的 `x-api-key`（它们的上游读这个头），Gemini 上游不读，留着只会把客户端凭据原样转发；`anthropic-proxy.ts` 分支本就 `new Headers()` 新建集合。随后 `applyHeaderPolicy` 五层照常（[proxy-headers.md](./proxy-headers.md)），custom / 伪装 / 预设 / 全局注入仍可显式加回任何头。
- 预设头照常生效，但 gemini 目标**仅头生效**（引擎层守卫，见 [client-presets.md](./client-presets.md)）：无 `transformBody` 调用点、永不强制上游流式、不进聚合器。`proxy.ts`（`stream_options` 预注入候选池 + 聚合 gate）、`playground.ts`、`channels.ts` test-model 共四处 `isStreamForcingPreset` 判定并列排除 gemini——对称防御，引擎守卫下不排除也安全。
- 伪装提示词 `injectSystemPromptGemini(geminiBody, prompt)` 在转换产物上前置为 `systemInstruction` 的首 part（转换产物每尝试新建，mutate 不外泄）。

#### 3.2 上游请求体（`openaiToGeminiRequest`）

产物形状 `{ systemInstruction?, contents, tools?, toolConfig?, generationConfig? }`，键序即此顺序、全 lowerCamelCase；不含 `model`、不含 `stream`。**白名单构造**：没有 chat 侧映射的字段丢弃而非猜测；不可用部件丢弃 + warn（消息以 `[format-converter]` 前缀）而不让单个脏部件 400 整个请求（[format-conversion.md](./format-conversion.md) §3.4 同哲学）。**输入 body 永不被 mutate**（跨重试轮 / 跨渠道共享）。

| chat 侧 | gemini 侧 | 规则 |
|---|---|---|
| `system` / `developer` 消息 | `systemInstruction: { parts: [{ text }] }` | hoist 成单个 text part：单条消息内各 text part 以 `\n` 连接，多条消息间以 `\n\n` 连接；整体空白则不发该字段 |
| `user`（及 system / developer / assistant / tool 之外的任何 role） | `contents[]` 的 `role:"user"` | string → 单 text part；part 数组逐个转换；全部丢弃或为空 → 回退单个空 text part |
| `assistant` | `role:"model"`，一条消息恰一个 content | 既无内容又无 `tool_calls` → 不产 content；text part 在 functionCall part 之前 |
| `tool` 消息 | `functionResponse: { name, response: { content }, id? }` | **归并进紧随该 model content 的同一个 `role:"user"` content**，顺序照 `tool_calls`（非 tool 消息到达顺序）、不与 functionCall 交错；`content` = 字符串原样 / text part 无分隔拼接 / 其余 `""` |
| `tool_calls[]` | `functionCall: { name, args, id? }` | `args` 恒为对象：`arguments` 字符串解析失败或非对象降 `{}`；缺 `function.name` → 丢弃该调用 + warn |
| `tools[]` | `tools: [{ functionDeclarations: [{ name, description?, parameters? }] }]` | `parameters` 仅在客户端给了对象时发出（不注入空 OBJECT）；非 function 工具与缺 name 的声明丢弃 + warn |
| `tool_choice` | `toolConfig.functionCallingConfig` | `auto→AUTO`、`required→ANY`、`none→NONE`（tools 照发）、指定函数→`ANY` + `allowedFunctionNames: [name]`；无可用工具声明时不发 `toolConfig`；未知模式 → 丢弃 + warn |
| `max_completion_tokens`（优先）/ `max_tokens` | `generationConfig.maxOutputTokens` | 缺省不设（无 8192 兜底——上游有自己的模型级默认） |
| `temperature` / `top_p` / `stop` | `temperature` / `topP` / `stopSequences` | 照发不特判、不因 thinking 剥离；空 stop 列表不发 |
| `response_format` `json_object` | `responseMimeType: "application/json"` | — |
| `response_format` `json_schema` | `responseMimeType` + `responseJsonSchema: normalizeGeminiSchema(schema)` | `name` / `strict` 丢弃 |
| `reasoning_effort` | `generationConfig.thinkingConfig` | 见 §3.3 |

- `role` 只用 `user` / `model`（API 参考 `Content.role`）。
- **配对不被拆开**：夹在 assistant `tool_calls` 与其 tool 结果之间的 user 消息被暂缓，等 functionResponse content 发出后再发——保证 model content 与其 functionResponse content 相邻。
- **`tool_call_id` 回溯**：只匹配**最近一条在前**的 assistant 消息的 `tool_calls`（同 id 首见优先）；无匹配 → 该 tool 消息丢弃 + warn。
- 客户端在 chat body 里自带的 gemini 形状字段（`GEMINI_SHAPED_REQUEST_KEYS`）不合并不透传——单条汇总 warn `[format-converter] dropped gemini-shaped request fields`；其余未知 chat 字段静默丢弃。

#### 3.3 thinking 映射：`reasoning_effort` → `thinkingLevel`（直映、不钳制）

- 取值复用 `utils/reasoning.ts` 的 `extractReasoningEffort`（`reasoning_effort ?? reasoningEffort` → 字符串 `reasoning` → `reasoning.effort`）。responses 入站的 `reasoning.effort` 先经 `responsesToOpenaiRequest` 变成 `reasoning_effort`，同样存活。
- 映射表 = `GEMINI_THINKING_LEVELS`，**逐字直映、不钳制、不查模型能力表**。取值是 API 参考的大写枚举（`MINIMAL` / `LOW` / `MEDIUM` / `HIGH` / `XHIGH`）；官方指南的 REST 示例写小写，两种写法是否等价**无文档陈述**——锚点测试锁定大写。
- `thinkingConfig` **只在映射出档位时下发**，形状恒为 `{ thinkingLevel, includeThoughts: true }`。`includeThoughts` 只随档位同行，不单独发。
- 不发 `thinkingConfig` 的情形：缺省、`"none"`、数值、未知字符串、只带 anthropic 风格的 `thinking` 对象（`extractReasoningEffort` 不读它）→ 上游动态思考（官方默认行为）。
- `thinkingBudget` **永不发送**（Gemini 4 上已弃用，且与 `thinkingLevel` 同传即 400）。
- anthropic 入站斜边**不设档位**：`anthropicToOpenaiRequest` 不读 `body.thinking`，chat 中间体无 `reasoning_effort` → 上游动态思考（已知缺口，见 Known Limitations）。
- 上游自发返回的 thought part 与 `includeThoughts` 无关——照常映射为 `reasoning_content`（§3.5）。

#### 3.4 Schema 归一（`normalizeGeminiSchema`）

Gemini Schema 是 `type` 取**大写单值枚举**的 JSON Schema。三条规则：

1. **`type` 值大写化**（大小写不敏感匹配；已大写或未知值原样）：`GEMINI_SCHEMA_TYPES`。
2. **只下钻承载子 schema 的关键字**，其余关键字（`enum` / `const` / `default` / `examples` / `required` / `description` …）逐字拷贝、**绝不进入**——里面的 `type` 是数据不是类型标注：
   - 单子 schema：`items` `additionalProperties` `additionalItems` `unevaluatedProperties` `unevaluatedItems` `contains` `propertyNames` `not` `if` `then` `else`
   - 子 schema 数组：`allOf` `anyOf` `oneOf` `prefixItems`
   - 名 → 子 schema：`properties` `patternProperties` `dependentSchemas` `definitions` `$defs`
3. **可空类型改写为 `anyOf`**：数组形态 `type`（如 `["string","null"]`）与 `nullable: true` → `anyOf: [{ type: <首个非空类型>, …其余同级关键字 }, …每个后续非空成员一个分支, { type: "NULL" }]`（仅 null 被接纳时才有 NULL 分支；`nullable: true` 而自身没有 `type` 时，schema 本身就是非空分支）；只有一个分支时内联；`nullable` 键**永不外发**。Gemini 的 `type` 是单值，数组原样送出必被拒。

边界：嵌套深度 `>= GEMINI_SCHEMA_MAX_DEPTH`（64）的子 schema**浅拷贝原样透传**（`type` 大小写不动）+ 一条 warn——fail-open 交上游裁决；非对象输入 → `{}`；永不 mutate 输入。`additionalProperties` / `$ref` 等其余关键字原样透传，Gemini 是否接受**未核验**——上游拒收即 400 透出。

#### 3.5 上游响应 → chat（`geminiToOpenaiResponse`）

- 只读 `candidates[0]`。`content.parts` 按序分类：text part 无分隔拼接 → `message.content`（恒有，缺省 `""`）；`thought: true` part 拼接 → `message.reasoning_content`（为空则省略键）；`functionCall` → `message.tool_calls[]` `{ id, type: "function", function: { name, arguments } }`（`arguments` 是 JSON 字符串；非对象 `args` 降 `{}`）。
- **工具调用 id** = `geminiToolCallId(fn.id, index)`：上游 `functionCall.id` 非空则用之，否则生成确定性 `call_{index}`；`index` 是该调用在本响应全部 functionCall part 中的序号（被丢弃的调用也占号）。
- 无 chat 映射的 part（`inlineData` / `executableCode` …）静默跳过；`functionCall` 缺 name → 丢弃 + warn（客户端无从执行）。
- `finishReason` 映射（`mapGeminiFinishReason`，大小写不敏感匹配）：

| `candidates[0].finishReason` | `finish_reason` | `finish_message`（choice 上的扩展字段） |
|---|---|---|
| `STOP` 且本响应产出过 ≥1 个 `tool_calls` | `tool_calls` | 无 |
| `STOP`、无 `tool_calls` | `stop` | 无 |
| `MAX_TOKENS` | `length` | 无 |
| 其余（`SAFETY` / `RECITATION` / `OTHER` / `MALFORMED_FUNCTION_CALL` …） | `stop` | 原始 finishReason 原文 |
| 无任何输出 + `promptFeedback.blockReason` | `content_filter` | blockReason 原文 |
| 缺失 / 空 / 非字符串 | `stop` | 无 |

- `finish_message` **只放扩展字段、绝不写进 `message.content`**（尾注会污染正文与工具调用链）；两跳经 chat 枢纽时该字段丢失——responses / anthropic 客户端只见健康终止。
- `thoughtSignature` 是唯一「被读取但不进 chat 形状」的上游字段（留给 §3.8 的载体）；`safetyRatings` / `citationMetadata` / `groundingMetadata` 等其余元数据一律不外泄（产物逐字段构造）。
- 包装：`id: chatcmpl-<uuid>`、`object: "chat.completion"`、`model` 取 `modelVersion`（回退 `model`，再回退 `""`）。畸形 body 不抛，产出空 assistant 消息。

#### 3.6 流式（`createGeminiToOpenaiStreamTransform`）

上游 `alt=sse` 的 `data: {GenerateContentResponse}` 帧 → chat SSE chunk：

- 首个有效帧发 `delta: { role: "assistant" }` chunk；之后**一 part 一 chunk**、保持 content 顺序。`functionCall` 恒整帧到达 → 一条**完整**的 `delta.tool_calls` entry（`index` 跨帧累计、id 规则同 §3.5）；空 text part 不发 chunk。
- **终止序列**（`finishReason` 帧触发）：finish chunk（`finish_reason` [+ `finish_message`] [+ `usage`]）→ **恰一个** `choices: []` + `usage` 尾帧（仅上游报告过 usage 时）→ `data: [DONE]` **恰一次**（`flush()` 不补发）。usage 同时挂两处的理由见 §3.9。
- usage = `geminiUsageToChat(末帧 usageMetadata)`：**只取末帧、整帧替换、不跨帧相加**（后一帧缺的计数器保持缺失，不被前一帧补上）。
- 流内 `error` 载荷（`{"error": …}`）→ 一条终止 chunk（`finish_reason: "stop"`）+ `[DONE]` + warn，**不带 usage**；其后所有帧忽略（流已 200，悬挂客户端比降级终止更糟）。
- 无 `finishReason` 帧就结束的流**保持未终止**：不补 finish chunk、不补 `[DONE]`（没有 `flush()`）。
- 脏帧 fail-open 跳过 + warn：非法 JSON、非对象、不含 `candidates` / `usageMetadata` / `promptFeedback` / `error` 任一、`candidates` 非数组。上游追加的 `[DONE]` 与空 data 行不是帧。
- `finish_reason` 语义同 §3.5：流中**任何位置**出现过 functionCall part，终止帧的 `STOP` 即 `tool_calls`（终止帧通常不带 parts，靠响应级标记判定）。

#### 3.7 两跳斜边（经 chat 枢纽，[format-conversion.md](./format-conversion.md) §3.7 同款组合）

| 入站 | 请求 | 非流响应 | 流式（接线点 pipeThrough 串联，中间 chat 流不落线） |
|---|---|---|---|
| responses | `responsesToGeminiRequest` = `openaiToGeminiRequest(responsesToOpenaiRequest(body))` | `geminiToResponsesResponse` = `openaiToResponsesResponse(geminiToOpenaiResponse(g))` | `createGeminiToOpenaiStreamTransform()` → `createOpenaiToResponsesStreamTransform()` |
| anthropic | `anthropicToGeminiRequest`（两跳之间穿载体，§3.8） | `geminiToAnthropicResponse`（两跳之后注入载体块 + 重写 usage，§3.8 / §3.9） | `createGeminiToOpenaiStreamTransform({ emitThoughtSignatures: true })` → `createOpenaiToAnthropicStreamTransform(model, { carryCachedTokens: true })` |

- anthropic 腿的停止原因经 `mapFinishReason`：`tool_calls→tool_use`、`length→max_tokens`、`content_filter→refusal`、其余 `end_turn`。
- responses 腿：`tool_calls` → `function_call` 输出项（`call_id` = chat 工具调用 id）；`MAX_TOKENS` → `status: "incomplete"` + `incomplete_details`。
- **有损声明**：`finish_message` 扩展字段两跳后丢失——responses / anthropic 客户端拿不到原始 finishReason 原文（anthropic 腿上 `stop` 读作 `end_turn`、`content_filter` 读作 `refusal`）；thought 文本与 `thoughtSignature` 不进 Responses 腿。
- `stream_options.include_usage` 注入 gate 键于「最终上游体为 chat completions 形状」——gemini 上游体是白名单构造，天然不携带；gemini 流自带 `usageMetadata`。

#### 3.8 thought-signature 载体（design D13）

**依据**（research Q2.2 / Q2.3 / Q2.5 逐字引文）：Gemini 4 / 3 对带 function call 的响应**总会**在该 step 的**首个** `functionCall` part 上返回 `thoughtSignature`（并行调用也只在第一个）；无 function call 时签名在响应最后一个 part。API 无状态，签名必须**原 part 原位原样**回传；**强制校验只覆盖当前 turn**（最近一条含普通内容的 user 消息之后，`functionResponse` 不开新 turn）——当前 turn 内任一 step 的首个 functionCall part 缺签名 → **上游 400**。非 functionCall part 上的签名建议回传、不校验。

**为什么需要载体**：chat 枢纽里签名两个方向都是断的——`anthropicToOpenaiRequest` 整块跳过 assistant 的 `thinking` 块，`openaiToAnthropicResponse` 不产 thinking 块；而 anthropic `thinking` 块的 `signature` 字段是唯一会被客户端原样回传的字段。真实签名透传因此**仅 anthropic 入站**；chat / responses 入站靠占位兜底。

**载体文法**（codec）：`zgs1.<slot>.<base64url(key)>.<base64url(value)>`，多 token 以 `;` 连接；base64url 无 padding、对 UTF-8 字节编码。`fc` 的 key = 该 functionCall 进 chat `tool_calls` 的 id；`fin` 的 key 为空。

**响应侧采集**（`collectGeminiThoughtSignatures`，非流；流式为 opt-in 的 chunk 顶层 `thought_signature` 字段）：

- part 带签名且含 `functionCall` → `{ slot: "fc", id, value }`，`id` 按 `geminiToolCallId` 规则派生。被响应转换器丢弃的调用（缺 name / 畸形）没有可对齐的 chat 工具调用，其签名一并丢弃。
- 其余带签名的 part（thought part、text part、流式用于承载签名的空 text part）→ `{ slot: "fin", value }`，**最后一个赢**。
- 输出顺序：`fc` 按 part 顺序在前，单个 `fin` 在后。
- 流式：`createGeminiToOpenaiStreamTransform({ emitThoughtSignatures: true })` 把 `thought_signature: { slot: "fc", id, value }` 或 `{ slot: "fin", value }` 挂在该 part **自己的 chunk 顶层**；本不发 chunk 的带签名空 text part 单发一条仅载该字段的 chunk（`delta: {}`）。选项缺省 / false → 任何 chunk 无该键。整条流的字段重组后等于同一响应非流采集的结果。

**载体回传**（gemini → anthropic 客户端）：

- 非流 `geminiToAnthropicResponse(g)`：`openaiToAnthropicResponse(geminiToOpenaiResponse(g))` 之后，有 token → `content.unshift({ type: "thinking", thinking: <reasoning_content 或 "">, signature: <载体> })`——恰一个块、content **首块**。
- 流式：`createOpenaiToAnthropicStreamTransform` 读到合法 `thought_signature` → 收集（`fc` 按到达序、最后一个 `fin` 赢）；有待发 token 且已发 `message_start` → 发**恰一个** thinking 块（`content_block_start`（`thinking: ""`）→ 单条 `signature_delta`（载体）→ `content_block_stop`），取递增的下一个 content block index，即**最后一个** content block。发出点两处：finishReason chunk 的 `message_delta` 之前；无 finishReason 的流则在 `message_stop` 之前（`[DONE]` 与 `flush()` 共用的 `emitMessageStop` 先发载体块）——`message_stop` 恒不越过它。
- 回放侧扫描 assistant content **任意位置**的 thinking 块，不依赖首 / 末。

**载体还原**（anthropic 客户端 → gemini）：

- `anthropicToGeminiRequest(body)`：`chat = anthropicToOpenaiRequest(body)`；枢纽对每条 anthropic assistant 消息恒产出恰一条 chat assistant 消息（无合并无丢弃），两者按位 1:1 对齐；把该消息**所有** `thinking` 块的字符串 `signature` 以 `;` 拼接挂到对应 chat assistant 消息的 `thought_signature`。assistant 条数不等 → 一个都不挂（猜的对齐可能把签名放错 part）+ 单条 warn `assistant_message_count_mismatch`。
- `openaiToGeminiRequest`：`decodeThoughtSignatureCarrier(msg.thought_signature)` → `applyThoughtSignatures`：`fc` 落在 tool_call id **相同**的 functionCall part（无匹配或该 part 已有签名 → 丢弃）；`fin` 落在该 model content **最后一个尚无签名**的 part（全部已有 → 丢弃）。**真实签名永不被覆盖。**

**id 回放**（`fc` 签名按 tool-call id 对应而非按序号——客户端重排 `tool_use` 块、上游缺 name 的调用被丢弃都不影响落点；id 本身的回写以下式为前提）：

```ts
const signatures = decodeThoughtSignatureCarrier(msg.thought_signature);
const writeId = id !== "" && !GEMINI_GATEWAY_TOOL_CALL_ID.test(id) && signatures.length > 0;
// writeId → functionCall.id 与对应的 functionResponse.id 同写；否则两处都不写，靠 name + 顺序对应
```

- 解码出 ≥1 个合法 token（含 fin-only）即视为「带真实签名载体」。无载体时网关无从区分 Gemini 自家 id 与换渠道前别家上游的 id（`call_9KvJ…` / `toolu_…`），Gemini 是否接受外来 id 无文档陈述——未核验不外发；无 id 形态有效（官方并行调用示例本身不带 id）。

**占位兜底**（全入站协议）：`contents` 构建完成后 `injectDummyThoughtSignatures(contents)`——

- 当前 turn = 最后一条含**非 `functionResponse` part** 的 user content 之后；历史里没有这样的 user content → 全部 model content 属当前 turn（fail-safe）。
- 当前 turn 内每个 model content 的**首个** functionCall part 在应用真实签名后仍无签名 → `thoughtSignature = GEMINI_DUMMY_THOUGHT_SIGNATURE`（官方逃生口 `skip_thought_signature_validator`）。并行对的第二个调用不注入；历史回合不注入（上游不校验）；已有签名不覆盖。

**载体来源**：只有 anthropic 入站能提供真实签名——`thought_signature` 只由 `anthropicToGeminiRequest` 挂上。但 chat 客户端可以把同名键塞进自己的 `messages[]`：只要载体格式合法、且按它回传的 `tool_call` id 键控，就能让网关把伪造的「真实签名」回放给上游、并回写外来 `functionCall.id` / `functionResponse.id`。所以 `proxy.ts` 的 gemini 分支在转换前先过 `stripClientThoughtSignatures(parsedBody)`（`openaiToGeminiRequest` / `responsesToGeminiRequest` 两条路径都过）：`messages` 非数组或没有任何消息带该键 → 原引用直通（零分配）；否则返回浅拷贝，仅带键的消息被逐条浅拷贝并删键——**共享的 `parsedBody` 及其 `messages` 数组永不被改**（跨重试轮 / 跨渠道共享）。responses 入站本就结构免疫：`convertResponsesInputItem` 逐字段构造 chat 消息，input item 上的多余字段到不了 chat `messages`，同一剥离点顺带覆盖。被剥离的请求等同无载体：当前 turn 首个 functionCall part 落占位签名、两处都不写 id。

#### 3.9 usage 映射与计费接缝

`geminiUsageToChat`——非流响应与流式两个终止 chunk 共用的唯一映射：

| `usageMetadata` 计数器 | chat usage 字段 | 备注 |
|---|---|---|
| `promptTokenCount` + `toolUsePromptTokenCount` | `prompt_tokens` | `promptTokenCount` 已含缓存读（cached ⊆ prompt 仓库口径） |
| `candidatesTokenCount` + `thoughtsTokenCount` | `completion_tokens` | `candidatesTokenCount` 不含 thought |
| `totalTokenCount` | `total_tokens` | **上游原值不重算**——它含 toolUse 项，≠ prompt + completion；缺失才回退 prompt + completion。**anthropic 入站路由例外**：Anthropic usage 形状没有 total 计数器，该路由落库的 `total_tokens` 由 `normalizeUsage` 以 prompt + completion 推得（路由既有行为，非本任务引入；chat / responses 入站路由仍取上游原值） |
| `cachedContentTokenCount` | `prompt_tokens_details.cached_tokens` | 纯缓存读 → 落库 `cached_input_tokens`，命中缓存提取链首级 |
| `thoughtsTokenCount` | `completion_tokens_details.reasoning_tokens` | 同 anthropic 腿 thinking→reasoning_tokens 惯例 |
| （无对应字段） | `cache_creation_tokens` | **恒 NULL**——Gemini 只有缓存读，无缓存写计数器 |

- 明细对象只在上游报告了该计数器时发出：缺席保持缺席（下游 NULL），报告 0 是数据。六个计数器全缺 → 不产 `usage`（不虚构零值）。
- 落库 / 计费零改动：`normalizeUsage` 读 OpenAI 形状，`calculateCost(price, prompt, completion, total, cachedInput)` 第 6 参缺省——`cachedInput > 0` 时缓存折价（全局 `cache_read_ratio` / 每模型 `cache_read_price`）照常生效，[usage-accounting.md](./usage-accounting.md) §3 / §11。
- **流式 usage 挂两处**（finish chunk + 尾帧）：`createOpenaiToAnthropicStreamTransform` 只在带 `finish_reason` 的 chunk 上读 usage，只放尾帧会让 anthropic 入站斜边的流式请求**计费记零**；尾帧照发是保 OpenAI `include_usage` 形状，两处是同一份对象，`parseUsageFromSse` 逐字段合并（覆盖非累加）不会重复计。
- **anthropic 斜边的缓存读拆分**（[format-conversion.md](./format-conversion.md) §3.2「反向不拆」的唯一例外）：gemini 只有缓存读、读数精确，故按 Anthropic 语义拆分——`input_tokens = prompt − cached`、`cache_read_input_tokens = cached`。非流在 `geminiToAnthropicResponse` 内重写 `usage`（`output_tokens` 不变）；流式经 `opts.carryCachedTokens`，在 `message_start` 与终止 `message_delta` 两处写 usage 的地方生效。`splitChatCachedTokens`：两个计数器均须为有限数字，`cached` 钳到 `[0, prompt_tokens]`，报告 0 写 0；无可拆对象 → 与未开选项时逐字节一致。落库时 `normalizeUsage` 把 `input + cache_read` 折回总量 prompt 并取到缓存读。**枢纽方向不动**（改它会变 anthropic 客户端 × openai 目标的既有计费，属产品决策）。

#### 3.10 count_tokens 与探测

- **count_tokens**（`POST /anthropic/v1/messages/count_tokens`，仅当 anthropic 目标池为空、gemini 目标池非空）：池 = routed → gemini 目标 → 冷却过滤（全冷却 fail-open 照发）→ 单次加权挑选；不重试、不换渠道。请求 `POST {base}/models/{encodeURIComponent(upstreamModel)}:countTokens` + `x-goog-api-key`（再走 `applyHeaderPolicy`），body 为 **`generateContentRequest` 形态** `{ generateContentRequest: { model: "models/{upstreamModel}", contents, systemInstruction?, tools? } }`——取 `anthropicToGeminiRequest` 产物，不含 `generationConfig` / `toolConfig`（不改变计数）。`{base}` 与 §3.1 同义（已含版本路径）。上游模型名走 `/messages` 同一条改写链（`channel/model` 路由语法优先，其次所选渠道的 per-channel 别名），同时用于 URL 路径段与 `generateContentRequest.model`。2xx 且 `totalTokens` 为有限数字 → 200 `{ input_tokens: totalTokens }`；其余一律回退本地粗估、恒 200。零计费、零冷却。
- **探测 / 模型拉取**（`probeChannelFormat`）：`GET {resolveEndpointBaseUrl(row, "gemini")}/models`，鉴权头**只发 `x-goog-api-key`**（不双发 Bearer，也不用 `?key=`——避免 key 进 URL 日志）；「有响应即可达」语义不变（任意 HTTP 状态码即 `ok: true`，模型列表可空）。2xx 响应识别 `{ models: [{ name: "models/<id>" }] }`，`name` 剥 `models/` 前缀后归一为 `payload: { data: [{ id }] }`——下游落 `models_json` 读的是 `payload.data`，原样透传 Gemini 形态会把列表写成空数组。**不按 `supportedGenerationMethods` 过滤**（与 openai 格式忠实列出上游全部模型一致，由管理员挑选）。

### 4. Validation & Error Matrix

请求侧（`openaiToGeminiRequest`）：

| 条件 | 行为 |
|---|---|
| 无 `reasoning_effort` / `none` / 数值 / 未知字符串 / 仅 `thinking` 对象 | 不发 `thinkingConfig`（上游动态思考），不 warn |
| `reasoning_effort` ∈ {`minimal`,`low`,`medium`,`high`,`xhigh`,`max`} | `thinkingConfig: { thinkingLevel: <大写枚举>, includeThoughts: true }`，不钳制、不查模型能力表 |
| 档位该模型不支持：`minimal` × Gemini 4 全系 / 3.8-flash / 3.1-pro；`xhigh` × 非 4-neon / hydrogen；`medium` × 旧款 3-pro-preview；**任意档位 × Gemini 2.5 及更早**（只认 `thinkingBudget`）。模型档位表为 2026-11-25 快照，以 research Q1.2 为准 | 上游 400 **原样透出**——请求级错误：不重试、不换渠道、不换 Key、不进任何冷却（网关不拦不兜） |
| `thinkingConfig` 发到不支持思考的模型 | 上游 400（API 参考：「An error will be returned if this field is set for models that don't support thinking」），透出同上 |
| `temperature` / `topP` 照发 | Gemini 4 / 3.6+ 目前静默忽略；官方称未来版本返回 400 |
| 未知部件 `type`；`image_url` 缺 url / 非 http(s) 且非图片 data URL；`input_audio` 缺 data 或拼不出 `audio/*`；`file` 非 base64 PDF | 该部件丢弃 + `[format-converter]` warn，请求继续 |
| user content 部件全部丢弃或为空 | 回退单个空 text part |
| `tool` 消息的 `tool_call_id` 在最近一条 assistant `tool_calls` 中无匹配（含其前没有任何工具调用轮） | 丢弃 + warn `dropped unmatched tool message` |
| 同一 `tool_call_id` 的 tool 消息重复出现 | 只留首条，其余丢弃 + warn |
| `tool_call` 缺 `function.name` | 丢弃该调用 + warn；其 `fc` 签名一并丢弃（无 chat 工具调用可对齐） |
| `tools` 含非 function 工具 / 缺 name 的声明 | 丢弃 + warn；全部不可用 → 不发 `tools` 与 `toolConfig` |
| `tool_choice` 未知模式 / 指名函数缺 name | 不发 `toolConfig` + warn |
| Schema `type` 为数组 / `nullable: true` | 改写 `anyOf`，`nullable` 键不外发 |
| Schema 嵌套深度 ≥ 64 | 该子 schema 原样透传（`type` 大小写不动）+ warn，**不抛** |
| `messages` 缺失 / 非数组 / 元素非对象 | 跳过；`contents: []` |
| body 自带 gemini 形状字段（`contents` / `systemInstruction` / `generationConfig` / `safetySettings` / `toolConfig` / `cachedContent`） | 不合并不透传，单条汇总 warn |

响应侧与流：

| 条件 | 行为 |
|---|---|
| 上游非 2xx | `convertResponse` 不转换，状态码与体**原样透出**；5xx / 429 / 网络错走既有重试与冷却，401 / 403 走 key 级规则（格式无关） |
| `finishReason` = `STOP` 且产出过 tool_call | `finish_reason: "tool_calls"` → anthropic 腿 `tool_use` |
| 无输出 + `promptFeedback.blockReason` | `finish_reason: "content_filter"` + `finish_message` → anthropic 腿 `refusal` |
| `candidates[0].content.parts` 非数组 / part 非对象 | warn + 跳过，不抛 |
| 流内 `error` 载荷 | 终止 chunk（`finish_reason: "stop"`）+ `[DONE]` + warn，**无 usage**；其后帧忽略 |
| 流在 `finishReason` 帧之前结束（截断） | 保持未终止：不补 finish chunk、不补 `[DONE]` |
| 脏帧（非法 JSON / 非对象 / 四个识别键全无 / `candidates` 非数组） | 跳过 + warn，流继续 |
| `usageMetadata` 非对象 | warn，不替换上一次的有效值；全缺 → 不产 usage |

载体侧：

| 条件 | 行为 |
|---|---|
| `signature` 非字符串 / 空 | `[]` |
| 载体段无 `zgs1.` 前缀（如真 Anthropic 签名） | **静默**忽略——零 token、零 warn，等同无签名 |
| `zgs1.` 段畸形 / 编码长度 > 65536 / 第 64 个之后 | 丢弃 + 每次调用一条汇总 warn；不抛 |
| `fc` 的 id 无匹配 functionCall part / 目标 part 已有签名 | 丢弃 |
| `fin` 而该 content 全部 part 已有签名 | 丢弃 |
| 当前 turn 内 model content 的首个 functionCall part 仍无签名 | 注入 `skip_thought_signature_validator` |
| `anthropicToGeminiRequest`：anthropic 与 chat 的 assistant 条数不等 | 一个载体都不挂 + 单条 warn |
| 流式 chunk 的 `thought_signature` 形状非法 | 忽略；输出与无该字段时一致 |
| chat / responses 入站消息自带 `thought_signature`（伪造载体） | `stripClientThoughtSignatures` 转换前剥离：至少一条消息带键才做浅拷贝，共享 `parsedBody` 不动；无键请求原引用直通、产物字节不变。剥离后等同无载体——占位兜底生效，不回放伪造签名、不回写外来 id |

count_tokens / 探测：

| 条件 | 行为 |
|---|---|
| count_tokens：anthropic 目标池非空 | 走既有 anthropic 透传，gemini 池不碰 |
| anthropic 池空 + gemini 池空 | 本地粗估 |
| gemini 透传：入站体结构畸形致转换抛错 / 网络错 / 非 2xx（含 401 / 403）/ 2xx 但 `totalTokens` 缺失或非有限数字 | 回退本地粗估，恒 200；不重试、不换渠道、零计费零冷却 |
| 探测：任意 HTTP 响应（401 / 403 含） | 该格式可达：`ok: true`，模型列表可空 |
| 探测：2xx 体不是 `{ models: [...] }` 形状 | 可达、零模型 |

### 5. Good/Base/Bad Cases

- **Good**：chat 入站 `reasoning_effort: "high"` + 带可空参数（`type: ["string","null"]`）的工具 → 上游体 `generationConfig.thinkingConfig.thinkingLevel === "HIGH"`、`functionDeclarations[].parameters` 的 `type` 全大写、可空参数成 `anyOf`；工具回灌时并行结果归并进一个 `role:"user"` content，当前 turn 首个 functionCall part 带占位签名。
- **Good**：anthropic 入站工具回环——上游首个 `functionCall` part 带 `thoughtSignature` → 客户端拿到载体 thinking 块（非流首块 / 流式末块）与 `stop_reason: "tool_use"`；下一轮回灌后发往上游的 `functionCall.thoughtSignature` 与上游原值**逐字节相同**，`functionCall.id` / `functionResponse.id` 同写上游 id。
- **Good**：`usageMetadata { promptTokenCount: 106, cachedContentTokenCount: 40, … }` 经 anthropic 斜边 → 客户端 `usage { input_tokens: 66, cache_read_input_tokens: 40 }`，usage 行 prompt 106 / cached 40 / cache_creation NULL，按 `cache_read_ratio` 折价。
- **Base**：无 effort、无多模态、无工具的 chat 请求 → 上游体恰 `{ contents }`；响应除 id / object 包装外语义不变；无签名的响应经斜边产物与无 D13 时**逐字节一致**；chat / responses 入站的流 chunk 不带 `thought_signature` 键；不带 `thought_signature` 的请求经剥离点原引用直通（零分配、产物字节不变）；未声明 gemini 的渠道、未配预设的渠道零变化。
- **Bad**：无条件下发 `thinkingConfig`（非思考模型全量 400）；按模型能力表钳制档位（被否决的产品决策）；`thinkingBudget` 与 `thinkingLevel` 同发（400）；usage 只放尾帧（anthropic 流式腿计费记零）；工具调用响应给 `finish_reason: "stop"`（anthropic 客户端拿到 `end_turn`、不执行工具）；无载体就回写 id（外发外来 id）；给 gemini `{base}` 再拼一层 `/v1beta`；原地 mutate `parsedBody.messages`（污染跨重试轮共享体）。

### 6. Tests Required

断言点 → 真实锚点（文件 › `describe` › `it`；名称为 greppable 前缀）。改哪条契约，对应锚点必须同步。

**请求侧纯函数** — `tests/format-converter-gemini.test.ts`

- Schema 归一 › `normalizeGeminiSchema`：「upper-cases every schema type over a nested tree」「never touches data that merely contains a `type` key (required / enum / const / default / examples)」「rewrites ["string","null"] into anyOf」「never emits a `nullable` key anywhere in the tree」「does not recurse past a bounded depth: a pathologically nested schema never throws」「converts a request carrying a pathologically nested schema without throwing (tools and response_format)」
- 产物形状 › `openaiToGeminiRequest — request shape and roles`：「emits only the whitelisted top-level keys; model and stream are not part of the body」「never emits a role other than user / model」「a fully dropped or empty user content falls back to one empty text part」
- › `openaiToGeminiRequest — systemInstruction`：「hoists system and developer messages into one text part, joined with blank lines」
- 多模态 › `openaiToGeminiRequest — multimodal parts`：「http(s) image_url → fileData.fileUri」「data URL image → inlineData」「drops a non-image data URL and unusable image_url parts with a warn」「input_audio → inlineData」「file → inlineData base64 PDF」「drops any other file」「drops unknown part types with a warn」
- 工具 › `openaiToGeminiRequest — tools and toolConfig`：「maps function tools into one functionDeclarations list with a normalised schema」「maps tool_choice: auto → AUTO, required → ANY, none → NONE (tools are still sent)」「maps a named function tool_choice to ANY + allowedFunctionNames」
- thinking › `openaiToGeminiRequest — reasoning_effort → thinkingLevel`：「maps every level verbatim onto the API-reference UPPER-CASE enum (whole table, no clamping)」「emits exactly { thinkingLevel, includeThoughts: true } per level and never a thinkingBudget」「snapshots the emitted enum set to the API reference (UPPER-CASE form)」「sends no thinkingConfig at all when effort is absent, 'none', numeric or unknown」「still maps effort when max_tokens is absent and never defaults maxOutputTokens」
- 采样 › `openaiToGeminiRequest — generationConfig`：「max_completion_tokens wins over max_tokens; absent → no maxOutputTokens at all (no default)」「response_format json_schema → responseMimeType + normalised responseJsonSchema」
- 工具回灌 › `openaiToGeminiRequest — tool call round-trip`：「parallel tool calls → ONE user content with an equal number of functionResponse parts right after the model content, in tool_calls order」「holds a user message that sits between the calls and their results, so the pair is never split」「drops an unmatched tool_call_id with a warn」「keeps only the first result for a repeated tool_call_id」「writes an upstream id to both functionCall.id and functionResponse.id — only when the message carries a signature carrier」「writes a gateway-generated `call_<n>` id to neither side」「does not mutate the input body」
- › `openaiToGeminiRequest — unknown and gemini-shaped fields`：「drops unknown chat fields silently and warns once for client-supplied gemini-shaped fields」

**响应 / 流 / 斜边** — `tests/format-converter-gemini-response.test.ts`

- › `geminiToOpenaiResponse — full shape`：「maps every field: text / thought parts, finishReason, usageMetadata six counters, modelVersion」「takes total_tokens from totalTokenCount verbatim, even when it differs from prompt + completion」「emits a detail object only for a counter the upstream reported; a reported 0 is data」「omits usage entirely when usageMetadata is absent or reports nothing (no zero usage made up)」
- › `geminiToOpenaiResponse — finish reasons (D6)`：「tool-call upgrade: STOP + at least one tool_call → tool_calls, no finish_message」「tool-call upgrade: only STOP is upgraded — MAX_TOKENS stays length, other reasons keep stop + finish_message」「any other reason → stop + finish_message with the raw reason, and never a note in message.content」
- › `geminiToOpenaiResponse — blocked prompt (promptFeedback.blockReason)`：「no candidates + blockReason → content_filter, finish_message = raw blockReason, empty content」
- › `geminiToOpenaiResponse — tool calls`：「without an upstream id the deterministic call_<n> is generated, n = index among the functionCall parts」；› `geminiToOpenaiResponse — hygiene`：「thoughtSignature never reaches the output, wherever it sat on the input」
- 流 › `createGeminiToOpenaiStreamTransform — frame sequence`：「role chunk → one chunk per part → finish chunk → ONE usage tail chunk → [DONE] exactly once」「usage is the LAST frame's usageMetadata — never summed across frames」「parseUsageFromSse over the chat stream normalizes to the last frame (billing seam)」
- › `createGeminiToOpenaiStreamTransform — in-stream error and truncation`：「an error payload → one terminal chunk (finish_reason stop) + [DONE] + warn」「a truncated stream (no finishReason frame) emits no [DONE] and no finish chunk; flush adds nothing」；› `createGeminiToOpenaiStreamTransform — dirty frames and framing`：「a dirty frame is skipped with a warn and the stream goes on」
- › `createGeminiToOpenaiStreamTransform — downstream seam (chat hub contract)`：「feeds the chat→anthropic stream leg with the cached-read split (`carryCachedTokens`, design D11) — usage rides the finish chunk」「the same leg WITHOUT the option keeps the hub's total-only usage」「feeds the chat→anthropic stream leg: a tool-call step ends with stop_reason tool_use」「feeds the chat→responses stream leg with usage intact (cached and reasoning details survive)」
- 缓存读拆分 › `gemini → anthropic diagonal — cached-read split (design D11)`：「non-stream geminiToAnthropicResponse: usage is split Anthropic-style」「non-stream: a reported 0 is emitted as 0; no cached counter → the hub's usage, untouched」「non-stream: an out-of-range cached count is clamped into [0, prompt_tokens]」「stream: message_start and the terminal message_delta BOTH carry the split」「stream: a reported 0 is emitted as 0 on both usage sites」「stream: an out-of-range cached count is clamped on both usage sites」「stream: option on but nothing to split (absent / non-numeric cached count) → no cache field, the same bytes as with the option off」「stream: the option is opt-in — undefined / {} / false all emit the hub's bytes」
- 斜边 › `responsesToGeminiRequest — two-hop responses → chat → gemini` / `geminiToResponsesResponse — two-hop gemini → chat → responses`：「is exactly the composition of the two single hops」「carries neither the thought text nor any thoughtSignature (chat hub losses, declared)」

**签名载体** — `tests/gemini-thought-signature.test.ts`

- › `carrier codec`：「round-trips fc with an id, fin, and several tokens — non-ASCII included」「drops malformed zgs1. tokens without throwing, with ONE aggregate warn per call」「ignores a genuine (non-prefixed) signature silently — no tokens, no warn」「ignores a token whose encoded length exceeds 65536」「ignores tokens beyond the 64th」「bounds the scanned carrier」
- › `collectGeminiThoughtSignatures`：「parallel calls with the signature only on the first part → exactly one fc token with the right id」「several signed parts without a call → the last one wins」「no candidates / a malformed body → [] without throwing」
- › `applyThoughtSignatures`：「lands fc on the functionCall part with the same tool call id; an unknown id is dropped」「lands fin on the LAST unsigned part, whatever its kind; all signed → dropped」「never overwrites」
- › `injectDummyThoughtSignatures` / `openaiToGeminiRequest — dummy fallback (chat inbound, design D13)`（两处各有同名断言）：「no plain user content at all → every model content is the current turn」「a user content holding only functionResponse parts does not start a new turn」「a model content before the last plain user content (a historical turn) is never touched」「only the first functionCall part of each current-turn model content gets it」「a real signature is never overwritten」
- › `openaiToGeminiRequest — id replay needs a signature carrier (design D5, tightened)`：「a carrier + a non-gateway id → functionCall.id and functionResponse.id are both written」「no carrier → neither side gets an id, not even for toolu_… or OpenAI-style ids」「a garbage or genuine signature unlocks nothing: no signatures, no ids」
- › `geminiToAnthropicResponse — the carrier thinking block (non-stream)`：「a functionCall signature → ONE leading thinking block carrying the fc token」「no signature anywhere → the hub's output untouched: no thinking block at all」「no cached read reported → usage is the hub's too, byte for byte」
- › `anthropicToGeminiRequest — carriers through the two hops`：「non-stream round trip: the replayed functionCall part's thoughtSignature equals the upstream raw value」「the client reorders the tool_use blocks → the signature still lands on the call with the same id」「the carrier exists between the hops only and the request is never mutated」；› `anthropicToGeminiRequest — the alignment guard`：「assistant counts that do not match → no carrier attached, ONE warn」
- › `createOpenaiToAnthropicStreamTransform — byte identity without the thought_signature field`：「(1) text + two tool_calls + finish chunk with usage」「(2) truncated after the tool calls — no finish_reason, no [DONE] (flush path)」；› `createOpenaiToAnthropicStreamTransform — the thought_signature field`：「ONE thinking block as the LAST content block, right before message_delta; its signature decodes to the tokens」「a malformed thought_signature value is ignored — the output stays byte-identical to the baseline」「a token that arrives after the finish chunk is still emitted before message_stop」
- › `createGeminiToOpenaiStreamTransform — emitThoughtSignatures`：「with the option absent, {} or false → no thought_signature key anywhere」「stream and non-stream agree: the fields reassembled over a stream equal collectGeminiThoughtSignatures of the same parts」；› `two-hop stream: gemini → chat (emitThoughtSignatures) → anthropic`：「stream closure: the reassembled assistant message replays to the upstream raw signature」「no signature anywhere → no thinking block, and the output equals the two-hop without the option byte for byte」

**路由级（真实 proxy / anthropic-proxy）** — `tests/proxy-gemini.test.ts`

- › `proxy route: chat inbound → gemini target — usage and billing seam`：「non-stream: prompt = promptTokenCount + toolUsePromptTokenCount, completion = candidatesTokenCount + thoughtsTokenCount」「stream: the usage row carries the same seam off the converted chat SSE (usage on the finish chunk)」
- › `anthropic-proxy route: anthropic inbound → gemini target — usage and billing seam (design D11)`：「non-stream: the client sees Anthropic semantics (input_tokens 66 + cache_read_input_tokens 40)」「stream: the split rides the terminal message_delta」
- › `preference order through the route: single-hop targets win over gemini`：「chat inbound + [openai, gemini] channel: the openai endpoint is called, never gemini」
- › `proxy route: forcing preset × gemini target (design D10)`：「non-stream chat client + opencode_zen_v1 preset: non-stream :generateContent URL, body without stream / injected tools, plain JSON to the client, preset headers upstream」；› `proxy route: gemini upstream failures`：「a gemini channel answering 500 is retried on the next channel」「a non-2xx from the last attempt reaches the client untouched」
- › `proxy route: chat inbound tool loop without a carrier — dummy fallback (design D13)`：「the dummy lands on the FIRST functionCall part of the current-turn model content only」；› `anthropic-proxy route: thought-signature loop end to end (design D13)`：「stream: the signature_delta carrier of request 1 (the LAST content block) carries the upstream signature into request 2」
- › `proxy route: chat inbound with a client-forged carrier — stripped before the gemini conversion (design D13 carrier source)`：「a well-formed carrier keyed to the echoed tool_call id never reaches the upstream body: dummy fallback as if there were none, no forged signature, no foreign ids」

**接线** — `tests/proxy-gemini-wiring.test.ts`

- › `buildChannelRequest — gemini target (design D3)`：「non-stream: POST {base}/models/{model}:generateContent — no alt=sse, version path kept」「stream: the SAME URL with :streamGenerateContent?alt=sse」「the model path segment is percent-encoded」「a client-supplied x-api-key is dropped (the credential is x-goog-api-key only)」「the caller's parsedBody is never mutated (no leak across retry rounds)」
- › `buildChannelRequest × preset on a gemini target (design D10)`：「a forcing preset never transforms the body: non-stream stays non-stream, no injected tools」；› `convertResponse — gemini target`：「a non-ok upstream response passes through untouched」
- › `anthropic-proxy route: anthropic inbound → gemini-only channel`：「non-stream: POST {base}/models/{model}:generateContent with x-goog-api-key and the body built from the RAW anthropic body」「a thinking carrier in the inbound assistant message is replayed onto the functionCall part (the raw body is used, never the chat hub body)」
- 载体来源 › `buildChannelRequest — gemini target (design D3)`：「carrier source hygiene: a client-supplied thought_signature is stripped before the conversion」「carrier source hygiene: the shared parsedBody keeps the client's field — the strip is a shallow copy, never an in-place delete」「carrier source hygiene: a carrier-free body is converted exactly as before」「carrier source hygiene: responses inbound cannot arm the replay either」

**周边既有套件**（格式枚举的旁证，加格式时必须一并绿）

- `tests/channel-routing.test.ts` › `selectTargetFormat — multi-format preference matrix`：「gemini sits after anthropic and before custom in the chat / responses / anthropic orders (design D4)」「single-hop targets always win over the gemini two-hop path (AC4)」
- `tests/channel-formats.test.ts` › `normalizeApiFormats` › `canonical order`：「sorts output to [openai, responses, anthropic, gemini] regardless of input order」；› `parseApiFormats` › `tier 1: api_formats JSON array`：「keeps gemini in the stored array and in the mirror fallback」
- `tests/channel-endpoints.test.ts` › `resolveEndpointBaseUrl — no-override fallback (byte-identical guard)`：「gemini: same rule as openai — version path /v1beta preserved verbatim」；› `resolveEndpointBaseUrl — override wins`：「gemini: override keeps the version path (openai trim rule)」
- `tests/channel-testing.test.ts` › `fetchChannelModels — multi-format probing`：「gemini: GET {base}/models with x-goog-api-key as the ONLY auth header; parses the models shape and strips the models/ prefix」「gemini: the payload is the { data: [{ id }] } shape the models_json consumers read」「gemini: reachability semantics unchanged」
- `tests/client-preset-headers.test.ts` › `AC4 — UA segments per target format`：「gemini target carries the chat SDK segment and is header-identical to the custom target (design D10)」
- `tests/client-preset-body.test.ts` › `applyClientPreset.transformBody — stream forcing and shape guard`：「gemini target: never forces streaming and never touches a body of any shape (design D10)」
- `tests/proxy-preset-wiring.test.ts` › `design D10 — playground / test-model: a gemini target with a forcing preset is never aggregated`：「playground: the non-stream :generateContent answer reaches the client intact」「test-model: the gemini answer is reported as the model's reply」
- `tests/anthropic-count-tokens.test.ts` › `POST /anthropic/v1/messages/count_tokens`：「gemini channel: one POST {base}/models/{model}:countTokens with x-goog-api-key; totalTokens → { input_tokens }; zero writes」「gemini channel upstream non-2xx: degrades to the local estimate, exactly one attempt, still 200」「gemini channel: a structurally malformed inbound body degrades to the local estimate」「mixed pool (anthropic + gemini): the anthropic-target channel still wins — gemini is never probed」「gemini pool is fail-open: when every gemini channel is cooling the probe still goes out」
- `tests/backup-restore.test.ts` › `POST /api/backup/import — per-channel validation`：「validateBackupChannelEntry accepts a gemini-only channel (mirror = gemini)」「imports a backup holding gemini channels instead of failing the whole import」
- `tests/client-disguise.test.ts` › `injectSystemPromptGemini (task 11-06, design §3.1 gemini branch)`

注意：`tests/` 被 biome 与 tsconfig 双重排除，测试正确性仅由 vitest 运行时保障。

### 7. Wrong vs Correct

**(a) usage 只放尾帧 → anthropic 流式腿计费记零**

```ts
// Wrong：usage 仅在 choices: [] 尾帧——createOpenaiToAnthropicStreamTransform 只认带 finish_reason 的 chunk
emit(finishChunk);                                   // 不带 usage
if (usage) emit({ ...baseChunk(), choices: [], usage });
emitDone(controller);

// Correct：终止 chunk 与尾帧各带同一份（geminiUsageToChat 只算一次）
if (usage) finishChunk.usage = usage;
emit(controller, finishChunk);
if (usage) emit(controller, { ...baseChunk(), choices: [], usage });
emitDone(controller);
```

**Why**：usage 挂终止 chunk 保 [format-conversion.md](./format-conversion.md) §3.1「终止 chunk 完整三值」不变量（两跳腿靠它读 usage）；尾帧保 OpenAI `include_usage` 形状。`parseUsageFromSse` 逐字段合并是覆盖不是累加，挂两处不重复计。

**(b) 无条件下发 `thinkingConfig` / 钳制档位**

```ts
// Wrong（伪码，示意被否决的写法）：非思考模型全量 400；钳制是被否决的产品决策
const level = clampToModelCapability(effort);           // 要维护按模型能力表
config.thinkingConfig = { thinkingLevel: level, includeThoughts: true }; // 恒发

// Correct（buildGeminiGenerationConfig）：映射出档位才发，逐字直映
const thinkingLevel = resolveGeminiThinkingLevel(extractReasoningEffort(body));
if (thinkingLevel !== null) {
	config.thinkingConfig = { thinkingLevel, includeThoughts: true };
}
```

**Why**：API 参考原文——`thinkingConfig` 对不支持思考的模型设置即报错；各模型支持档位不同，不钳制时由上游 400 如实透出（请求级错误，不触发重试 / 冷却）。

**(c) 让预设引擎对 gemini 目标走 chat 路径**

```ts
// Wrong（applyOpencodeZenV1 的 chat 路径落到 gemini 目标上）
const forceUpstreamStream = !ctx.isStream;   // 非流客户端恒真 → 上游回 gemini SSE，聚合器按 chat 解析出垃圾
// ensureToolConformance 往 gemini 形状 body 注入 chat 形状工具定义

// Correct：引擎层短路——守卫不依赖每个调用点记得排除
if (ctx.targetFormat === "custom" || ctx.targetFormat === "gemini") {
	return { headers: buildOpencodeV1Headers("custom", identity, ctx.parsedBody), forceUpstreamStream: false, transformBody: noopTransformBody };
}
```

**Why**：引擎原本只对 `custom` 短路，其余格式一律进 chat 分支；守卫放引擎层才不依赖每个调用点记得排除。调用点的四处对称排除（`proxy.ts` ×2、`playground.ts`、`channels.ts` test-model 的 `isStreamForcingPreset` 判定）是第二道防线——为的是聚合器将来加分支时不出错。

**(d) 工具调用响应给 `finish_reason: "stop"`**

```ts
// Wrong：mapFinishReason("stop") → end_turn，靠 stop_reason === "tool_use" 驱动工具循环的客户端不执行工具
case "STOP": return { finish_reason: "stop" };

// Correct（mapGeminiFinishReason）
case "STOP": return { finish_reason: hasFunctionCalls ? "tool_calls" : "stop" };
```

**Why**：Gemini 没有显式的 `tool_use` 停止原因，而 OpenAI 语义是「调用了工具即 `tool_calls`」，与 anthropic→chat 方向 `mapStopReason("tool_use") → "tool_calls"` 的既有先例对齐。只升格 `STOP`——`MAX_TOKENS` 保持 `length`（截断是更重要的事实）。

**(e) 见 id 就回放**

```ts
// Wrong：无载体时无从区分 Gemini 自家 id 与别家上游的 id
if (id !== "" && !GEMINI_GATEWAY_TOOL_CALL_ID.test(id)) functionCall.id = id;

// Correct（convertAssistantMessageToGemini）
const signatures = decodeThoughtSignatureCarrier(msg.thought_signature);
const writeId = id !== "" && !GEMINI_GATEWAY_TOOL_CALL_ID.test(id) && signatures.length > 0;
```

**Why**：Gemini 是否接受外来 id 无文档陈述（research NOT FOUND #5）；无 id 形态有效——靠 `name` + 顺序对应。

**(f) 把「拆缓存」做进枢纽本体**

```ts
// Wrong（伪码，示意被否决的写法）：所有 chat→anthropic 路径的输出字节与计费一并被改掉
function createOpenaiToAnthropicStreamTransform(model: string) {
	const deltaSplit = splitChatCachedTokens(usage); // 无条件拆
}

// Correct：opt-in、默认关——选项关或无可拆对象时走原分支，逐字节不变
export function createOpenaiToAnthropicStreamTransform(
	model: string,
	opts: { carryCachedTokens?: boolean } = {},
) {
	const deltaSplit = opts.carryCachedTokens ? splitChatCachedTokens(usage) : undefined;
}

// 唯一开启处：anthropic-proxy.ts 的 gemini 分支（非流斜边在 geminiToAnthropicResponse 内拆）
createOpenaiToAnthropicStreamTransform(effectiveModel ?? "", { carryCachedTokens: true })
```

**Why**：枢纽规则「chat→anthropic 无法精确拆分 cache」对 OpenAI 形态上游仍是事实，改枢纽会变更 anthropic 客户端 × openai / responses 目标的既有计费——属产品决策；对 Gemini 不成立（只有缓存读、读数精确），所以只给 gemini 斜边开口。锚点：「stream: the option is opt-in — undefined / {} / false all emit the hub's bytes」「the same leg WITHOUT the option keeps the hub's total-only usage」。

---

## Design Decisions

「备选」只列 design / 评估报告实际提及过的选项；细节与代码落点见各行括注的小节。

| # | Decision | Context | 备选 | Why |
|---|---|---|---|---|
| DD-1 | 只写 3 个出站原语，不写反向三件套（D1） | 评估报告按 gemini 双向列了 6 个转换原语 | 写全 6 个 | 出站场景 gemini 恒为目标格式；反向三件套（`geminiToOpenaiRequest` 等）只有 B 档入站需要，B 档挂起 |
| DD-2 | 斜边经 chat 枢纽纯组合：4 个组合函数 + 接线点双 transform 串联（D2） | responses / anthropic 入站也要能打到 gemini 上游 | 为斜边新写单跳转换器 | 沿 pivot 先例零新增单跳转换器；枢纽「终止 chunk 完整三值」是两条腿的拼接根基。代价是有损（`finish_message`、thought 文本在 responses 腿丢失），如实声明（§3.7） |
| DD-3 | `thinkingLevel` 逐字直映、不钳制；`thinkingConfig` 条件化；永不发 `thinkingBudget`（D5） | `reasoning_effort` 如何落到 Gemini 的思考控制上 | ① `thinkingBudget = 档位比值 × maxOutputTokens`（报告原案，chat→anthropic 腿同款）；② `thinkingLevel` 按模型能力表钳制 | 弃 ①：官方指南现行唯一文档化的思考旋钮是 `thinking_level`，Gemini 4 上 `thinkingBudget` 已弃用且与 `thinkingLevel` 同传即 400，原公式在 `max_tokens` 缺省时底数为 `undefined`。弃 ② 是产品拍板——不维护按模型能力表，撞上不支持档位由上游 400 如实透出。条件化：API 参考明言对不支持思考的模型设 `thinkingConfig` 即报错（§3.3、§7b） |
| DD-4 | Schema 可空类型改写 `anyOf`；递归深度上限 64（D5 增补 / S10 P0） | 工具 JSON Schema 是客户端提供的不可信输入，要变成 Gemini Schema | 数组形态 `type` 原样送出；递归遍历不设上限 | Gemini 的 `type` 是单值枚举、没有 `nullable`，原样送出必被拒；不下钻数据关键字是为了不把 `default` / `enum` 里的 `type` 误当类型标注。无上限时约 5000 层即 `RangeError`——proxy 侧冒成 500，anthropic 路由侧被当成可重试失败并给每把 key 记 60s 冷却；超限原样透传 + warn 是 fail-open 交上游裁决（§3.4） |
| DD-5 | id 回放以「可解码真实签名载体」为前提（D5，2026-11-26 收紧） | 历史里的 `tool_calls[].id` 要不要写回 `functionCall.id` / `functionResponse.id` | 非网关自生成形态的 id 一律回写（收紧前的规则） | 无载体时无法证明 id 来自 Gemini——可能是换渠道前别家上游的 `call_9KvJ…` / `toolu_…`，Gemini 是否接受外来 id 无文档陈述，未核验不外发（§3.8、§7e） |
| DD-6 | 工具调用升格 `tool_calls`（D6，2026-11-27） | Gemini 没有「模型请求调用工具」的显式停止原因 | `STOP` 恒映射 `stop`（升格前的规则） | 不升格则 chat→anthropic 腿拿到 `end_turn`，靠 `stop_reason === "tool_use"` 驱动工具循环的流式客户端（Claude Code 恒流式）不执行工具（§3.5、§7d） |
| DD-7 | 流式 usage 同时挂终止 chunk 与尾帧（D7，2026-11-26 修订） | gemini → chat 流的 usage 放哪个 chunk | 只放 `choices: []` 尾帧（OpenAI `include_usage` 标准形状，实施期首版） | `createOpenaiToAnthropicStreamTransform` 只在带 `finish_reason` 的 chunk 上读 usage，只放尾帧会让 anthropic 入站斜边的流式请求计费记零（§3.9、§7a） |
| DD-8 | 探测只发 `x-goog-api-key`；清单不按 `supportedGenerationMethods` 过滤（D8） | `GET {base}/models` 带哪些鉴权头、要不要过滤模型清单 | 双发 `Authorization: Bearer` + `x-goog-api-key`（openai 分支做法）；按 `supportedGenerationMethods` 过滤 | 两种鉴权头并存时上游的行为无文档陈述，不引入未核验行为（只认 Bearer 的中转站属非标准实现，不在兼容面）；不过滤与 openai 格式忠实列出上游全部模型的行为一致，由管理员挑选（§3.10） |
| DD-9 | countTokens 用 `generateContentRequest` 形态；`{base}` 不再拼版本段（D9） | count_tokens 透传的请求体形状与 URL | 顶层 `contents` 形态；`{base}/v1beta/models/…`（设计原文笔误） | 两种形态**互斥二选一**，顶层 `contents` 下没有 `systemInstruction` 挂载点——系统提示词与工具声明都占输入 token，漏算会系统性低估。`{base}` 已含版本路径，照字面实现必 404，再被「失败照旧粗估」静默吞掉（§3.10） |
| DD-10 | 预设：跳过 body 改写，守卫放引擎层（D10） | 渠道级预设（现仅 `opencode_zen_v1`）对非流客户端强制上游流式并注入工具，而聚合器没有 gemini 协议分支 | ① 给聚合器加 gemini 分支（≈ 0.5 人日）；② 跳过 body 改写、守卫只放调用点 | 引擎只对 `custom` 短路、其余格式一律进 chat 分支，守卫放引擎才不依赖调用点（理由与调用点的四处对称排除见 §7c）。不做 ①：它服务的是管理员可配但非预期的组合（预设场景是 openai 系上游）。工具合规注入对 gemini body 的移植留待真实需求（[client-presets.md](./client-presets.md)） |
| DD-11 | anthropic 斜边拆缓存读，`carryCachedTokens` 默认关（D11，2026-11-27 修订） | 枢纽「chat→anthropic 无法精确拆分 cache」会让这条路径丢掉缓存读、不折价，与 PRD 的 `cachedContentTokenCount → cached_input_tokens` 矛盾（此前的测试把丢失锁成了预期） | ① 改枢纽方向（对所有 chat→anthropic 拆分）；② 只拆 gemini 斜边 | 「拆分不精确」的理由对 Gemini 不成立——只有缓存读、读数精确；① 会改变 anthropic 客户端 × openai 目标的既有计费，属产品决策、不在本任务。默认关 + 单一调用方 → 既有路径字节不变（§3.9、§7f） |
| DD-12 | 签名载体按工具调用 id 键控 + 占位兜底（D13） | 当前 turn 缺签名是上游硬 400（工具循环第二步必挂），而枢纽两个方向都带不动签名 | 不透传、记为已知限制（评估报告的处置）；用 anthropic `thinking.signature` 承载并透传 | 取后者（用户拍板并入），范围仅 anthropic 入站；chat / responses 入站与任何无真实签名的历史靠占位兜底。按 id 而非序号键控：客户端重排 `tool_use` 块、缺 name 的调用被丢弃都不影响落点。载体来自客户端属不可信输入：解码全程不抛 + 长度 / 数量上限，非 anthropic 入站自带的载体字段在转换前被剥离。占位只消除硬 400，该步推理连续性降级（§3.8） |
| DD-13 | 回滚 = 纯代码 revert，零迁移零 settings（D4 / D12） | 新格式要能安全回退 | 数据库迁移 / settings 开关 | `api_formats` / `endpoint_overrides` 均为字符串 JSON 列；revert 后存量渠道残留的 `["gemini"]`（镜像列同值）经 `parseApiFormats` 白名单过滤 + 三级兜底回落 `["openai"]`，fail-open 可路由；`endpoint_overrides` 残留键被读侧白名单过滤，无害；行为回滚语义同 pivot（斜边回 503 `no_available_channels`） |

扩展性：再来一个目标格式照 DD-2 的「单跳辐条 + 组合斜边」扩展；枚举点清单见 [guides/index.md](../../guides/index.md) 的「新增渠道 api_format 时」。

---

## Known Limitations

均如实声明，非缺陷：

1. **档位不钳制的 400 面**（产品拍板）：见 §4 请求侧矩阵；`thinkingLevel` 枚举大小写的等价性无文档陈述。
2. **anthropic 入站斜边不设档位**：`anthropicToOpenaiRequest` 不读 `body.thinking`，gemini 走上游动态思考——已知缺口，本任务未扩。
3. **签名透传依赖客户端**：真实闭环仅 anthropic 入站，且依赖客户端原样回传 `thinking` 块（会剥离 thinking 的客户端退化为占位兜底）；流式载体块是**最后一个** content block（官方 Anthropic 流 thinking 恒在首位）——**均未对真实客户端验证**，上线后须用真实 Claude Code × gemini 渠道跑工具回环冒烟。thought 文本对 anthropic 客户端的可见性不对称：非流腿仅在有签名时随载体块回传（块内 `thinking` = `reasoning_content`，无签名则无块），流式腿载体块的 `thinking` 恒为 `""`（`createOpenaiToAnthropicStreamTransform` 不映射 `delta.reasoning_content`）。chat / responses 入站仅占位兜底：循环可继续、该步无推理连续性。官方对注入占位签名的定位是「无法避免时的逃生口」，对自定义 function call block 的措辞是 "strongly discouraged"。
4. **https URL → `fileData.fileUri` 兼容性**：官方文档的 fileUri 声明 gs:// 与 Files API URI，http(s) 直填是 new-api / CLIProxyAPI 参考实现口径，本仓库未独立核验；若上游拒收，该部件按不可用部件丢弃 + warn。
5. **`total_tokens` ≠ prompt + completion**（含 toolUse 项；chat / responses 入站路由）：统计对账若做加和校验会出差异。anthropic 入站路由的 total 本就由 prompt + completion 推得（§3.9），两条路由的 total 口径不同。
6. **`temperature` / `topP` 照发**：Gemini 4 / 3.6+ 目前静默忽略，官方称未来版本返回 400——届时需另立项剥离。
7. **小 `max_tokens` × 思考模型**：`maxOutputTokens` 含 thought tokens，额度可能被思考吃光导致空输出（`MAX_TOKENS`）且照常计费——忠实映射不特判。
8. **两跳有损**：`finish_message` 扩展字段、thought 文本与 `thoughtSignature` 不进 responses 腿。
9. **Schema 其余关键字**（`additionalProperties` / `$ref` 等）原样透传，上游是否接受未核验。
10. **探测清单不过滤**；只认 `Authorization: Bearer` 的中转站不在兼容面。
11. **countTokens 形态**对中转站的兼容性未核验（失败有本地粗估兜底）。
12. **预设工具合规注入**（bash / read / edit）未移植到 gemini 形状 body。
13. **官方文档自身的未决项**（research NOT FOUND，影响面见任务 design §5）：`thinkingLevel` 大小写、Gemini 3 传 `thinkingBudget` 的后果、`MISSING_THOUGHT_SIGNATURE` finishReason 与 400 校验错误的关系、camelCase / snake_case 字段名是否都接受。

---

## Gotchas（踩过的坑）

> **Warning：`{base}` 已含版本路径（如 `/v1beta`）——不要再拼一层。**
> generateContent / streamGenerateContent / countTokens / models 四个端点全部 `resolveEndpointBaseUrl(channel, "gemini")` 直出；原设计的 `{base}/v1beta/models/…` 是笔误，照字面实现必 404，再被「失败照旧粗估」静默吞掉。

> **Warning：anthropic-proxy 的 gemini 分支，请求体必须用原始 anthropic 体。**
> `anthropicToGeminiRequest(parsedBody)`，不能用 `channelOpenaiBody`——载体只存在于原始 `thinking` 块的 `signature` 里，经枢纽摊平后就没了。

> **Warning：`carryCachedTokens` 与 `emitThoughtSignatures` 各只有一个调用方开启。**
> 两项都以「默认关 / 字段缺席 → 字节一致」为界。给别的路径开启前先想清楚会不会改既有字节；`createOpenaiToAnthropicStreamTransform` 被所有 chat→anthropic 流式路径共用。

> **Warning：转换器抛出的任何异常都没有人接。**
> `buildChannelRequest`（proxy.ts）在路由的 try 之外——转换器抛错直接冒成 HTTP 500；anthropic-proxy 的 gemini 分支转换在重试循环内——抛错被当成可重试失败，给每把 key 记 60s 冷却（循环前的 `anthropicToOpenaiRequest` 同样在 try 之外）。Schema 深度上限与两个模块「任何输入不抛」的约定都由此而来。
