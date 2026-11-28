# Research: Gemini generateContent REST API — 官方文档四项事实核验

- Query: 对照当前官方文档，核验 generateContent REST API 的四项事实：(Q1) thinking level 的 JSON 路径与枚举、`thinkingBudget` 现状、`includeThoughts`；(Q2) thought signature 的挂载位置、回传规则、缺失时的行为；(Q3) `functionResponse` 的摆放规则、`name`/`id` 字段、并行函数调用；(Q4) `countTokens` 请求体与响应体
- Scope: external（纯官方文档 + 少量明确标注的社区 issue 佐证；未读取仓库代码与内部 spec）
- Date: 2026-11-25

---

## 0. 取证方法与页面定位（先读）

### 0.1 站点现状（来自 https://aistudio.google.com/llms.txt）

> **Markdown Pages:** Every documentation page is available as clean markdown by appending `.md` to the URL.
>
> **Page Versions:** Pages labeled `(generateContent)` cover the legacy `generateContent` API, and pages labeled `(v1)` are the stable v1 API reference. Unlabeled pages cover the Interactions API and the v1beta API reference.
>
> **API Choice:** Use the Interactions API (`client.interactions`) as the default across all workflows. `generateContent` is still supported for existing integrations, but is considered a legacy API.

- **generateContent 版页面靠查询参数切换**：`https://aistudio.google.com/docs/<page>?generate-content=true`（实际抓取的是 `.md?generate-content=true` 形态）。不带参数的同名页面是 Interactions API 版——已实测 `/docs/thinking` 无参数时通篇是 `client.interactions.create` / `thinking_level` / `"generation_config": {"thinking_level": "xhigh"}`，带参数时才是 `generateContent` + `thinkingLevel`。**两者不可混用。**
- 迁移指南同样确认 generateContent 仍在服役（https://aistudio.google.com/docs/migrate-to-interactions）：

> While `generateContent` remains fully supported, we recommend the Interactions API for all new development.

### 0.2 引文约定

- 标【原文】的引文为逐字摘录；**仅做了三件不改字的事**：合并原文的硬换行、去掉文档模板标签（`{% callout %}` 等）、去掉 Markdown 强调标记（`**` 等）。字段定义里的「Optional.」等前缀保留原样。
- 标【推断】的是我的推理，不是文档陈述。
- 标【NOT FOUND】的是在本次抓取范围内官方文档没有对应陈述。
- 字段定义引文里，形如 `**name**: required string` 后另起一段的是该字段的描述。

### 0.3 实际抓取的页面（共 19 次抓取，17 次成功，2 次 404）

| URL | 结果 | 用途 |
|---|---|---|
| https://aistudio.google.com/llms.txt | OK（全文） | 页面索引、版本说明 |
| https://aistudio.google.com/docs/thinking（无参数） | OK | 证明无参数页 = Interactions 版；取其中对 generateContent 的对比说明 |
| https://aistudio.google.com/docs/thinking?generate-content=true | OK（全文） | Q1 / Q2 |
| https://aistudio.google.com/docs/thought-signatures?generate-content=true | OK（全文） | Q2 / Q3 |
| https://aistudio.google.com/docs/function-calling?generate-content=true | OK（全文） | Q2 / Q3 |
| https://aistudio.google.com/api-reference/generate-content/generate-content | OK（请求体 + 响应体 + 全部 Resource 段） | Q1 / Q2 / Q3 字段定义、FinishReason 枚举 |
| 同上 `?api-version=v1` | OK（前 30K 字符，含 ThinkingConfig） | 确认 v1 枚举写法一致 |
| https://aistudio.google.com/api-reference/tokens/count-tokens | OK（请求体 + 响应体） | Q4 |
| 同上 `?api-version=v1` | OK（前 30K 字符） | 确认 v1 文案一致 |
| https://aistudio.google.com/docs/tokens?generate-content=true | OK（全文） | Q4 |
| https://aistudio.google.com/docs/api-errors?generate-content=true | OK（全文） | Q3 错误文案检索（无命中） |
| https://aistudio.google.com/docs/troubleshooting | OK（全文） | Q3 错误文案检索（无命中） |
| https://aistudio.google.com/docs/migrate-to-interactions | OK（前 30K 字符；全文检索 `thinkingLevel` 零命中） | generateContent 支持状态 |
| https://aistudio.google.com/docs/openai?generate-content=true | OK | Q1 的 reasoning_effort ↔ thinking_level 映射 |
| https://aistudio.google.com/docs/caching?generate-content=true | OK（全文） | Q4 旁证检索（无直接陈述） |
| https://aistudio.google.com/api-reference/api-versions | OK（全文） | v1 / v1beta 差异 |
| https://aistudio.google.com/docs/deprecations | OK（全文） | 模型弃用现状（影响 Q1 的模型档位表） |
| https://aistudio.google.com/docs/whats-new-gemini-3-pro-preview（`.md?generate-content=true` 与 `.md` 各一次） | **404 ×2** | Gemini 3 迁移页，放弃；其内容由 thought-signatures 页覆盖 |

### Files Found

无（纯外部调研，未读取仓库文件）。

### Related Specs

未读取（本任务限定外部调研）。

---

## Findings

## Q1 — Thinking level 的枚举与字段形状

### Q1.1 JSON 路径与允许的枚举字符串

**API 参考（v1beta）** — https://aistudio.google.com/api-reference/generate-content/generate-content ，`thinkingConfig` 嵌在 `generationConfig` 的 details 块内：

【原文】
> **generationConfig**: `GenerationConfig`
> Optional. Configuration options for model generation and outputs.

> **thinkingConfig**: `ThinkingConfig`
> Optional. Config for thinking features. An error will be returned if this field is set for models that don't support thinking.

> **thinkingLevel**: `string enum`
> Optional. Controls the maximum depth of the model's internal reasoning process before it produces a response. The default value is model-dependent. Refer to the Thinking levels guide for more details. Recommended for Gemini 3 or later models. Use with earlier models results in an error.
>
> Possible values:
> - `THINKING_LEVEL_UNSPECIFIED`: Default value.
> - `MINIMAL`: Little to no thinking.
> - `LOW`: Low thinking level.
> - `MEDIUM`: Medium thinking level.
> - `HIGH`: High thinking level.
> - `XHIGH`: XHigh thinking level.

- `?api-version=v1` 的同一页（`POST https://generativelanguage.googleapis.com/v1/models/{model}:generateContent`）枚举列表**逐字相同**。
- 所以 REST 路径是 **`generationConfig.thinkingConfig.thinkingLevel`**，参考页列出的取值是大写下划线形式，共 6 个（含 UNSPECIFIED）。**generateContent 里存在 XHIGH 等价值：`XHIGH`。**

**指南（generateContent 版）的 REST 示例用的是小写** — https://aistudio.google.com/docs/thinking?generate-content=true

【原文】（"Thinking levels (Gemini 4 and Gemini 3)" 一节的 curl）
> ```
> curl "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent" \
>     -H "x-goog-api-key: $GEMINI_API_KEY" \
>     -H 'Content-Type: application/json' \
>     -X POST \
>     -d '{
>       "contents": [{
>         "parts": [{"text": "Audit this payment retry queue for race conditions and rewrite the lock acquisition logic."}]
>       }],
>       "generationConfig": {
>         "thinkingConfig": {
>           "thinkingLevel": "xhigh"
>         }
>       }
>     }'
> ```

同一页第二个示例（JS / REST 两个 tab）：
> ```js
> config: {
>     thinkingConfig: {
>         thinkingLevel: ThinkingLevel.LOW,
>     },
> },
> ```
> ```json
> "generationConfig": {
>   "thinkingConfig": {
>     "thinkingLevel": "low"
>   }
> }
> ```
（Python tab 用 `thinking_level="xhigh"` / `"low"`，Go tab 用 `genai.ThinkingLevelLow`，Java tab 用 `ThinkingLevel.Known.LOW`。）

**结论（Q1.1）**：官方文档自己就同时出现两种写法——API 参考列 `LOW` / `HIGH` / `XHIGH`，指南 REST 示例写 `"low"` / `"xhigh"`。**解析是否大小写不敏感，文档没有陈述**（见 NOT FOUND #1）。另：指南"Understanding thinking levels"小节的正文仍在用 `thinking_level`（Interactions 命名，疑为文案残留），同页 curl 才是 `thinkingLevel`。

### Q1.2 各模型支持的档位（决定「XHIGH 能不能发」）

【原文】https://aistudio.google.com/docs/thinking?generate-content=true
> The `thinkingLevel` parameter, required for Gemini 4 and recommended for Gemini 3 models, lets you control reasoning behavior. Gemini 4 Carbon and Argon (`gemini-4-carbon` and `gemini-4-argon`) support `low`, `medium` (default), and `high`, and Gemini 4 Neon and Hydrogen (`gemini-4-neon` and `gemini-4-hydrogen`) support `low`, `medium`, `high` (default), and `xhigh`.

| Model | Default thinking | Levels supported |
|---|---|---|
| gemini-4-carbon | On (medium) | low, medium, high |
| gemini-4-argon | On (medium) | low, medium, high |
| gemini-4-neon | On (high) | low, medium, high, xhigh |
| gemini-4-hydrogen | On (high) | low, medium, high, xhigh |
| gemini-3.8-flash | On (medium) | low, medium, high |
| gemini-3.6-flash | On (medium) | minimal, low, medium, high |
| gemini-3.5-flash-lite | On (minimal) | minimal, low, medium, high |
| gemini-3.1-pro-preview | On (high) | low, medium, high |
| gemini-3.1-flash-lite | On (minimal) | minimal, low, medium, high |
| gemini-3.1-flash-lite-image | On (minimal) | minimal, high |
| gemini-3-flash-preview | On (high) | minimal, low, medium, high |
| gemini-3-pro-preview | On (high) | low, high |
| gemini-robotics-er-2-preview | On (high) | minimal, low, medium, high |

【原文】
> You cannot disable thinking for Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Neon, or Gemini 4 Hydrogen. Gemini 3 Flash and Flash-Lite also do not support full thinking-off, but the `minimal` setting means the model likely will not think (though it still potentially can). If you don't specify a thinking level, Gemini will use the model's default thinking level (e.g., `"high"` for Gemini 4 Neon and Gemini 4 Hydrogen, and `"medium"` for Gemini 4 Carbon, Gemini 4 Argon, Gemini 3.8 Flash, and Gemini 3.6 Flash).

> `minimal` — Near-off thinking, lowest latency — Matches a near-off setting for most queries on `gemini-3.6-flash`, `gemini-3.5-flash-lite` (default), `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, and `gemini-robotics-er-2-preview`. Not supported on Gemini 4 models or `gemini-3.8-flash`.

> Start with `high` for most complex tasks, and reserve `xhigh` for hard, multi-step problems where `high` falls short. Using `xhigh` increases latency and token use and can cause overthinking or exhaust `max_output_tokens` on simpler prompts such as text or JSON extraction.

**OpenAI 兼容层给出的 reasoning_effort ↔ thinking_level 官方映射** — https://aistudio.google.com/docs/openai?generate-content=true

【原文】
> | reasoning_effort (OpenAI) | thinking_level (Gemini 4) | thinking_level (Gemini 3.1 Flash-Lite) | thinking_level (Gemini 3 Flash) | thinking_budget (Gemini 2.5) |
> | :--- | :--- | :--- | :--- | :--- |
> | `minimal` | `low` | `minimal` | `minimal` | `1,024` |
> | `low` | `low` | `low` | `low` | `1,024` |
> | `medium` | `medium` | `medium` | `medium` | `8,192` |
> | `high` | `high` | `high` | `high` | `24,576` |
> | `xhigh` | `xhigh` (`gemini-4-neon` and `gemini-4-hydrogen` only) | Not supported | Not supported | Not supported |

> If no `reasoning_effort` is specified, Gemini uses the model's default level or budget.
>
> If you want to disable thinking, you can set `reasoning_effort` to `"none"` for 2.5 models. Reasoning cannot be turned off for Gemini 2.5 Pro, Gemini 3, or Gemini 4 models.
>
> Note that `reasoning_effort` and `thinking_level`/`thinking_budget` overlap functionality, so they can't be used at the same time.

（这是 Google 自家 OpenAI 兼容端点的映射，属于「官方如何把 OpenAI 档位翻译成 Gemini 档位」的陈述，不是网关必须照搬的规范。）

**注意模型本身在退场**（https://aistudio.google.com/docs/deprecations）：

【原文】
> `gemini-2.5-pro` is deprecated and is no longer available to select in Google AI Studio. Access through the API is limited to existing users who have actively used it in the past. Effective December 1, 2026, all API requests to `gemini-2.5-pro` will automatically route to `gemini-3.8-flash` and be billed at Gemini 3.8 Flash rates.

> `gemini-2.5-flash` is deprecated and is no longer available to select in Google AI Studio. Effective December 1, 2026, all API requests to `gemini-2.5-flash` will automatically route to `gemini-3.5-flash-lite` and be billed at Gemini 3.5 Flash-Lite rates.

同页表格：`gemini-3-pro-preview` 的 Shutdown date 为 `March 9, 2026`（已关闭）；`gemini-3.1-flash-lite` 为 `May 7, 2027`；`gemini-2.5-flash-lite` 为 `No shutdown date announced`，且正文写明 "`gemini-2.5-flash-lite` is not deprecated and remains available through the API until further notice."

### Q1.3 `thinkingBudget` 现状

【原文】API 参考（字段仍在，无 deprecated 标注）
> **thinkingBudget**: `integer`
> The number of thoughts tokens that the model should generate.

【原文】https://aistudio.google.com/docs/thinking?generate-content=true （warning callout）
> In Gemini 4 models (`gemini-4-carbon`, `gemini-4-argon`, `gemini-4-neon`, and `gemini-4-hydrogen`), `thinkingBudget` (`thinking_budget`) is deprecated. If passed alone, it maps to the nearest `thinkingLevel` (`thinking_level`) and returns a warning; sending `thinkingBudget` and `thinkingLevel` together returns a `400` error. For Gemini 4 and Gemini 3 models, use `thinkingLevel` instead of `thinkingBudget`.

【原文】同页
> The `thinkingBudget` parameter, introduced with the Gemini 2.5 series, guides the model on the specific number of thinking tokens to use for reasoning.

> Gemini 2.5 series models don't support `thinkingLevel`; use `thinkingBudget` instead.

> You can disable thinking by setting `thinkingBudget` to 0.

> Setting the `thinkingBudget` to -1 turns on **dynamic thinking**, meaning the model will adjust the budget based on the complexity of the request.

2.5 档位表（节选前两行，原表 7 行）：
| Model | Default setting | Range | Disable thinking | Turn on dynamic thinking |
|---|---|---|---|---|
| **2.5 Pro** | Dynamic thinking | `128` to `32768` | N/A: Cannot disable thinking | `thinkingBudget = -1` (Default) |
| **2.5 Flash** | Dynamic thinking | `0` to `24576` | `thinkingBudget = 0` | `thinkingBudget = -1` (Default) |

**结论（Q1.3）**：
- `thinkingBudget` 是仍然存在的有效字段；在 **Gemini 4 模型上被明确标为 deprecated**——单独传会被折算成最近的 `thinkingLevel` 并返回 warning，**与 `thinkingLevel` 同时传直接 400**（两者不能同时设）。
- 2.5 系列只认 `thinkingBudget`、不认 `thinkingLevel`（参考页原话 "Use with earlier models results in an error"）。
- **对 Gemini 3 模型传 `thinkingBudget` 会怎样（忽略 / 报错 / 折算），文档只有一句「请改用 thinkingLevel」，没有说明后果**（NOT FOUND #2）。
- deprecations 页只列模型与 agent，没有 `thinkingBudget` 的独立条目。

### Q1.4 `includeThoughts`

【原文】API 参考
> **includeThoughts**: `boolean`
> Indicates whether to include thoughts in the response. If true, thoughts are returned only when available.

【原文】https://aistudio.google.com/docs/thinking?generate-content=true
> Thought summaries are summarized versions of the model's raw thoughts and offer insights into the model's internal reasoning process. Note that thinking levels and budgets apply to the model's raw thoughts and not to thought summaries.

> You can enable thought summaries by setting `includeThoughts` to `true` in your request configuration. You can then access the summary by iterating through the `response` parameter's `parts`, and checking the `thought` boolean.

同页 REST 示例体：
> ```json
> "generationConfig": {
>   "thinkingConfig": {
>     "includeThoughts": true
>   }
> }
> ```

【原文】API 参考 `Part.thought`
> **thought**: `boolean`
> Optional. Indicates if the part is thought from the model.

**结论（Q1.4）**：路径 `generationConfig.thinkingConfig.includeThoughts`（boolean），与 `thinkingLevel` / `thinkingBudget` 同级；摘要通过 `candidates[].content.parts[].thought === true` 的 part 返回。参考页没有给它写「Optional.」前缀，也没有陈述默认值；指南用的是「 You can **enable** … by setting to true」的说法。

---

## Q2 — Thought signatures（generateContent）

主要来源：https://aistudio.google.com/docs/thought-signatures?generate-content=true （下称 TS 页），辅以 thinking 指南、function-calling 指南与 API 参考。

### Q2.1 字段名与响应中的挂载位置

【原文】API 参考 `Part`（https://aistudio.google.com/api-reference/generate-content/generate-content）
> **thoughtSignature**: `string`
> Optional. An opaque signature for the thought so it can be reused in subsequent requests.

【原文】TS 页
> Thought signatures are encrypted representations of the model's internal thought process and are used to preserve reasoning context across multi-step interactions.

> When using thinking models (such as the Gemini 4, Gemini 3, and 2.5 series), the API may return a `thoughtSignature` field within the content parts of the response (e.g., `text` or `functionCall` parts).

【原文】Interactions 版 thinking 页对 generateContent 的对比说明（https://aistudio.google.com/docs/thinking）
> In the `generateContent` API, there are no dedicated thought blocks. Because of this, signatures are metadata that can be attached to any part, such as living inside `functionCall` parts or the final part of a response.

【原文】TS 页 "How it works"
> Gemini 4 and Gemini 3 models return thought signatures for all model responses (responses from the API) with a function call. Thought signatures show up in the following cases:
>
> - When there are parallel function calls, the first function call part returned by the model response will have a thought signature.
> - When there are sequential function calls (multi-step), each function call will have a signature and you must pass all signatures back.
> - Model responses without a function call will return a thought signature inside the last part returned by the model.

【原文】TS 页 "Signatures in function calling parts"
> - **Single Function Call**: The `functionCall` part will contain a `thought_signature`.
> - **Parallel Function Calls**: If the model generates parallel function calls in a response, the `thought_signature` is attached **only to the first** `functionCall` part. Subsequent `functionCall` parts in the same response will **not** contain a signature.

【原文】TS 页 "Thought signatures for different models"
> - If there are function calls in a response,
>   - Gemini 4 and Gemini 3 will always have the signature on the first function call part. It is **mandatory** to return that part.
>   - Gemini 2.5 will have the signature in the first part (regardless of type). It is **optional** to return that part.
> - If there are no function calls in a response,
>   - Gemini 4 and Gemini 3 will have the signature on the last part if the model generates a thought.
>   - Gemini 2.5 won't have a signature in any part.

TS 页给出的 JSON 形状（签名是 `functionCall` 的**同级字段**，不是嵌在里面）：
> ```json
> {
>   "functionCall": {
>     "name": "check_flight",
>     "args": { "flight": "AA100" }
>   },
>   "thoughtSignature": "<Signature A>"
> }
> ```

【原文】TS 页 FAQ 3（流式）
> **When streaming and the model is not returning a function call I can't find the thought signature**
> During a model response not containing a FC with a streaming request, the model may return the thought signature in a part with an empty text content part. It is advisable to parse the entire request until the `finish_reason` is returned by the model.

**结论（Q2.1）**：字段名 REST 为 `thoughtSignature`，挂在 **Part 层级**。Gemini 4 / 3：有函数调用时在**该 step 的第一个 `functionCall` part** 上（并行调用也只在第一个）；无函数调用时在**响应的最后一个 part** 上（且模型产生了 thought）；流式下可能落在一个空 text 的 part 里。Gemini 2.5：有函数调用时在第一个 part（不论类型），无函数调用时没有。

### Q2.2 下一次请求要回传什么、挂在哪

【原文】TS 页
> As a general rule, if you receive a thought signature in a model response, you should pass it back exactly as received when sending the conversation history in the next turn.

> - **Requirement**: You **must** return this signature in the exact part where it was received when sending the conversation history back.

> - **Validation**: Strict validation is enforced for all function calls within the current turn . (Only current turn is required; we don't validate on previous turns)
>
>   - The API goes back in the history (newest to oldest) to find the most recent **User** message that contains standard content (e.g., `text`) (which would be the start of the current turn). This will not **be** a `functionResponse`.
>   - **All** model `functionCall` turns occurring after that specific use message are considered part of the turn.
>   - The **first** `functionCall` part in **each step** of the current turn **must** include its `thought_signature`.
>   - If you omit a `thought_signature` for the first `functionCall` part in any step of the current turn, the request will fail with a 400 error.

> **Turn 1, Step 2 (User response - Sending tool outputs)** Since this user turn only contains a `functionResponse` (no fresh text), we are still in Turn 1. We must preserve `<Signature_A>`.

> **Turn 1, Step 3 (User - Sending tool output)** To send the taxi booking confirmation, we must include signatures for **ALL** function calls in this loop (`<Signature A>` + `<Signature B>`).

> **Turn 1, Step 2 (User response - Sending tool outputs)** We must preserve `<Signature_A>` on the first part exactly as received.
> ```json
> [
>   { "role": "user", "parts": [{ "text": "Check the weather in Paris and London." }] },
>   {
>     "role": "model",
>     "parts": [
>       {
>         "functionCall": { "name": "get_current_temperature", "args": { "city": "Paris" } },
>         "thought_signature": "<Signature_A>" // MUST BE INCLUDED
>       },
>       {
>         "functionCall": { "name": "get_current_temperature", "args": { "city": "London" } }
>       } // NO SIGNATURE FIELD
>     ]
>   },
>   {
>     "role": "user",
>     "parts": [
>       { "functionResponse": { "name": "get_current_temperature", "response": { "temp": "15C" } } },
>       { "functionResponse": { "name": "get_current_temperature", "response": { "temp": "12C" } } }
>     ]
>   }
> ]
> ```

【原文】thinking 指南（generateContent 版）
> The Gemini API is stateless, so the model treats every API request independently and doesn't have access to thought context from previous turns in multi-turn interactions.

> - **Gemini 2.5 models** return thought signatures when thinking is enabled and the request includes function calling, specifically function declarations.
> - **Gemini 4 and Gemini 3 models** may return thought signatures for all types of parts. We recommend you always pass all signatures back as received, but it's *required* for function calling signatures.

> Other usage limitations to consider with function calling include:
>
> - Signatures are returned from the model within other parts in the response, for example function calling or text parts. Return the entire response with all parts back to the model in subsequent turns.
> - Don't concatenate parts with signatures together.
> - Don't merge one part with a signature with another part without a signature.

【原文】function-calling 指南（https://aistudio.google.com/docs/function-calling?generate-content=true）
> Follow these rules to ensure the model's context is preserved:
>
> - Always send the `thought_signature` back to the model inside its original `Part`.
> - **Always include the exact `id` from the `function_call` in your `function_response` so the API can map the result to the correct request.**
> - Don't merge a `Part` containing a signature with one that does not. This breaks the positional context of the thought.
> - Don't combine two `Parts` that both contain signatures, as the signature strings cannot be merged.

**结论（Q2.2）**：原样、原位回传——签在哪个 part 上就放回哪个 part（**不是**「放到该轮第一个 text part」；「第一个 part 不论类型」是 Gemini 2.5 的规则）。**强制校验的范围只有「当前 turn」**：从最近一条含普通内容（如 text）的 user 消息开始算，其后所有 model 的 functionCall step，每个 step 的第一个 functionCall part 必须带签名；`functionResponse` 不算新 turn 的起点。更早 turn 的签名「不校验但建议全部回传」。

### Q2.3 必需签名缺失时的行为

【原文】TS 页
> **When using Gemini 4 and Gemini 3 models, you must pass back thought signatures during function calling, otherwise you will get a validation error** (4xx status code). This includes when using the `minimal` thinking level setting for Gemini 3 Flash.

> - **If proper signatures are not returned, here is how you will error out**
>   - Gemini 3 models: Failure to include signatures will result in a 400 error. The verbiage will be of the form:
>     - Function call `<Function Call>` in the `<index of contents array>` content block is missing a `thought_signature`. For example, *Function call `FC1` in the `1.` content block is missing a `thought_signature`.*

【原文】API 参考 `Candidate.finishReason` 的枚举里**确实有**这个值
> - `MISSING_THOUGHT_SIGNATURE`: Request has at least one thought signature missing.

FinishReason 完整枚举（v1beta 参考页，逐字）：
> - `FINISH_REASON_UNSPECIFIED`: Default value. This value is unused.
> - `STOP`: Natural stop point of the model or provided stop sequence.
> - `MAX_TOKENS`: The maximum number of tokens as specified in the request was reached.
> - `SAFETY`: The response candidate content was flagged for safety reasons.
> - `RECITATION`: The response candidate content was flagged for recitation reasons.
> - `LANGUAGE`: The response candidate content was flagged for using an unsupported language.
> - `OTHER`: Unknown reason.
> - `BLOCKLIST`: Token generation stopped because the content contains forbidden terms.
> - `PROHIBITED_CONTENT`: Token generation stopped for potentially containing prohibited content.
> - `SPII`: Token generation stopped because the content potentially contains Sensitive Personally Identifiable Information (SPII).
> - `MALFORMED_FUNCTION_CALL`: The function call generated by the model is invalid.
> - `IMAGE_SAFETY`: Token generation stopped because generated images contain safety violations.
> - `IMAGE_PROHIBITED_CONTENT`: Image generation stopped because generated images has other prohibited content.
> - `IMAGE_OTHER`: Image generation stopped due to other miscellaneous issue.
> - `NO_IMAGE`: The model was expected to generate an image, but none was generated.
> - `IMAGE_RECITATION`: Image generation stopped due to recitation.
> - `UNEXPECTED_TOOL_CALL`: Model generated a tool call but no tools were enabled in the request.
> - `TOO_MANY_TOOL_CALLS`: Model called too many tools consecutively, thus the system exited execution.
> - `MISSING_THOUGHT_SIGNATURE`: Request has at least one thought signature missing.
> - `MALFORMED_RESPONSE`: Finished due to malformed response.
> - `ESCALATION`: Request was filtered by an escalation rule.
> - `PUP_LIMITED_DISABLED`: Indicates that token generation stopped because the user account is limited or disabled due to Prohibited Use Policy (PUP) violations.
> - `CONTINUATION`: Token generation was stopped because the response reached the per-request token limit, but generation is not yet complete. The model response can be continued via a subsequent request using the returned `continuation_token`. Note, the `max_output_tokens` is cumulative across continuation hops and must be monotonically increased or omitted.

**结论（Q2.3）**：文档里**两种形态都存在**——指南说缺签名是 **HTTP 400 校验错误**（附错误文案模板）；API 参考的 FinishReason 枚举里**同时列有 `MISSING_THOUGHT_SIGNATURE`**。两者分别在什么情况下出现，文档没有解释（NOT FOUND #4）。没有「模型以文本形式吐出错误」的陈述。

### Q2.4 签名与 `includeThoughts` 的关系；非函数调用 part 的签名

- TS 页全文检索 `includeThoughts` / `include_thoughts` **零命中**；thinking 指南只说档位与预算作用于 raw thoughts、不是 summaries。**「关闭 thought summaries 后函数调用仍返回签名」没有显式陈述**（NOT FOUND #3）。
- 【推断】两者独立：TS 页的规则是「Gemini 4 / 3 对**所有**带函数调用的响应返回签名」，通篇未以 `includeThoughts` 为条件；function-calling 指南的多模态示例恰好在后续请求里设了 `include_thoughts=True`，但那只是示例配置。

【原文】TS 页 "Signatures in non `functionCall` parts"
> Gemini may also return `thought_signatures` in the final part of the response in non-function-call parts.
>
> - **Behavior**: The final content part (`text, inlineData…`) returned by the model may contain a `thought_signature`.
> - **Recommendation**: Returning these signatures is **recommended** to ensure the model maintains high-quality reasoning, especially for complex instruction following or simulated agentic workflows.
> - **Validation**: The API does **not** strictly enforce validation. You won't receive a blocking error if you omit them, though performance may degrade.

> ```json
> {
>   "text": "I need to calculate the risk. Let me think step-by-step...",
>   "thought_signature": "<Signature_C>" // OPTIONAL (Recommended)
> }
> ```
> `// If you omit <Signature_C> here, no error will occur.`

**结论（Q2.4）**：非函数调用 part 上的签名**建议回传、不强制校验**，省略不报错但「性能可能下降」。

### Q2.5 历史里没有签名时的官方逃生口（网关桥接他家模型历史时会用到）

【原文】TS 页 FAQ 1
> **How do I transfer history from a different model to Gemini 4 or Gemini 3 with a function call part in the current turn and step? I need to provide function call parts that were not generated by the API and therefore don't have an associated thought signature?**
>
> While injecting custom function call blocks into the request is strongly discouraged, in cases where it can't be avoided, e.g. providing information to the model on function calls and responses that were executed deterministically by the client, or transferring a trace from a different model that does not include thought signatures, you can set the following dummy signatures of either `"context_engineering_is_the_way_to_go"` or `"skip_thought_signature_validator"` in the thought signature field to skip validation.

【原文】thinking 指南（计费影响）
> Summaries are available in the free and paid tiers of the API. Thought signatures increase the input tokens billed when sent back in subsequent requests.

【推断】签名回传会抬高 input token 计费，所以 usage 的 `promptTokenCount` 会随历史里签名数量上升。

---

## Q3 — `functionResponse` 规则

主要来源：https://aistudio.google.com/docs/function-calling?generate-content=true （下称 FC 页）、TS 页、API 参考。

### Q3.1 摆放位置

官方文档**没有一条成句的「必须紧跟在 function call turn 之后」规则**；能引的是示例与 FAQ：

【原文】FC 页 Step 4（Python 示例 + 注释）
> ```python
> # Create a function response part
> function_response_part = types.Part.from_function_response(
>     name=tool_call.name,
>     response={"result": result},
>     id=tool_call.id,
> )
>
> # Append function call and result of the function execution to contents
> contents.append(response.candidates[0].content) # Append the content from the model's response.
> contents.append(types.Content(role="user", parts=[function_response_part])) # Append the function response
> ```

【原文】FC 页 Step 4 引言
> Finally, send the result of the function execution back to the model so it can incorporate this information into its final response to the user.

【原文】FC 页 compositional 的 JS 手动循环（每轮 push 一个 model content + 一个 user content）
> ```js
> contents.push({
>   role: "model",
>   parts: [ { functionCall: functionCall } ],
> });
> contents.push({
>   role: "user",
>   parts: [ { functionResponse: functionResponsePart } ],
> });
> ```

【原文】TS 页 FAQ 2（并行调用不可交错）
> **I am sending back interleaved parallel function calls and responses and the API is returning a 400. Why?**
>
> When the API returns parallel function calls "FC1 + signature, FC2", the user response expected is "FC1+ signature, FC2, FR1, FR2". If you have them interleaved as "FC1 + signature, FR1, FC2, FR2" the API will return a 400 error.

【原文】API 参考 `Content.role`
> **role**: `string`
> Optional. The producer of the content. Must be either 'user' or 'model'. Useful to set for multi-turn conversations, otherwise can be left blank or unset.

【原文】API 参考 `Tool.functionDeclarations` 描述句尾（与上面 role 定义不一致的遗留措辞）
> The next conversation turn may contain a FunctionResponse with the Content.role "function" generation context for the next model turn.

**结论（Q3.1）**：
- 官方示例的固定形状是 `model` content（含 functionCall part）之后**紧接**一个 `role: "user"` 的 content 装 `functionResponse` part；**并行调用的多个 `functionResponse` 放在同一个 user content 的 parts 里**（TS 页并行示例 + Q2.2 引文），且不可与 functionCall 交错。
- role 用 `"user"`（FC 页与 TS 页所有示例一致）；API 参考写明 role 只能是 `'user'` 或 `'model'`；`Tool.functionDeclarations` 描述里那句 `Content.role "function"` 是参考页内部的一处不一致。社区 issue 里出现的 `role: "tool"` / `"function"` 写法在当前官方 generateContent 文档中**无任何支持陈述**（NOT FOUND #7）。
- 文档只给了单轮（一个 call → 一个 response）与并行（N 个 call → 同一 content 里 N 个 response）两种形状；跨多轮并行历史、连续多个纯 `functionResponse` user content 是否合法，**没有陈述**（NOT FOUND #6）。

### Q3.2 `functionResponse.name` 是否必填

【原文】API 参考 `Part.functionResponse`
> **functionResponse**: `FunctionResponse`
> The result output of a `FunctionCall` that contains a string representing the `FunctionDeclaration.name` and a structured JSON object containing any output from the function is used as context to the model.

> **name**: required `string`
> The name of the function to call. Must be a-z, A-Z, 0-9, or contain underscores and dashes, with a maximum length of 128.

> **response**: required `object`
> The function response in JSON object format. Callers can use any keys of their choice that fit the function's syntax to return the function output, e.g. "output", "result", etc. In particular, if the function call failed to execute, the response can have an "error" key to return error details to the model. Multimedia can be included by using a subobject containing a single "$ref" key whose value is the `inline_data.display_name` or `file_data.display_name` of a `FunctionResponsePart` holding the multimedia. See Multimodal function responses.

> **id**: `string`
> Optional. The identifier of the function call this response is for. Populated by the client to match the corresponding function call `id`.

**结论（Q3.2）**：`name` **必填**（required），`response` **必填**（且必须是 JSON object），`id` 可选。

### Q3.3 `functionCall` 的 `id`、并行调用

【原文】API 参考 `Part.functionCall`
> **functionCall**: `FunctionCall`
> A predicted `FunctionCall` returned from the model that contains a string representing the `FunctionDeclaration.name` with the arguments and their values.

> **name**: required `string`
> The name of the function to call. Must be a-z, A-Z, 0-9, or contain underscores and dashes, with a maximum length of 128.

> **id**: `string`
> Optional. Unique identifier of the function call. If populated, the client to execute the `function_call` and return the response with the matching `id`.

> **args**: `object`
> Optional. The function parameters and values in JSON object format.

【原文】FC 页 "How function calling works"
> 2. **Call API with function declarations:** Send user prompt along with the function declaration(s) to the model. It analyzes the request and determines if a function call would be helpful. If so, it responds with a structured JSON object containing the function name, arguments, and a unique `id` (this `id` is now always returned by the API for Gemini 3 models*).

> 4. **Create user friendly response:** If a function was executed, capture the result and send it back to the model, ensuring you include the matching `id`, in a subsequent turn of the conversation.

> * **Always map function IDs:** Gemini 3 now always returns a unique `id` with every `functionCall`. Include this exact `id` in your `functionResponse` so the model can accurately map your result back to the original request.

【原文】FC 页 "Parallel function calling"
> In addition to single turn function calling, you can also call multiple functions at once. Parallel function calling lets you execute multiple functions at once and is used when the functions are not dependent on each other.

> When the model initiates multiple function calls in a single turn, you don't need to return the `function_result` objects in the same order that the `function_call` objects were received. The Gemini API maps each result back to its corresponding call using the `id` from the model's output. This lets you execute your functions asynchronously and append the results to your list as they complete.

> Each of the printed results reflects a single function call that the model has requested. To send the results back, include the responses in the same order as they were requested.

FC 页 "Supported models" 表（Function calling / Parallel function calling / Compositional function calling 三列对下列模型**全部为 ✔️**）：Gemini 4 Carbon / Argon / Neon / Hydrogen、Gemini 3.8 Flash、Gemini 3.6 Flash、Gemini 3.5 Flash-Lite、Gemini 3.1 Pro Preview、Gemini 3.1 Flash-Lite、Gemini 2.5 Pro / Flash / Flash-Lite。

**结论（Q3.3）**：
- **并行函数调用受支持**（一个 model turn 多个 `functionCall` part，下一 user turn 多个 `functionResponse` part）。
- `functionCall.id` 与 `functionResponse.id` 在参考页都是 Optional；指南说 Gemini 3 起 API **总是**返回 id，并要求把它原样带回 `functionResponse`。
- **回传顺序：同一页上有两句互相矛盾的话**——前一段说「不需要保持相同顺序，API 用 id 映射」，紧随其后说「按请求的相同顺序回传」。文档没有调和这两句。
- **`functionCall` 是否接受客户端自己编造的 `id`（写入历史的、非 API 生成的 call）**：参考页对 `id` 的描述是 API 生成语义，没有陈述客户端可自填（NOT FOUND #5）。TS 页 FAQ 1 只说注入自定义 function call block「strongly discouraged」。

### Q3.4 相关 400 错误文案

官方文档里**没有**任务中提到的那两条文案（"number of function response parts … function call parts" / "function response turn comes immediately after a function call turn"）。已全文检索 / 通读：FC 页（generateContent）、TS 页（generateContent）、https://aistudio.google.com/docs/api-errors?generate-content=true 、https://aistudio.google.com/docs/troubleshooting ，均无。官方文档对 function calling 相关 400 的唯一通用描述是：

【原文】https://aistudio.google.com/docs/api-errors?generate-content=true
> | 400 | INVALID_ARGUMENT | The request body is malformed. | There is a typo, or a missing required field in your request. | Check the API reference for request format, examples, and supported versions. Using features from a newer API version with an older endpoint can cause errors. |

错误体形状（同页）：
> ```json
> {
>   "error": {
>     "code": 400,
>     "message": "API key not valid. Please pass a valid API key.",
>     "status": "INVALID_ARGUMENT",
>     "details": [ ... ]
>   }
> }
> ```

**非官方佐证（社区 issue，不是文档，仅供识别线上文案）**——这些字符串在多个第三方仓库的 bug 报告里反复出现，均为 HTTP 400 + `INVALID_ARGUMENT`：
- `Please ensure that function response turn comes immediately after a function call turn.`
  - https://github.com/BerriAI/litellm/issues/26755 （含响应体 `{"error":{"code":400,"message":"Please ensure that function response turn comes immediately after a function call turn.","status":"INVALID_ARGUMENT"}}`）
  - https://github.com/google-gemini/gemini-cli/issues/14183
- `Please ensure that function response turn comes immediately after a function call turn. And the number of function response parts should be equal to number of function call parts of the function call turn.`
  - https://github.com/langchain-ai/langchain/issues/27799
  - https://discuss.ai.google.dev/t/model-cannot-focus-on-most-recent-user-request-when-function-calling/62884/9
- `Please ensure that the number of function response parts is equal to the number of function call parts of the function call turn.`
  - https://github.com/mlflow/mlflow/pull/26001 （该 PR 描述：把 N 个 tool message 拆成 N 个各含一个 `functionResponse` 的 user turn 会触发此 400；修法是合并进一个 user turn）
  - https://github.com/google-gemini/gemini-cli/issues/6465
- `Please ensure that function call turn comes immediately after a user turn or after a function response turn.`（litellm #26755 的评论里出现）

以上来自搜索引擎对 issue 页面的摘要，未逐页抓取原文核对；**不能当作官方规范引用**。

---

## Q4 — `countTokens` 请求体

来源：https://aistudio.google.com/api-reference/tokens/count-tokens （v1beta；`?api-version=v1` 版请求体前段文案逐字相同，端点为 `/v1/models/{model}:countTokens`）。

【原文】端点
> `POST` `https://generativelanguage.googleapis.com/v1beta/models/{model}:countTokens`
>
> Runs a model's tokenizer on input `Content` and returns the token count.

【原文】路径参数
> **model**: required `string`
> The model ID, for example `gemini-2.5-flash`. Forms the resource name `models/{model}`.

【原文】请求体（顶层只有两个字段）
> **contents**: `Content array`
> Optional. The input given to the model as a prompt. This field is ignored when `generate_content_request` is set.

> **generateContentRequest**: `GenerateContentRequest`
> Optional. The overall input given to the `Model`. This includes the prompt as well as other model steering information like system instructions, and/or function declarations for function calling. `Model`s/`Content`s and `generate_content_request`s are mutually exclusive. You can either send `Model` + `Content`s or a `generate_content_request`, but never both.

`generateContentRequest` 内部字段（按参考页出现顺序，与 generateContent 端点的 `GenerateContentRequest` 同构）：

| 字段 | 必填 | 原文描述 |
|---|---|---|
| `model` | **required** `string` | The name of the `Model` to use for generating the completion. Format: `models/{model}`. |
| `contents` | **required** `Content array` | The content of the current conversation with the model. For single-turn queries, this is a single instance. For multi-turn queries like chat, this is a repeated field that contains the conversation history and the latest request. |
| `systemInstruction` | `Content` | Optional. Developer set system instruction(s). Currently, text only. |
| `tools` | `Tool array` | Optional. A list of `Tools` the `Model` may use to generate the next response. … Supported `Tool`s are `Function` and `code_execution`. |
| `toolConfig` | `ToolConfig` | Optional. Tool configuration for any `Tool` specified in the request. |
| `safetySettings` | `SafetySetting array` | Optional. A list of unique `SafetySetting` instances for blocking unsafe content. … |
| `generationConfig` | `GenerationConfig` | Optional. Configuration options for model generation and outputs. |
| `cachedContent` | `string` | Optional. The name of the content cached to use as context to serve the prediction. Format: `cachedContents/{cachedContent}` |
| `serviceTier` | `ServiceTier` | Optional. The service tier of the request. |
| `store` | `boolean` | Optional. Configures the logging behavior for a given request. If set, it takes precedence over the project-level logging config. |

【原文】响应体
> **totalTokens**: `integer`
> The number of tokens that the `Model` tokenizes the `prompt` into. Always non-negative.

> **cachedContentTokenCount**: `integer`
> Number of tokens in the cached part of the prompt (the cached content).

> **promptTokensDetails**: `ModalityTokenCount array`
> Output only. List of modalities that were processed in the request input.

> **cacheTokensDetails**: `ModalityTokenCount array`
> Output only. List of modalities that were processed in the cached content.

（`ModalityTokenCount` = `modality`（`MODALITY_UNSPECIFIED` / `TEXT` / `IMAGE` / `VIDEO` / `AUDIO` / `DOCUMENT`）+ `tokenCount`。）

【原文】指南 https://aistudio.google.com/docs/tokens?generate-content=true
> - **Call `count_tokens` with the input of the request.**
>   This returns the total number of tokens in *the input only*. You can make this call before sending the input to the model to check the size of your requests.

**结论（Q4）**：
- `generateContentRequest.model` 在参考页标 **required**，格式写的是 `models/{model}`（带 `models/` 前缀；而路径参数只填裸模型 ID）。
- **它是否必须与 URL 路径里的模型一致：文档无陈述**（NOT FOUND #8）。
- **`systemInstruction` / `tools` 是否计入 `totalTokens`：文档无显式陈述**（NOT FOUND #9）。参考页只说 `generateContentRequest`「includes the prompt as well as other model steering information like system instructions, and/or function declarations」。【推断】计入——否则没必要允许在 countTokens 里携带它们；但这只是推断。
- 参考页上**没有任何使用 `generateContentRequest` 的示例**（全文 `generateContentRequest` 只出现在其定义处一次；所有 REST / SDK 示例都走顶层 `contents`）。
- `contents` 与 `generateContentRequest` 互斥：「You can either send `Model` + `Content`s or a `generate_content_request`, but never both.」且设了后者时顶层 `contents` 被忽略。

---

## 附：顺带看到的、会影响出站格式的文档陈述（未被问及，仅记录）

【原文】API 参考 `GenerationConfig`
> **temperature**: `number` — … Values can range from [0.0, 2.0]. This field is no longer supported and is silently ignored on Gemini 3.6 Flash and newer models.

（`topP`、`topK` 各有一句同形的 "This field is no longer supported and is silently ignored on Gemini 3.6 Flash and newer models."）

【原文】https://aistudio.google.com/docs/troubleshooting
> The `temperature`, `top_p`, and `top_k` parameters control how earlier models generate responses. Gemini 4 and Gemini 3.6+ models ignore custom values for `temperature`, `top_p`, and `top_k` and return deprecation warning headers (and will return `400` errors in a future release). Remove `temperature`, `top_p`, and `top_k` from your request configurations.

同页参数表：`Candidate count | 1-8 (integer, unsupported on Gemini 3 and 4)`。

【原文】API 参考 `FunctionCallingConfig.mode` 取值：`MODE_UNSPECIFIED` / `AUTO` / `ANY` / `NONE` / `VALIDATED`；FC 页："**`VALIDATED`:** Default mode for tool combination (when built-in tools or structured outputs also enabled). … This mode reduces malformed function calls (compared to `AUTO` mode)."

【原文】thinking 指南
> The `max_output_tokens` generation parameter sets the maximum number of tokens a response can generate, including thought tokens.

> If the model hits this limit while reasoning, it stops generating with `finish_reason: MAX_TOKENS` and returns truncated or empty output (while still billing for any thinking tokens generated).

【原文】https://aistudio.google.com/api-reference/api-versions
> **The latest SDKs default to `v1`.** Starting with the November 2026 major releases, the Google Gen AI SDKs call `v1` unless you set a version.

（同页能力表：Function Calling、Thinking / Reasoning 在 v1 与 v1beta 均 supported。）

【原文】https://aistudio.google.com/docs/caching?generate-content=true
> **Multi-turn and agent loops on Gemini 4:** Gemini caches the full previous request only if the new request adds at least 2,050 tokens. Model output, thought, and function results all count toward this total. For smaller additions, Gemini re-processes the last 2,050 tokens of the previous request at the standard input rate.

**JSON 字段名大小写**：API 参考的字段清单用 lowerCamelCase（`thoughtSignature`、`inlineData`、`systemInstruction`、`generateContentRequest`），但同一页的 curl 示例用 snake_case（`inline_data`、`mime_type`、`file_uri`），TS 页示例两种混用（多数 `"thoughtSignature"`，并行示例的回传段用 `"thought_signature"`）。**两种写法是否都被接受，文档无陈述**（NOT FOUND #10）。

---

## External References

- [llms.txt（文档索引与版本说明）](https://aistudio.google.com/llms.txt) — 页面命名规则、generateContent 的 legacy 定位
- [Thinking（generateContent 版）](https://aistudio.google.com/docs/thinking?generate-content=true) — Q1 全部、Q2 的签名总则与计费
- [Thought signatures（generateContent 版）](https://aistudio.google.com/docs/thought-signatures?generate-content=true) — Q2 全部、Q3 的并行摆放
- [Function calling（generateContent 版）](https://aistudio.google.com/docs/function-calling?generate-content=true) — Q3 全部、历史手动管理规则
- [generateContent API 参考（v1beta）](https://aistudio.google.com/api-reference/generate-content/generate-content) — 字段定义、FinishReason 枚举
- [generateContent API 参考（v1）](https://aistudio.google.com/api-reference/generate-content/generate-content?api-version=v1) — 确认 ThinkingConfig 枚举一致
- [countTokens API 参考（v1beta）](https://aistudio.google.com/api-reference/tokens/count-tokens) / [（v1）](https://aistudio.google.com/api-reference/tokens/count-tokens?api-version=v1) — Q4
- [Token counting 指南（generateContent 版）](https://aistudio.google.com/docs/tokens?generate-content=true) — Q4 旁证
- [OpenAI compatibility（generateContent 版）](https://aistudio.google.com/docs/openai?generate-content=true) — reasoning_effort 映射表
- [API errors（generateContent 版）](https://aistudio.google.com/docs/api-errors?generate-content=true) — 400 INVALID_ARGUMENT 通用描述与错误体
- [Troubleshooting](https://aistudio.google.com/docs/troubleshooting) — 参数弃用现状
- [API versions](https://aistudio.google.com/api-reference/api-versions) — v1 / v1beta
- [Deprecations](https://aistudio.google.com/docs/deprecations) — 模型退场时间表
- [Migrating to the Interactions API](https://aistudio.google.com/docs/migrate-to-interactions) — generateContent 支持状态
- [Context caching（generateContent 版）](https://aistudio.google.com/docs/caching?generate-content=true) — 隐式缓存阈值（附带观察）
- 社区 issue（非官方）：[litellm #26755](https://github.com/BerriAI/litellm/issues/26755)、[gemini-cli #14183](https://github.com/google-gemini/gemini-cli/issues/14183)、[langchain #27799](https://github.com/langchain-ai/langchain/issues/27799)、[mlflow #26001](https://github.com/mlflow/mlflow/pull/26001)、[gemini-cli #6465](https://github.com/google-gemini/gemini-cli/issues/6465)、[Google AI Developers Forum 帖](https://discuss.ai.google.dev/t/model-cannot-focus-on-most-recent-user-request-when-function-calling/62884/9) — Q3.4 的运行时错误文案

---

## Caveats / Not Found

### 标记为 NOT FOUND 的项

1. **`thinkingLevel` 解析是否大小写不敏感**。官方文档同时存在 `LOW`/`XHIGH`（API 参考，v1 与 v1beta 一致）与 `"low"`/`"xhigh"`（指南 REST 示例、OpenAI 兼容页），但没有任何一句说两种写法等价。全文检索 `case-insensitive` 在 generateContent 参考页零命中。
2. **对 Gemini 3 模型传 `thinkingBudget` 的后果**。只有 "For Gemini 4 and Gemini 3 models, use `thinkingLevel` instead of `thinkingBudget`." 一句；deprecated 的明确声明只覆盖 Gemini 4。
3. **关闭 thought summaries（`includeThoughts` 缺省 / false）后函数调用是否仍带签名**。无显式陈述；【推断】仍带（规则未以该开关为条件）。
4. **`MISSING_THOUGHT_SIGNATURE`（FinishReason 枚举值）与「400 校验错误」各自在什么情况下出现**。两处陈述并存、未调和。另：v1 参考页的 FinishReason 列表未核对（只抓了前 30K 字符）。
5. **`functionCall` 是否接受客户端自填的 `id`**（用于非 API 生成的历史）。参考页只描述 API 生成语义。
6. **跨多轮的 function call / response 历史形状**（连续多个只含 `functionResponse` 的 user content 是否合法；一轮的 response 数与 call 数不等时的行为）。官方文档只有单 call 与并行 N→N（同一 content）两种示例，以及「不可交错」FAQ。
7. **`role: "tool"` / `"function"` 是否被 generateContent 接受**。官方示例一律 `"user"`；参考页写 role 只能是 `'user'` 或 `'model'`；仅 `Tool.functionDeclarations` 描述句里出现 `Content.role "function"`。
8. **countTokens：`generateContentRequest.model` 是否必须与 URL 路径模型一致**。
9. **countTokens：`systemInstruction` / `tools` 是否计入 `totalTokens`** 的显式陈述（caching 指南与 tokens 指南均无直接语句）。
10. **JSON 字段名 camelCase 与 snake_case 是否都接受** 的显式陈述。
11. **Gemini 3 迁移页**（`/docs/whats-new-gemini-3-pro-preview`）两次抓取均 404，未能核对；`gemini-3-pro-preview` 本身已于 2026-03-09 关闭（见 deprecations 页）。

### 其他限制

- 未抓取 `streamGenerateContent` 参考页；流式下签名的分片行为只有 TS 页 FAQ 3 一句（空 text part）。
- 未做任何真实 API 调用，以上全部是文档陈述，不是线上行为实测。文档与线上行为可能有出入（例：FC 页关于并行回传顺序的两句自相矛盾）。
- `migrate-to-interactions` 页只读了前 30K 字符并做了一次全文关键词检索（`thinkingLevel` 零命中），未通读。
- Q3.4 的错误文案来自搜索引擎对社区 issue 的摘要，未逐页抓取核对。
- 模型档位表与弃用时间表是 2026-11-25 的快照；`gemini-2.5-pro` / `gemini-2.5-flash` 将在 2026-12-01 起自动路由到 Gemini 3 模型，届时这两个模型名下的 `thinkingBudget` 行为可能随之变化（【推断】）。
