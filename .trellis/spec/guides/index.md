# Thinking Guides

> **Purpose**: Expand your thinking to catch things you might not have considered.

---

## Why Thinking Guides?

**Most bugs and tech debt come from "didn't think of that"**, not from lack of skill:

- Didn't think about what happens at layer boundaries → cross-layer bugs
- Didn't think about code patterns repeating → duplicated code everywhere
- Didn't think about edge cases → runtime errors
- Didn't think about future maintainers → unreadable code

These guides help you **ask the right questions before coding**.

---

## Available Guides

| Guide | Purpose | When to Use |
|-------|---------|-------------|
| [Code Reuse Thinking Guide](./code-reuse-thinking-guide.md) | Identify patterns and reduce duplication | When you notice repeated patterns |
| [Cross-Layer Thinking Guide](./cross-layer-thinking-guide.md) | Think through data flow across layers | Features spanning multiple layers |

---

## Quick Reference: Thinking Triggers

### When to Think About Cross-Layer Issues

- [ ] Feature touches 3+ layers (API, Service, Component, Database)
- [ ] Data format changes between layers
- [ ] Multiple consumers need the same data
- [ ] You're not sure where to put some logic
- [ ] You are adding an event kind, JSONL record, RPC payload, or config field
- [ ] UI / command code starts casting raw payload fields directly

→ Read [Cross-Layer Thinking Guide](./cross-layer-thinking-guide.md)

### When to Think About Code Reuse

- [ ] You're writing similar code to something that exists
- [ ] You see the same pattern repeated 3+ times
- [ ] You're adding a new field to multiple places
- [ ] **You're modifying any constant or config**
- [ ] **You're creating a new utility/helper function** ← Search first!
- [ ] Two files read the same untyped payload field with local casts
- [ ] Multiple branches update the same derived state from `kind` / `action`

→ Read [Code Reuse Thinking Guide](./code-reuse-thinking-guide.md)

### 新增渠道 api_format 时（When Adding a Channel `api_format`）

`ChannelApiFormat` 是 worker + UI 的跨层枚举：联合类型扩了只会在穷举 `Record` 处报编译错，**白名单数组、偏好序、按格式分支的 if 链都静默漏改**（后果：路由位次错、含该格式的备份导入整体 400、预设把 body 改写成错的协议）。

- [ ] 第一步先搜全枚举点：`grep -rn "ChannelApiFormat\|FORMAT_WHITELIST\|ENDPOINT_OVERRIDE_KEYS" apps/`
- [ ] `services/channel-types.ts`：联合 + `API_FORMAT_WHITELIST` + `CANONICAL_ORDER`（镜像列取首元素，位次即语义）+ `ENDPOINT_OVERRIDE_KEYS`
- [ ] `services/channel-validation.ts` 的 `FORMAT_WHITELIST`——备份导入专用白名单，与上一条不是同一个常量
- [ ] `services/channel-routing.ts` 的 `FORMAT_PREFERENCE`（四条入站域逐条决定插位）与 `resolveEndpointBaseUrl` 的版本路径归类（openai 类 / anthropic 类）
- [ ] `services/client-presets.ts` 的 `applyClientPreset`——引擎默认只对 `custom` / `gemini` 短路，新格式会落进 chat 路径（强制流式 + 注入 chat 形状工具），而聚合器 `protocolForTargetFormat` 缺省按 chat 解析；与格式无关的四处 `isStreamForcingPreset` 调用点（`proxy.ts` ×2 / `playground.ts` / `channels.ts`）需并列排除新格式
- [ ] UI：`core/types.ts` 联合、`core/utils.ts` 白名单与结果字面量、`core/constants.ts`、`features/ChannelsView.tsx` 的 `Record<ChannelApiFormat, …>` 对象
- [ ] 转换器与两条代理路由的格式分支（`buildChannelRequest` / `convertResponse` / anthropic-proxy）、探测 `probeChannelFormat`

→ 契约见 [Channel Routing](../api-worker/backend/channel-routing.md)、[Client Presets](../api-worker/backend/client-presets.md)、[Gemini Format](../api-worker/backend/gemini-format.md)（最近一次新增格式的完整落地样板）

### When Verifying AI Cross-Review Results

- [ ] Reviewer claims "user input can be malicious" → Check the actual data source (internal manifest? user config? external API?)
- [ ] Reviewer flags "missing validation" → Is the data from a trusted internal source?
- [ ] Reviewer says "behavior change" → Read the code comments — is it intentional design?
- [ ] Reviewer identifies a "bug" in test → Mentally delete the feature being tested — does the test still pass? If yes → tautological test

**Common AI reviewer false-positive patterns**:
1. **Trust boundary confusion**: Treating internal data (bundled JSON manifests) as untrusted external input
2. **Ignoring design comments**: Flagging intentional behavior documented in code comments as bugs
3. **Variable misreading**: Not tracing a variable to its actual definition (e.g., Map keyed by path vs name)

**Verification rule**: Every CRITICAL/WARNING finding must be verified against the actual code before prioritizing. Budget ~35% false-positive rate for AI reviews.

---

## Pre-Modification Rule (CRITICAL)

> **Before changing ANY value, ALWAYS search first!**

```bash
# Search for the value you're about to change
grep -r "value_to_change" .
```

This single habit prevents most "forgot to update X" bugs.

---

## How to Use This Directory

1. **Before coding**: Skim the relevant thinking guide
2. **During coding**: If something feels repetitive or complex, check the guides
3. **After bugs**: Add new insights to the relevant guide (learn from mistakes)

---

## Contributing

Found a new "didn't think of that" moment? Add it to the relevant guide.

---

**Core Principle**: 30 minutes of thinking saves 3 hours of debugging.
