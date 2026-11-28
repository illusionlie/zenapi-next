/**
 * Gemini 思考签名透传 + 占位兜底（任务 11-06-gemini-outbound-format，design D13；
 * id 回放收紧见 design D5 的 2026-11-26 修订）。
 *
 * 覆盖四层，每层都经真实导出函数：
 *   1. 纯模块 services/gemini-thought-signature.ts —— 载体 codec、响应采集、请求侧应用、占位兜底；
 *   2. 请求侧接线 —— openaiToGeminiRequest（chat 入站）与 anthropicToGeminiRequest（斜边两跳）；
 *   3. 响应侧非流 —— geminiToAnthropicResponse 的载体 thinking 块；
 *   4. 响应侧流式 —— createGeminiToOpenaiStreamTransform({ emitThoughtSignatures })
 *      → createOpenaiToAnthropicStreamTransform 两段串联，以及后者「字段缺席即字节一致」的基线。
 *
 * 确定性：无随机断言（message_start 的 msg_ id 经 randomUUID 桩钉死）、无计时器、无网络。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	anthropicToGeminiRequest,
	anthropicToOpenaiRequest,
	createGeminiToOpenaiStreamTransform,
	createOpenaiToAnthropicStreamTransform,
	geminiToAnthropicResponse,
	geminiToOpenaiResponse,
	openaiToAnthropicResponse,
	openaiToGeminiRequest,
} from "../apps/worker/src/services/format-converter";
import {
	applyThoughtSignatures,
	collectGeminiThoughtSignatures,
	decodeThoughtSignatureCarrier,
	encodeThoughtSignatureCarrier,
	GEMINI_DUMMY_THOUGHT_SIGNATURE,
	geminiToolCallId,
	injectDummyThoughtSignatures,
	readThoughtSignatureToken,
	type GeminiThoughtSignature,
} from "../apps/worker/src/services/gemini-thought-signature";

let warnCalls: unknown[][] = [];

beforeEach(() => {
	warnCalls = [];
	vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
		warnCalls.push(args);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

// --- helpers ---

type Out = Record<string, unknown>;
type Token = GeminiThoughtSignature;
type Content = { role: string; parts: Out[] };

const fc = (id: string, value: string): Token => ({ slot: "fc", id, value });
const fin = (value: string): Token => ({ slot: "fin", value });
const encode = (tokens: Token[]) => encodeThoughtSignatureCarrier(tokens);
const decode = (signature: unknown) => decodeThoughtSignatureCarrier(signature);
const collect = (body: unknown) => collectGeminiThoughtSignatures(body);

const DUMMY = GEMINI_DUMMY_THOUGHT_SIGNATURE;

/** A realistic opaque upstream signature. */
const SIG_A = "skip_me_not_a_real_signature_A";
const SIG_B = "AjgBCgIYAhIMg4DEv technologies-signature-B";

function candidate(parts: unknown[], extra: Out = {}): Out {
	return { content: { role: "model", parts }, index: 0, ...extra };
}

function callPart(name: string, args: Out = {}, extra: Out = {}): Out {
	return { functionCall: { name, args, ...extra } };
}

function geminiToChat(geminiBody: Out): Out {
	return geminiToOpenaiResponse(geminiBody);
}

function convert(body: Record<string, unknown>): Out {
	return openaiToGeminiRequest(
		body as Parameters<typeof openaiToGeminiRequest>[0],
	);
}

function contentsOf(out: Out): Content[] {
	return out.contents as Content[];
}

/** Deep JSON clone — to prove inputs are never mutated. */
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Asserts the carrier of a thinking block decodes to exactly these tokens. */
function expectCarrier(block: Out, tokens: Token[]): void {
	expect(block.type).toBe("thinking");
	expect(typeof block.signature).toBe("string");
	expect(decode(block.signature)).toEqual(tokens);
}

/** Feeds `input` through a byte transform and returns everything it emits. */
async function runThrough(
	transform: TransformStream<Uint8Array, Uint8Array>,
	input: string,
	chunkSize?: number,
): Promise<string> {
	const writer = transform.writable.getWriter();
	const reader = transform.readable.getReader();
	const bytes = new TextEncoder().encode(input);
	const write = (async () => {
		if (chunkSize === undefined) {
			await writer.write(bytes);
		} else {
			for (let i = 0; i < bytes.length; i += chunkSize) {
				await writer.write(bytes.slice(i, i + chunkSize));
			}
		}
		await writer.close();
	})();
	let output = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		output += new TextDecoder().decode(value);
	}
	await write;
	return output;
}

type SseEvent = Out | "[DONE]";

/** The `data:` payloads of an anthropic-style SSE stream, in order. */
function parseAnthropicSse(output: string): SseEvent[] {
	return output
		.split("\n\n")
		.map((block) => block.trim())
		.filter((block) => block.length > 0)
		.map((block) => {
			expect(block.startsWith("event: ")).toBe(true);
			const newline = block.indexOf("\n");
			expect(newline).toBeGreaterThan(0);
			expect(block.startsWith("data: ", newline + 1)).toBe(true);
			return JSON.parse(block.slice(newline + 1 + 6)) as Out;
		});
}

/** The `data:` payloads of a chat-style SSE stream, in order. */
function parseChatSse(output: string): SseEvent[] {
	return output
		.split("\n\n")
		.map((block) => block.trim())
		.filter((block) => block.length > 0)
		.map((block) => {
			expect(block.startsWith("data: ")).toBe(true);
			const payload = block.slice(6);
			return payload === "[DONE]" ? "[DONE]" : (JSON.parse(payload) as Out);
		});
}

function eventsOf(output: string): string[] {
	return parseAnthropicSse(output).map((event) =>
		event === "[DONE]" ? event : String(event.type),
	);
}

// --- 1. carrier codec ---

describe("carrier codec", () => {
	it("encodes the documented grammar zgs1.<slot>.<base64url(key)>.<base64url(value)>, `;`-joined, no padding", () => {
		expect(encode([fc("a", "b")])).toBe("zgs1.fc.YQ.Yg");
		expect(encode([fin("b")])).toBe("zgs1.fin..Yg");
		expect(encode([fc("a", "b"), fin("SIG-A")])).toBe(
			"zgs1.fc.YQ.Yg;zgs1.fin..U0lHLUE",
		);
		expect(encode([])).toBe("");
	});

	it("round-trips fc with an id, fin, and several tokens — non-ASCII included", () => {
		const tokens: Token[] = [
			fc("toolu_01ABC", "SIG-A"),
			fc("call_1", "签名✓ — é ü 日本語 \u{1F600}"),
			fin("签名:終"),
			fc("a.b;c/d+e=f", "x"),
		];
		expect(decode(encode(tokens))).toEqual(tokens);
	});

	it("is real base64url over UTF-8 bytes (checked against an independent decoder)", () => {
		const encoded = encode([fc("id.é", "值")]);
		expect(encoded.startsWith("zgs1.")).toBe(true);
		const [prefix, slot, key, value] = encoded.split(".");
		expect([prefix, slot]).toEqual(["zgs1", "fc"]);
		expect(Buffer.from(key, "base64url").toString("utf8")).toBe("id.é");
		expect(Buffer.from(value, "base64url").toString("utf8")).toBe("值");
	});

	it("never emits padding, whatever the byte length", () => {
		const alphabet = /^[A-Za-z0-9_.;-]+$/;
		for (const length of [1, 2, 3, 4, 5, 7, 8, 20, 300]) {
			for (const seed of ["x", "é", "日", "\u{1F600}"]) {
				const encoded = encode([fc(seed.repeat(length), seed.repeat(length))]);
				expect(encoded.includes("=")).toBe(false);
				expect(alphabet.test(encoded)).toBe(true);
				expect(decode(encoded)).toEqual([
					fc(seed.repeat(length), seed.repeat(length)),
				]);
			}
		}
	});

	it("drops malformed zgs1. tokens without throwing, with ONE aggregate warn per call", () => {
		const malformed = [
			"zgs1.fc", // no fields
			"zgs1.fc.YQ", // missing value
			"zgs1.fc..Yg", // fc without an id
			"zgs1.fc.YQ.", // empty value
			"zgs1.fin.YQ.Yg", // fin carrying a key
			"zgs1.bogus..Yg", // unknown slot
			"zgs1.fc.YQ.***", // not base64url
			"zgs1.fc.YQ.Yg=", // padded
			"zgs1.fc.YQ.Yg.extra", // four fields
			"zgs1.fc.a.Yg", // id is not decodable base64url
			"zgs1.fc.YQ.Y", // value is not decodable base64url
		];
		for (const token of malformed) {
			// ONE decode call per token: the property under test is one warn per call.
			warnCalls = [];
			let decoded: unknown = "decode did not run";
			expect(() => {
				decoded = decode(token);
			}).not.toThrow();
			expect(decoded).toEqual([]);
			expect(warnCalls).toHaveLength(1);
			expect(warnCalls[0][0]).toBe(
				"[format-converter] dropped unusable thought signature tokens",
			);
			expect(warnCalls[0][1]).toEqual({ count: 1 });
		}
		// A valid sibling survives among the malformed ones, still ONE warn.
		warnCalls = [];
		expect(decode([encode([fc("a", "b")]), ...malformed].join(";"))).toEqual([
			fc("a", "b"),
		]);
		expect(warnCalls).toHaveLength(1);
		expect(warnCalls[0][0]).toBe(
			"[format-converter] dropped unusable thought signature tokens",
		);
		expect(warnCalls[0][1]).toEqual({ count: malformed.length });
	});

	it("ignores a genuine (non-prefixed) signature silently — no tokens, no warn", () => {
		const genuine =
			"ErUBCkYIBxgCKkCSt7o3AhIM1g8OJhCj1Ao4BY0kAdCLkOoV1Q2aFhvlDPkFLVOMkBRMVBMCBtCkYwEiIKG3D6C7y5EwSGIAoEAEYICGICGAI";
		expect(decode(genuine)).toEqual([]);
		expect(decode(`${genuine};${genuine}`)).toEqual([]);
		expect(decode(`;${genuine};;`)).toEqual([]);
		expect(warnCalls).toEqual([]);
	});

	it("treats a non-string or empty carrier as empty", () => {
		for (const value of [undefined, null, "", 0, 42, {}, [], fc("a", "b")]) {
			expect(decode(value)).toEqual([]);
		}
		expect(warnCalls).toEqual([]);
	});

	it("ignores a token whose encoded length exceeds 65536 — its valid sibling survives", () => {
		// 49144 bytes → 65526 encoded chars + the 10-char `zgs1.fin..` = exactly 65536: accepted.
		const atLimit = fin("y".repeat(49144));
		expect(encode([atLimit]).length).toBe(65536);
		expect(decode(encode([atLimit]))).toEqual([atLimit]);
		// One more byte crosses the limit: dropped with the aggregate warn.
		const overLimit = fin("y".repeat(49145));
		expect(encode([overLimit]).length).toBe(65537);
		warnCalls = [];
		expect(decode(encode([fc("a", "b"), overLimit]))).toEqual([fc("a", "b")]);
		expect(warnCalls).toHaveLength(1);
	});

	it("ignores tokens beyond the 64th", () => {
		const tokens = Array.from({ length: 100 }, (_, index) =>
			fc(`id_${index}`, "v"),
		);
		expect(decode(encode(tokens))).toEqual(tokens.slice(0, 64));
		expect(warnCalls).toHaveLength(1);
		expect(warnCalls[0][1]).toEqual({ count: 36 });
	});

	it("bounds the scanned carrier: a multi-megabyte string costs one bounded pass", () => {
		// 64 tokens at the per-token limit (65536 chars each) still fit the scan
		// window — a real carrier never exceeds it. All 64 are accepted; the
		// valid 65th after them is beyond the token limit and ignored.
		const atLimit = fin("y".repeat(49144));
		const head = Array.from({ length: 64 }, () => atLimit);
		const huge = `${encode(head)};${encode([fc("late", "v")])}`;
		expect(huge.length).toBeGreaterThan(4_000_000);
		expect(decode(huge)).toEqual(head);
		// What lies beyond the window is never looked at: a junk prefix longer
		// than the window hides a perfectly valid token behind it.
		const junk = "x".repeat(4_500_000);
		expect(decode(`${junk};${encode([fc("late", "v")])}`)).toEqual([]);
		expect(decode(`${encode([fc("first", "v")])};${junk}`)).toEqual([
			fc("first", "v"),
		]);
	});

	it("readThoughtSignatureToken validates the stream chunk field shape", () => {
		expect(readThoughtSignatureToken({ slot: "fc", id: "a", value: "b" })).toEqual(
			fc("a", "b"),
		);
		expect(readThoughtSignatureToken({ slot: "fin", value: "b" })).toEqual(
			fin("b"),
		);
		for (const bad of [
			undefined,
			null,
			"zgs1.fc.YQ.Yg",
			42,
			[],
			{},
			{ slot: "fc", value: "b" },
			{ slot: "fc", id: "", value: "b" },
			{ slot: "fc", id: 7, value: "b" },
			{ slot: "fc", id: "a" },
			{ slot: "fc", id: "a", value: "" },
			{ slot: "fin" },
			{ slot: "fin", value: "" },
			{ slot: "fin", value: 1 },
			{ slot: "bogus", value: "b" },
		]) {
			expect(readThoughtSignatureToken(bad)).toBeNull();
		}
	});
});

// --- 2. collection: Gemini response → tokens ---

describe("collectGeminiThoughtSignatures", () => {
	it("geminiToolCallId: the upstream id when non-empty, else the generated call_<index>", () => {
		expect(geminiToolCallId("fc_7f3a", 3)).toBe("fc_7f3a");
		for (const missing of [undefined, null, "", 7, {}]) {
			expect(geminiToolCallId(missing, 3)).toBe("call_3");
		}
	});

	it("parallel calls with the signature only on the first part → exactly one fc token with the right id", () => {
		const body = {
			candidates: [
				candidate([
					{ text: "Let me check." },
					{ ...callPart("get_weather", { city: "Paris" }), thoughtSignature: SIG_A },
					callPart("get_time"),
				]),
			],
		};
		expect(collect(body)).toEqual([fc("call_0", SIG_A)]);
	});

	it("keys fc by the upstream functionCall.id, else by the generated call_<n>", () => {
		expect(
			collect({
				candidates: [
					candidate([
						callPart("f", {}, { id: "fc_7f3a" }),
						{ ...callPart("g"), thoughtSignature: SIG_A },
					]),
				],
			}),
		).toEqual([fc("call_1", SIG_A)]);
		expect(
			collect({
				candidates: [
					candidate([{ ...callPart("f", {}, { id: "fc_7f3a" }), thoughtSignature: SIG_A }]),
				],
			}),
		).toEqual([fc("fc_7f3a", SIG_A)]);
	});

	it("counts the index over functionCall parts only — text and thought parts before do not shift it", () => {
		const body = {
			candidates: [
				candidate([
					{ text: "thinking", thought: true },
					{ text: "" },
					{ text: "answer" },
					{ ...callPart("f"), thoughtSignature: SIG_A },
				]),
			],
		};
		expect(collect(body)).toEqual([fc("call_0", SIG_A)]);
	});

	it("a call the response converter drops (nameless / malformed) consumes its index but yields no token", () => {
		const dropped = [
			{ functionCall: { args: {} }, thoughtSignature: SIG_A },
			{ functionCall: { name: "", args: {} }, thoughtSignature: SIG_A },
			{ functionCall: { name: 7, args: {} }, thoughtSignature: SIG_A },
			{ functionCall: "not_an_object", thoughtSignature: SIG_A },
			{ functionCall: [], thoughtSignature: SIG_A },
		];
		for (const part of dropped) {
			expect(collect({ candidates: [candidate([part])] })).toEqual([]);
			// Not a fin either: a function-call signature never lands on another part.
			expect(collect({ candidates: [candidate([{ text: "x" }, part])] })).toEqual([]);
		}
		expect(
			collect({
				candidates: [
					candidate([dropped[0], { ...callPart("f"), thoughtSignature: SIG_B }]),
				],
			}),
		).toEqual([fc("call_1", SIG_B)]);
	});

	it("a signed part of an unmapped kind (no text, no usable call) is a fin too", () => {
		// "Any other part with a signature": the response converter keeps such a
		// part as an empty text part, so the stream emits it as a field-only chunk.
		const unmapped = [
			{ thoughtSignature: SIG_A },
			{ functionCall: null, thoughtSignature: SIG_A },
			{
				inlineData: { mimeType: "image/png", data: "AA==" },
				thoughtSignature: SIG_A,
			},
			{ text: 7, thoughtSignature: SIG_A },
		];
		for (const part of unmapped) {
			expect(collect({ candidates: [candidate([part])] })).toEqual([fin(SIG_A)]);
		}
		expect(
			collect({
				candidates: [candidate([unmapped[0], { text: "x" }, unmapped[2]])],
			}),
		).toEqual([fin(SIG_A)]);
	});

	it("a signature on the last part → fin", () => {
		const body = {
			candidates: [
				candidate([{ text: "Hello" }, { text: " world", thoughtSignature: SIG_A }]),
			],
		};
		expect(collect(body)).toEqual([fin(SIG_A)]);
	});

	it("an empty-text part with a signature → fin", () => {
		const body = {
			candidates: [
				candidate([
					{ text: "Hello" },
					{ text: "", thoughtSignature: SIG_A },
				], { finishReason: "STOP" }),
			],
		};
		expect(collect(body)).toEqual([fin(SIG_A)]);
	});

	it("a thought part with a signature → fin", () => {
		const body = {
			candidates: [
				candidate([
					{ text: "reasoning…", thought: true, thoughtSignature: SIG_A },
					{ text: "Hello" },
				]),
			],
		};
		expect(collect(body)).toEqual([fin(SIG_A)]);
	});

	it("several signed parts without a call → the last one wins", () => {
		const body = {
			candidates: [
				candidate([
					{ text: "a", thought: true, thoughtSignature: SIG_A },
					{ text: "b", thoughtSignature: SIG_B },
					{ text: "c" },
				]),
			],
		};
		expect(collect(body)).toEqual([fin(SIG_B)]);
	});

	it("emits fc tokens first (in part order), then the single fin", () => {
		const body = {
			candidates: [
				candidate([
					{ text: "", thoughtSignature: SIG_A },
					{ ...callPart("f"), thoughtSignature: SIG_B },
					callPart("g"),
					{ text: "tail", thoughtSignature: "SIG-C" },
				]),
			],
		};
		expect(collect(body)).toEqual([fc("call_0", SIG_B), fin("SIG-C")]);
	});

	it("no candidates / a malformed body → [] without throwing", () => {
		const bodies: unknown[] = [
			undefined,
			null,
			42,
			"x",
			[],
			{},
			{ candidates: "x" },
			{ candidates: [] },
			{ candidates: [null] },
			{ candidates: [42] },
			{ candidates: [{ content: null }] },
			{ candidates: [{ content: "x" }] },
			{ candidates: [{ content: { parts: "x" } }] },
			{ candidates: [{ content: { parts: null } }] },
			{
				candidates: [
					{
						content: {
							parts: [null, 42, "s", { text: 1, thoughtSignature: 5 }, { functionCall: { name: "f" }, thoughtSignature: true }],
						},
					},
				],
			},
		];
		for (const body of bodies) {
			expect(() => collect(body)).not.toThrow();
			expect(collect(body)).toEqual([]);
		}
		// Only candidates[0] is read.
		expect(collect({ candidates: [], other: candidate([{ text: "", thoughtSignature: SIG_A }]) })).toEqual([]);
		expect(warnCalls).toEqual([]);
	});

	it("never mutates the body", () => {
		const body = {
			candidates: [
				candidate([
					{ text: "", thoughtSignature: SIG_A },
					{ ...callPart("f"), thoughtSignature: SIG_B },
				]),
			],
		};
		const before = clone(body);
		collect(body);
		expect(body).toEqual(before);
	});
});

// --- 3. request side: apply + dummy fallback (module level) ---

describe("applyThoughtSignatures", () => {
	const setup = () => {
		const parts: Out[] = [
			{ text: "Let me check." },
			callPart("get_weather"),
			callPart("get_time"),
		];
		const byId = new Map<string, Out>([
			["call_0", parts[1]],
			["call_1", parts[2]],
		]);
		return { parts, byId };
	};

	it("lands fc on the functionCall part with the same tool call id; an unknown id is dropped", () => {
		const { parts, byId } = setup();
		expect(applyThoughtSignatures(parts, byId, [fc("call_1", SIG_B)])).toBe(1);
		expect(parts).toEqual([
			{ text: "Let me check." },
			callPart("get_weather"),
			{ ...callPart("get_time"), thoughtSignature: SIG_B },
		]);
		const { parts: parts2, byId: byId2 } = setup();
		expect(applyThoughtSignatures(parts2, byId2, [fc("nope", SIG_A)])).toBe(0);
		expect(parts2).toEqual([
			{ text: "Let me check." },
			callPart("get_weather"),
			callPart("get_time"),
		]);
	});

	it("lands fin on the LAST unsigned part, whatever its kind; all signed → dropped", () => {
		const { parts, byId } = setup();
		expect(applyThoughtSignatures(parts, byId, [fin(SIG_A)])).toBe(1);
		// The last part is the second call of a parallel pair — kind notwithstanding.
		expect(parts[2]).toEqual({ ...callPart("get_time"), thoughtSignature: SIG_A });
		// fc tokens are applied first; fin then takes the last UNSIGNED part —
		// here the text, because both calls are signed already.
		const { parts: parts2, byId: byId2 } = setup();
		expect(
			applyThoughtSignatures(parts2, byId2, [
				fc("call_0", SIG_A),
				fc("call_1", SIG_B),
				fin("SIG-C"),
			]),
		).toBe(3);
		expect(parts2).toEqual([
			{ text: "Let me check.", thoughtSignature: "SIG-C" },
			{ ...callPart("get_weather"), thoughtSignature: SIG_A },
			{ ...callPart("get_time"), thoughtSignature: SIG_B },
		]);
		// All signed → the fin token is dropped.
		const { parts: parts3, byId: byId3 } = setup();
		parts3[0].thoughtSignature = "REAL";
		expect(
			applyThoughtSignatures(parts3, byId3, [
				fc("call_0", SIG_A),
				fc("call_1", SIG_B),
				fin("SIG-C"),
			]),
		).toBe(2);
		expect(parts3).toEqual([
			{ text: "Let me check.", thoughtSignature: "REAL" },
			{ ...callPart("get_weather"), thoughtSignature: SIG_A },
			{ ...callPart("get_time"), thoughtSignature: SIG_B },
		]);
	});

	it("never overwrites: a repeated fc id keeps the first value; only the last fin counts", () => {
		const { parts, byId } = setup();
		const applied = applyThoughtSignatures(parts, byId, [
			fc("call_0", SIG_A),
			fc("call_0", "LATER"),
			fin("EARLIER"),
			fin("LATER-FIN"),
		]);
		expect(applied).toBe(2);
		expect(parts[1].thoughtSignature).toBe(SIG_A);
		expect(parts[2].thoughtSignature).toBe("LATER-FIN");
	});

	it("takes garbage without throwing and applies nothing", () => {
		const { parts, byId } = setup();
		for (const tokens of [null, undefined, "x", 42, {}, [null, 42, "s", {}, fc("", "v"), fin("")]]) {
			expect(() =>
				applyThoughtSignatures(parts, byId, tokens as Token[]),
			).not.toThrow();
			expect(
				applyThoughtSignatures(parts, byId, tokens as Token[]),
			).toBe(0);
		}
		expect(parts.every((part) => part.thoughtSignature === undefined)).toBe(true);
	});
});

describe("injectDummyThoughtSignatures", () => {
	const model = (...parts: Out[]): Content => ({ role: "model", parts });
	const user = (...parts: Out[]): Content => ({ role: "user", parts });
	const fr = (name: string): Out => ({
		functionResponse: { name, response: { content: "ok" } },
	});
	const call = (name: string, extra: Out = {}): Out => ({
		functionCall: { name, args: {} },
		...extra,
	});

	it("no plain user content at all → every model content is the current turn", () => {
		const contents = [model(call("f")), user(fr("f")), model(call("g"), call("h"))];
		expect(injectDummyThoughtSignatures(contents)).toBe(2);
		expect(contents[0].parts[0].thoughtSignature).toBe(DUMMY);
		expect(contents[2].parts[0].thoughtSignature).toBe(DUMMY);
		expect(contents[2].parts[1].thoughtSignature).toBeUndefined();
	});

	it("a user content holding only functionResponse parts does not start a new turn", () => {
		const contents = [
			user({ text: "book a taxi" }),
			model(call("f")),
			user(fr("f")),
			model(call("g")),
		];
		expect(injectDummyThoughtSignatures(contents)).toBe(2);
	});

	it("a model content before the last plain user content (a historical turn) is never touched", () => {
		const contents = [
			model(call("old")),
			user({ text: "new question" }),
			model(call("f")),
			user(fr("f")),
			model(call("g")),
		];
		expect(injectDummyThoughtSignatures(contents)).toBe(2);
		expect(contents[0].parts[0].thoughtSignature).toBeUndefined();
		expect(contents[2].parts[0].thoughtSignature).toBe(DUMMY);
		expect(contents[4].parts[0].thoughtSignature).toBe(DUMMY);
	});

	it("the LAST plain user content decides — an earlier one does not", () => {
		const contents = [
			user({ text: "one" }),
			model(call("a")),
			user({ text: "two" }),
			model(call("b")),
		];
		expect(injectDummyThoughtSignatures(contents)).toBe(1);
		expect(contents[1].parts[0].thoughtSignature).toBeUndefined();
		expect(contents[3].parts[0].thoughtSignature).toBe(DUMMY);
	});

	it("only the first functionCall part of each current-turn model content gets it — the second call of a parallel pair does not", () => {
		const contents = [
			user({ text: "go" }),
			model({ text: "sure" }, call("a"), call("b")),
		];
		expect(injectDummyThoughtSignatures(contents)).toBe(1);
		expect(contents[1].parts).toEqual([
			{ text: "sure" },
			call("a", { thoughtSignature: DUMMY }),
			call("b"),
		]);
	});

	it("a real signature is never overwritten", () => {
		const contents = [
			user({ text: "go" }),
			model(call("a", { thoughtSignature: SIG_A }), call("b")),
		];
		expect(injectDummyThoughtSignatures(contents)).toBe(0);
		expect(contents[1].parts[0].thoughtSignature).toBe(SIG_A);
	});

	it("no function calls → nothing touched", () => {
		const contents = [
			user({ text: "go" }),
			model({ text: "plain answer" }),
			model({ text: "", thoughtSignature: SIG_A }),
		];
		expect(injectDummyThoughtSignatures(contents)).toBe(0);
		expect(contents[1].parts[0].thoughtSignature).toBeUndefined();
		expect(contents[2].parts[0].thoughtSignature).toBe(SIG_A);
	});

	it("takes garbage without throwing", () => {
		for (const contents of [
			null,
			undefined,
			"x",
			{},
			[null, 42, "s", {}, { role: "model" }, { role: "model", parts: "x" }, { role: "user", parts: [null] }],
			[{ role: "model", parts: [null, 42, call("f")] }],
		]) {
			expect(() =>
				injectDummyThoughtSignatures(contents as Content[]),
			).not.toThrow();
		}
		expect(injectDummyThoughtSignatures([{ role: "model", parts: [null, 42, call("f")] }])).toBe(1);
	});
});

// --- 4. request side wiring: openaiToGeminiRequest (chat inbound) ---

const userText = (content: unknown): Out => ({ role: "user", content });
const assistantText = (content: unknown): Out => ({ role: "assistant", content });

function toolCallMsg(
	id: string | undefined,
	name: string,
	args: Out = {},
): Out {
	return {
		id,
		type: "function",
		function: { name, arguments: JSON.stringify(args) },
	};
}

const assistantWithCalls = (...calls: Out[]): Out => ({
	role: "assistant",
	content: null,
	tool_calls: calls,
});

const toolResultMsg = (toolCallId: unknown, content: unknown): Out => ({
	role: "tool",
	tool_call_id: toolCallId,
	content,
});

/** An assistant message carrying an internal carrier of these tokens. */
const withCarrier = (message: Out, ...tokens: Token[]): Out => ({
	...message,
	thought_signature: encode(tokens),
});

const functionResponse = (name: string, content: string, extra: Out = {}): Out => ({
	functionResponse: { name, response: { content }, ...extra },
});

describe("openaiToGeminiRequest — id replay needs a signature carrier (design D5, tightened)", () => {
	const upstreamIds = ["toolu_01ABC", "fc_7f3a", "call_abc1", "call_1x", "Call_1", "call_"];

	it("a carrier + a non-gateway id → functionCall.id and functionResponse.id are both written", () => {
		for (const id of upstreamIds) {
			const contents = contentsOf(
				convert({
					messages: [
						withCarrier(assistantWithCalls(toolCallMsg(id, "f")), fc(id, SIG_A)),
						toolResultMsg(id, "42"),
					],
				}),
			);
			expect(contents[0].parts).toEqual([
				{ functionCall: { name: "f", args: {}, id }, thoughtSignature: SIG_A },
			]);
			expect(contents[1].parts).toEqual([functionResponse("f", "42", { id })]);
		}
		expect(warnCalls).toEqual([]);
	});

	it("no carrier → neither side gets an id, not even for toolu_… or OpenAI-style ids", () => {
		for (const id of upstreamIds) {
			const contents = contentsOf(
				convert({
					messages: [assistantWithCalls(toolCallMsg(id, "f")), toolResultMsg(id, "42")],
				}),
			);
			// no user content at all → the call is the current turn → dummy
			expect(contents[0].parts).toEqual([
				{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
			]);
			expect(contents[1].parts).toEqual([functionResponse("f", "42")]);
		}
	});

	it("a gateway-generated call_<n> id is never written — carrier or not — while its signature still lands", () => {
		for (const id of ["call_0", "call_17", "call_000"]) {
			const contents = contentsOf(
				convert({
					messages: [
						withCarrier(assistantWithCalls(toolCallMsg(id, "f")), fc(id, SIG_A)),
						toolResultMsg(id, "42"),
					],
				}),
			);
			expect(contents[0].parts).toEqual([
				{ functionCall: { name: "f", args: {} }, thoughtSignature: SIG_A },
			]);
			expect(contents[1].parts).toEqual([functionResponse("f", "42")]);
		}
	});

	it("any ONE valid token unlocks the ids: an fc token matching no call is dropped, the ids are still written", () => {
		const contents = contentsOf(
			convert({
				messages: [
					withCarrier(assistantWithCalls(toolCallMsg("toolu_a", "f")), fc("nope", SIG_A)),
					toolResultMsg("toolu_a", "42"),
				],
			}),
		);
		// nothing landed → the current-turn dummy fills the gap
		expect(contents[0].parts).toEqual([
			{ functionCall: { name: "f", args: {}, id: "toolu_a" }, thoughtSignature: DUMMY },
		]);
		expect(contents[1].parts).toEqual([functionResponse("f", "42", { id: "toolu_a" })]);
	});

	it("a fin-only carrier unlocks the ids too; fin takes the LAST unsigned part — here the call after the text", () => {
		const contents = contentsOf(
			convert({
				messages: [
					withCarrier(
						{ ...assistantWithCalls(toolCallMsg("toolu_a", "f")), content: "sure" },
						fin(SIG_B),
					),
					toolResultMsg("toolu_a", "42"),
				],
			}),
		);
		expect(contents[0].parts).toEqual([
			{ text: "sure" },
			{ functionCall: { name: "f", args: {}, id: "toolu_a" }, thoughtSignature: SIG_B },
		]);
		expect(contents[1].parts).toEqual([functionResponse("f", "42", { id: "toolu_a" })]);
	});

	it("a garbage or genuine signature unlocks nothing: no signatures, no ids", () => {
		for (const carrier of [
			"ErUBCkYIBxgCKkCSt7o3AhIM1g8OJhCj1Ao4BY0kAdCLkOoV1Q2aFhvlDPkFLVOMkBRMVBMCBtCkYwEiIKG3D6C7y5EwSGIAoEAEYICGICGAI",
			"not ours at all",
			";;;",
			"zgs1.fc.YQ", // malformed: dropped
			"zgs1.fin.YQ.Yg",
		]) {
			const contents = contentsOf(
				convert({
					messages: [
						{ ...assistantWithCalls(toolCallMsg("toolu_a", "f")), thought_signature: carrier },
						toolResultMsg("toolu_a", "42"),
					],
				}),
			);
			expect(contents[0].parts).toEqual([
				{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
			]);
			expect(contents[1].parts).toEqual([functionResponse("f", "42")]);
		}
	});

	it("fc lands on the call with the same id whatever the order; fin takes the last unsigned part", () => {
		const contents = contentsOf(
			convert({
				messages: [
					withCarrier(
						{
							role: "assistant",
							content: "checking",
							tool_calls: [toolCallMsg("id_a", "f"), toolCallMsg("id_b", "g")],
						},
						fin("FIN"),
						fc("id_b", SIG_B),
						fc("id_a", SIG_A),
					),
					toolResultMsg("id_a", "1"),
					toolResultMsg("id_b", "2"),
				],
			}),
		);
		// text + 2 calls: both calls signed by fc, so fin goes to the text part
		expect(contents[0].parts).toEqual([
			{ text: "checking", thoughtSignature: "FIN" },
			{ functionCall: { name: "f", args: {}, id: "id_a" }, thoughtSignature: SIG_A },
			{ functionCall: { name: "g", args: {}, id: "id_b" }, thoughtSignature: SIG_B },
		]);
		// responses keep tool_calls order
		expect(contents[1].parts).toEqual([
			functionResponse("f", "1", { id: "id_a" }),
			functionResponse("g", "2", { id: "id_b" }),
		]);
	});

	it("never mutates the input and the carrier never leaks into the Gemini body", () => {
		const body = {
			messages: [
				userText("go"),
				withCarrier(assistantWithCalls(toolCallMsg("toolu_a", "f")), fc("toolu_a", SIG_A)),
				toolResultMsg("toolu_a", "42"),
			],
		};
		const before = clone(body);
		const out = convert(body);
		expect(body).toEqual(before);
		expect(JSON.stringify(out)).not.toContain("thought_signature");
		expect(JSON.stringify(out)).not.toContain("zgs1.");
	});
});

describe("openaiToGeminiRequest — dummy fallback (chat inbound, design D13)", () => {
	it("the first unsigned functionCall part of each current-turn model content gets the dummy — the second call of a parallel pair does not", () => {
		const contents = contentsOf(
			convert({
				messages: [
					userText("go"),
					assistantWithCalls(toolCallMsg("a", "f"), toolCallMsg("b", "g")),
					toolResultMsg("a", "1"),
					toolResultMsg("b", "2"),
					assistantText("done"),
				],
			}),
		);
		expect(contents[1].parts).toEqual([
			{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
			{ functionCall: { name: "g", args: {} } },
		]);
		// text-only model content: nothing to sign
		expect(contents[3]).toEqual({ role: "model", parts: [{ text: "done" }] });
	});

	it("a model content before the last plain user content (a historical turn) is never touched", () => {
		const contents = contentsOf(
			convert({
				messages: [
					userText("first question"),
					assistantWithCalls(toolCallMsg("old", "f")),
					toolResultMsg("old", "1"),
					assistantText("answered"),
					userText("second question"),
					assistantWithCalls(toolCallMsg("new", "g")),
					toolResultMsg("new", "2"),
				],
			}),
		);
		//   contents: 0 user | 1 model(old) | 2 user(res) | 3 model(answered)
		//             4 user("second question") | 5 model(new) | 6 user(res)
		expect(contents[1].parts).toEqual([{ functionCall: { name: "f", args: {} } }]);
		expect(contents[5].parts).toEqual([
			{ functionCall: { name: "g", args: {} }, thoughtSignature: DUMMY },
		]);
	});

	it("a user content holding only functionResponse parts does not start a new turn", () => {
		const contents = contentsOf(
			convert({
				messages: [
					userText("go"),
					assistantWithCalls(toolCallMsg("a", "f")),
					toolResultMsg("a", "1"),
					assistantWithCalls(toolCallMsg("b", "g")),
					toolResultMsg("b", "2"),
					assistantWithCalls(toolCallMsg("c", "h")),
					toolResultMsg("c", "3"),
				],
			}),
		);
		expect(contents.map((content) => content.role)).toEqual([
			"user",
			"model",
			"user",
			"model",
			"user",
			"model",
			"user",
		]);
		// three steps, one turn: each first (and only) call is signed
		for (const index of [1, 3, 5]) {
			expect(contents[index].parts[0].thoughtSignature).toBe(DUMMY);
		}
	});

	it("no plain user content at all → every model content is the current turn", () => {
		const contents = contentsOf(
			convert({
				messages: [
					assistantWithCalls(toolCallMsg("a", "f")),
					toolResultMsg("a", "1"),
					assistantWithCalls(toolCallMsg("b", "g")),
					toolResultMsg("b", "2"),
				],
			}),
		);
		expect(contents[0].parts[0].thoughtSignature).toBe(DUMMY);
		expect(contents[2].parts[0].thoughtSignature).toBe(DUMMY);
	});

	it("a real signature is never overwritten, and it covers its own model content only", () => {
		// gateway-style ids keep the id rule out of this test's way
		const contents = contentsOf(
			convert({
				messages: [
					userText("go"),
					withCarrier(
						assistantWithCalls(toolCallMsg("call_0", "f"), toolCallMsg("call_1", "g")),
						fc("call_0", SIG_A),
					),
					toolResultMsg("call_0", "1"),
					toolResultMsg("call_1", "2"),
					assistantWithCalls(toolCallMsg("call_2", "h")),
					toolResultMsg("call_2", "3"),
				],
			}),
		);
		expect(contents[1].parts).toEqual([
			{ functionCall: { name: "f", args: {} }, thoughtSignature: SIG_A },
			{ functionCall: { name: "g", args: {} } },
		]);
		// the next step of the same turn has nothing: dummy
		expect(contents[3].parts).toEqual([
			{ functionCall: { name: "h", args: {} }, thoughtSignature: DUMMY },
		]);
	});

	it("no function calls → nothing touched anywhere", () => {
		const out = convert({
			messages: [
				assistantText("first"),
				userText("go"),
				assistantText("plain answer"),
				{ role: "assistant", content: [{ type: "text", text: "parts" }] },
				assistantText(""),
			],
		});
		expect(JSON.stringify(out)).not.toContain(DUMMY);
		expect(contentsOf(out)).toEqual([
			{ role: "model", parts: [{ text: "first" }] },
			{ role: "user", parts: [{ text: "go" }] },
			{ role: "model", parts: [{ text: "plain answer" }] },
			{ role: "model", parts: [{ text: "parts" }] },
		]);
	});

	it("a user turn mixing text and tool results: the text follows the functionResponse content, so the calls before it are history", () => {
		// the chat hub emits an anthropic user turn's text BEFORE its tool_result
		// messages; the converter holds that text back until the functionResponse
		// content is emitted. For the turn rule that order is what the upstream
		// sees: [model calls][functionResponses][user text] — the calls sit before
		// the last standard user message and are not validated.
		const contents = contentsOf(
			convert({
				messages: [
					userText("go"),
					assistantWithCalls(toolCallMsg("a", "f")),
					userText("thanks"),
					toolResultMsg("a", "1"),
					assistantWithCalls(toolCallMsg("b", "g")),
				],
			}),
		);
		expect(contents.map((content) => content.role)).toEqual([
			"user",
			"model",
			"user",
			"user",
			"model",
		]);
		expect(contents[1].parts[0].thoughtSignature).toBeUndefined();
		expect(contents[4].parts[0].thoughtSignature).toBe(DUMMY);
	});
});

// --- 5. response side (non-stream): geminiToAnthropicResponse ---

const GEMINI_USAGE = {
	promptTokenCount: 12,
	toolUsePromptTokenCount: 3,
	candidatesTokenCount: 9,
	thoughtsTokenCount: 4,
	totalTokenCount: 28,
	cachedContentTokenCount: 6,
};

/** A function-call step: thought + text + two parallel calls, signature on the FIRST call only. */
const FC_RESPONSE: Out = {
	candidates: [
		candidate(
			[
				{ text: "Let me check.", thought: true },
				{ text: "Checking the weather." },
				{ ...callPart("get_weather", { city: "Paris" }), thoughtSignature: SIG_A },
				callPart("get_time"),
			],
			{ finishReason: "STOP" },
		),
	],
	usageMetadata: GEMINI_USAGE,
	modelVersion: "gemini-test",
};

/** A step without a function call: the signature rides the last (empty) part. */
const TEXT_RESPONSE: Out = {
	candidates: [
		candidate(
			[
				{ text: "Thinking…", thought: true },
				{ text: "Hello" },
				{ text: "", thoughtSignature: SIG_B },
			],
			{ finishReason: "STOP" },
		),
	],
	usageMetadata: GEMINI_USAGE,
	modelVersion: "gemini-test",
};

/** The same response with every `thoughtSignature` removed (deep). */
function withoutSignatures(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(withoutSignatures);
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Out)
				.filter(([key]) => key !== "thoughtSignature")
				.map(([key, inner]) => [key, withoutSignatures(inner)]),
		);
	}
	return value;
}

describe("geminiToAnthropicResponse — the carrier thinking block (non-stream)", () => {
	it("a functionCall signature → ONE leading thinking block carrying the fc token; everything else is the hub's output", () => {
		const out = geminiToAnthropicResponse(FC_RESPONSE);
		expect(out.content).toEqual([
			{ type: "thinking", thinking: "Let me check.", signature: expect.any(String) },
			{ type: "text", text: "Checking the weather." },
			{ type: "tool_use", id: "call_0", name: "get_weather", input: { city: "Paris" } },
			{ type: "tool_use", id: "call_1", name: "get_time", input: {} },
		]);
		expectCarrier(out.content[0], [fc("call_0", SIG_A)]);
		expect(out.type).toBe("message");
		expect(out.role).toBe("assistant");
		expect(out.model).toBe("gemini-test");
		expect(out.stop_reason).toBe("tool_use");
		// prompt 12 + tool-use 3; completion candidates 9 + thoughts 4. Design D11:
		// the 6 cached prompt tokens are reported apart, Anthropic-style (was
		// `{ input_tokens: 15, output_tokens: 13 }` — the cached read was lost)
		expect(out.usage).toEqual({
			input_tokens: 9,
			cache_read_input_tokens: 6,
			output_tokens: 13,
		});
	});

	it("the last-part signature → a fin token", () => {
		const out = geminiToAnthropicResponse(TEXT_RESPONSE);
		expect(out.content).toEqual([
			{ type: "thinking", thinking: "Thinking…", signature: expect.any(String) },
			{ type: "text", text: "Hello" },
		]);
		expectCarrier(out.content[0], [fin(SIG_B)]);
		expect(out.stop_reason).toBe("end_turn");
	});

	it("no thought parts → the block's thinking text is empty, the signature still there", () => {
		const out = geminiToAnthropicResponse({
			candidates: [candidate([{ ...callPart("f"), thoughtSignature: SIG_A }])],
		});
		expect(out.content).toEqual([
			{ type: "thinking", thinking: "", signature: expect.any(String) },
			{ type: "tool_use", id: "call_0", name: "f", input: {} },
		]);
		expectCarrier(out.content[0], [fc("call_0", SIG_A)]);
	});

	it("an upstream functionCall.id is the tool_use id the carrier is keyed by", () => {
		const out = geminiToAnthropicResponse({
			candidates: [
				candidate([
					{ ...callPart("f", {}, { id: "fc_7f3a" }), thoughtSignature: SIG_A },
				]),
			],
		});
		expect(out.content[1]).toEqual({
			type: "tool_use",
			id: "fc_7f3a",
			name: "f",
			input: {},
		});
		expectCarrier(out.content[0], [fc("fc_7f3a", SIG_A)]);
	});

	it("no signature anywhere → the hub's output untouched: no thinking block at all", () => {
		for (const source of [FC_RESPONSE, TEXT_RESPONSE]) {
			const body = withoutSignatures(source);
			const out = geminiToAnthropicResponse(body as Out);
			const hub = openaiToAnthropicResponse(geminiToOpenaiResponse(body as Out));
			// Everything but `usage` is the hub's output. `usage` is the ONE
			// deliberate difference and it is not about signatures: design D11
			// splits the cached read out of the prompt total (GEMINI_USAGE caches
			// 6 of the 15 prompt tokens) — with or without a signature.
			const { usage: outUsage, ...outRest } = out;
			const { usage: hubUsage, ...hubRest } = hub;
			expect({ ...outRest, id: "x" }).toEqual({ ...hubRest, id: "x" });
			expect(hubUsage).toEqual({ input_tokens: 15, output_tokens: 13 });
			expect(outUsage).toEqual({
				input_tokens: 9,
				cache_read_input_tokens: 6,
				output_tokens: 13,
			});
			expect(JSON.stringify(out)).not.toContain("thinking");
			expect(JSON.stringify(out)).not.toContain("signature");
		}
	});

	it("no cached read reported → usage is the hub's too, byte for byte (D11 only splits what exists)", () => {
		const body = {
			...withoutSignatures(FC_RESPONSE),
			// GEMINI_USAGE without its cachedContentTokenCount
			usageMetadata: {
				promptTokenCount: 12,
				toolUsePromptTokenCount: 3,
				candidatesTokenCount: 9,
				thoughtsTokenCount: 4,
				totalTokenCount: 28,
			},
		} as Out;
		const out = geminiToAnthropicResponse(body);
		const hub = openaiToAnthropicResponse(geminiToOpenaiResponse(body));
		expect({ ...out, id: "x" }).toEqual({ ...hub, id: "x" });
		expect(out.usage).toEqual({ input_tokens: 15, output_tokens: 13 });
	});

	it("the raw signature never rides anywhere but inside the carrier", () => {
		const serialized = JSON.stringify(geminiToAnthropicResponse(FC_RESPONSE));
		expect(serialized).toContain("zgs1.");
		expect(serialized).not.toContain(SIG_A);
	});

	it("never mutates the body", () => {
		for (const body of [FC_RESPONSE, TEXT_RESPONSE]) {
			const before = clone(body);
			geminiToAnthropicResponse(body);
			expect(body).toEqual(before);
		}
	});
});

// --- 6. request side (anthropic inbound): anthropicToGeminiRequest ---

const toolResult = (toolUseId: string, content: string): Out => ({
	type: "tool_result",
	tool_use_id: toolUseId,
	content,
});

const toolUse = (id: string, name: string, input: Out = {}): Out => ({
	type: "tool_use",
	id,
	name,
	input,
});

const thinking = (signature: unknown, text = "reasoning…"): Out => ({
	type: "thinking",
	thinking: text,
	signature,
});

/** An anthropic request whose assistant message is the given content blocks. */
function anthropicRequest(assistantContent: Out[], userBefore: unknown = "Weather in Paris?"): Out {
	return {
		model: "gemini-test",
		max_tokens: 1024,
		system: "You are terse.",
		messages: [
			{ role: "user", content: userBefore },
			{ role: "assistant", content: assistantContent },
			{
				role: "user",
				content: [toolResult("call_0", "15C"), toolResult("call_1", "12:00")],
			},
		],
	};
}

/** The assistant content an anthropic client echoes back for FC_RESPONSE. */
function echoedFcContent(): Out[] {
	return geminiToAnthropicResponse(FC_RESPONSE).content as Out[];
}

describe("anthropicToGeminiRequest — carriers through the two hops", () => {
	it("non-stream round trip: the replayed functionCall part's thoughtSignature equals the upstream raw value", () => {
		const gemini = anthropicToGeminiRequest(anthropicRequest(echoedFcContent()));
		expect(gemini.systemInstruction).toEqual({ parts: [{ text: "You are terse." }] });
		expect(gemini.generationConfig).toEqual({ maxOutputTokens: 1024 });
		expect(contentsOf(gemini)).toEqual([
			{ role: "user", parts: [{ text: "Weather in Paris?" }] },
			{
				role: "model",
				parts: [
					// the thinking block is not replayed as text
					{ text: "Checking the weather." },
					{
						functionCall: { name: "get_weather", args: { city: "Paris" } },
						thoughtSignature: SIG_A,
					},
					// the second call of the pair: no signature, and no dummy either —
					// the first functionCall part of the content is signed
					{ functionCall: { name: "get_time", args: {} } },
				],
			},
			{
				role: "user",
				parts: [
					{ functionResponse: { name: "get_weather", response: { content: "15C" } } },
					{ functionResponse: { name: "get_time", response: { content: "12:00" } } },
				],
			},
		]);
		expect(warnCalls).toEqual([]);
	});

	it("the client reorders the tool_use blocks → the signature still lands on the call with the same id", () => {
		const [carrierBlock, textBlock, weatherCall, timeCall] = echoedFcContent();
		const gemini = anthropicToGeminiRequest(
			anthropicRequest([carrierBlock, timeCall, textBlock, weatherCall]),
		);
		// The signature follows the id, not the position: get_weather keeps it
		// although it is now the second call. get_time became the FIRST
		// functionCall part of the step and has no signature of its own, so the
		// current-turn dummy covers it — the upstream validates exactly that
		// first call, with or without the client's reordering.
		expect(contentsOf(gemini)[1].parts).toEqual([
			{ text: "Checking the weather." },
			{ functionCall: { name: "get_time", args: {} }, thoughtSignature: DUMMY },
			{
				functionCall: { name: "get_weather", args: { city: "Paris" } },
				thoughtSignature: SIG_A,
			},
		]);
		// the carrier block may sit anywhere in the content
		const moved = anthropicToGeminiRequest(
			anthropicRequest([textBlock, weatherCall, timeCall, carrierBlock]),
		);
		expect(contentsOf(moved)[1].parts).toEqual([
			{ text: "Checking the weather." },
			{
				functionCall: { name: "get_weather", args: { city: "Paris" } },
				thoughtSignature: SIG_A,
			},
			{ functionCall: { name: "get_time", args: {} } },
		]);
	});

	it("an upstream functionCall.id round-trips: written to functionCall.id and functionResponse.id", () => {
		const response = {
			candidates: [
				candidate([
					{ text: "", thoughtSignature: SIG_A },
					{ ...callPart("f", {}, { id: "fc_7f3a" }), thoughtSignature: SIG_B },
				], { finishReason: "STOP" }),
			],
		};
		const echoed = geminiToAnthropicResponse(response).content as Out[];
		const gemini = anthropicToGeminiRequest({
			model: "gemini-test",
			max_tokens: 10,
			messages: [
				{ role: "user", content: "go" },
				{ role: "assistant", content: echoed },
				{ role: "user", content: [toolResult("fc_7f3a", "42")] },
			],
		});
		const contents = contentsOf(gemini);
		expect(contents[1].parts).toEqual([
			{ functionCall: { name: "f", args: {}, id: "fc_7f3a" }, thoughtSignature: SIG_B },
		]);
		expect(contents[2].parts).toEqual([
			{ functionResponse: { name: "f", response: { content: "42" }, id: "fc_7f3a" } },
		]);
	});

	it("fin round trip: lands on the (only) text part of the rebuilt model content", () => {
		const echoed = geminiToAnthropicResponse(TEXT_RESPONSE).content as Out[];
		const gemini = anthropicToGeminiRequest({
			model: "gemini-test",
			max_tokens: 10,
			messages: [
				{ role: "user", content: "Hi" },
				{ role: "assistant", content: echoed },
				{ role: "user", content: "Again?" },
			],
		});
		expect(contentsOf(gemini)).toEqual([
			{ role: "user", parts: [{ text: "Hi" }] },
			{ role: "model", parts: [{ text: "Hello", thoughtSignature: SIG_B }] },
			{ role: "user", parts: [{ text: "Again?" }] },
		]);
	});

	it("an unknown id is dropped — and the current-turn dummy takes the unsigned call", () => {
		const [carrierBlock, textBlock, weatherCall, timeCall] = echoedFcContent();
		const gemini = anthropicToGeminiRequest(
			anthropicRequest([
				{ ...carrierBlock, signature: encode([fc("nope", SIG_A)]) },
				textBlock,
				weatherCall,
				timeCall,
			]),
		);
		expect(contentsOf(gemini)[1].parts).toEqual([
			{ text: "Checking the weather." },
			{ functionCall: { name: "get_weather", args: { city: "Paris" } }, thoughtSignature: DUMMY },
			{ functionCall: { name: "get_time", args: {} } },
		]);
	});

	it("a garbage `signature` yields no signatures and no written ids", () => {
		for (const garbage of [
			"ErUBCkYIBxgCKkCSt7o3AhIM1g8OJhCj1Ao4BY0kAdCLkOoV1Q2aFhvlDPkFLVOMkBRMVBMCBtCkYwEiIKG3D6C7y5EwSGIAoEAEYICGICGAI",
			"zgs1.fc.YQ",
			"",
		]) {
			const gemini = anthropicToGeminiRequest(
				anthropicRequest([
					{ ...thinking(garbage) },
					{ ...toolUse("toolu_a", "f") },
				], "go"),
			);
			const contents = contentsOf(gemini);
			expect(contents[1].parts).toEqual([
				{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
			]);
			expect(JSON.stringify(contents)).not.toContain('"id":"toolu_a"');
		}
	});

	it("collects the signatures of ALL thinking blocks wherever they sit, in block order", () => {
		const gemini = anthropicToGeminiRequest(
			anthropicRequest([
				{ type: "text", text: "checking" },
				thinking(encode([fc("call_0", SIG_A)])),
				toolUse("call_0", "get_weather"),
				thinking(encode([fc("call_1", SIG_B)])),
				toolUse("call_1", "get_time"),
			]),
		);
		expect(contentsOf(gemini)[1].parts).toEqual([
			{ text: "checking" },
			{ functionCall: { name: "get_weather", args: {} }, thoughtSignature: SIG_A },
			{ functionCall: { name: "get_time", args: {} }, thoughtSignature: SIG_B },
		]);
	});

	it("a non-string or empty signature, a redacted_thinking block, a string-content assistant contribute nothing", () => {
		const gemini = anthropicToGeminiRequest({
			model: "gemini-test",
			max_tokens: 10,
			messages: [
				{ role: "user", content: "go" },
				{ role: "assistant", content: "plain text" },
				{
					role: "assistant",
					content: [
						{ ...thinking(42) },
						{ ...thinking(null) },
						{ ...thinking("") },
						{ type: "redacted_thinking", data: "opaque" },
						{ type: "thinking", thinking: "no signature field" },
						toolUse("toolu_a", "f"),
					],
				},
				{ role: "user", content: [toolResult("toolu_a", "42")] },
			],
		});
		const contents = contentsOf(gemini);
		expect(contents.map((content) => content.role)).toEqual([
			"user",
			"model",
			"model",
			"user",
		]);
		expect(contents[2].parts).toEqual([
			{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
		]);
	});

	it("the carrier exists between the hops only and the request is never mutated", () => {
		const request = anthropicRequest(echoedFcContent());
		const before = clone(request);
		const gemini = anthropicToGeminiRequest(request);
		expect(request).toEqual(before);
		expect(JSON.stringify(gemini)).not.toContain("thought_signature");
		// a genuine signature passes through the hub unnoticed: same body as without it
		const withGenuine = anthropicRequest([
			thinking("genuine-signature"),
			...echoedFcContent().slice(1),
		]);
		const hub = openaiToGeminiRequest(anthropicToOpenaiRequest(withGenuine));
		expect(anthropicToGeminiRequest(withGenuine)).toEqual(hub);
	});
});

// --- createOpenaiToAnthropicStreamTransform: byte-identity baselines ---
//
// The three literals below are the transform's VERBATIM output, captured on the
// implementation before the D13 extension (randomUUID pinned to FIXED_UUID).
// Do not edit them: the extension is gated on the chunk field
// `thought_signature`, so a stream that never carries it must keep producing
// exactly these bytes.

const FIXED_UUID = "11111111-2222-4333-8444-555555555555";

function chatChunk(body: Out, extra: Out = {}): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-abc",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "test-model",
		...extra,
		...body,
	})}\n\n`;
}

const TOOL_CHUNKS: Out[] = [
	{
		choices: [
			{ index: 0, delta: { role: "assistant", content: "Let me " }, finish_reason: null },
		],
	},
	{ choices: [{ index: 0, delta: { content: "check." }, finish_reason: null }] },
	{
		choices: [
			{
				index: 0,
				delta: {
					tool_calls: [
						{ index: 0, id: "call_a", type: "function", function: { name: "get_time", arguments: "" } },
					],
				},
				finish_reason: null,
			},
		],
	},
	{
		choices: [
			{
				index: 0,
				delta: {
					tool_calls: [{ index: 0, function: { arguments: '{"city":"Paris"}' } }],
				},
				finish_reason: null,
			},
		],
	},
	{
		choices: [
			{
				index: 0,
				delta: {
					tool_calls: [
						{ index: 1, id: "call_b", type: "function", function: { name: "get_weather", arguments: "{}" } },
					],
				},
				finish_reason: null,
			},
		],
	},
];

const BASELINE_USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

const BASELINE_FINISH_CHUNK: Out = {
	choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
	usage: BASELINE_USAGE,
};

const BASELINE_TOOL_STREAM = TOOL_CHUNKS.map((body) => chatChunk(body)).join("");

/** (1) text, two tool_calls, a finish_reason chunk with usage, a `choices: []` usage chunk, [DONE]. */
const BASELINE_STREAM_FULL = `${BASELINE_TOOL_STREAM}${chatChunk(BASELINE_FINISH_CHUNK)}${chatChunk({ choices: [], usage: BASELINE_USAGE })}data: [DONE]\n\n`;

/** (2) the same stream truncated after the tool calls — no finish_reason, no [DONE] (flush path). */
const BASELINE_STREAM_TRUNCATED = BASELINE_TOOL_STREAM;

/** (3) the same stream as (1), every chunk carrying an extra top-level unknown field. */
const BASELINE_STREAM_UNKNOWN_FIELD = `${TOOL_CHUNKS.map((body) => chatChunk(body, { vendor_ext: { foo: 1 } })).join("")}${chatChunk(BASELINE_FINISH_CHUNK, { vendor_ext: { foo: 2 } })}data: [DONE]\n\n`;

const BASELINE_FULL =
	"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_11111111-2222-4333-8444-555555555555\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"test-model\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":0,\"output_tokens\":0}}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Let me \"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"check.\"}}\n\nevent: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_a\",\"name\":\"get_time\",\"input\":{}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"city\\\":\\\"Paris\\\"}\"}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_b\",\"name\":\"get_weather\",\"input\":{}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{}\"}}\n\nevent: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\nevent: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":2}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":5,\"input_tokens\":10}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";

const BASELINE_TRUNCATED =
	"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_11111111-2222-4333-8444-555555555555\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"test-model\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":0,\"output_tokens\":0}}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Let me \"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"check.\"}}\n\nevent: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_a\",\"name\":\"get_time\",\"input\":{}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"city\\\":\\\"Paris\\\"}\"}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_b\",\"name\":\"get_weather\",\"input\":{}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{}\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";

const BASELINE_UNKNOWN_FIELD =
	"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_11111111-2222-4333-8444-555555555555\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"test-model\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":0,\"output_tokens\":0}}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Let me \"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"check.\"}}\n\nevent: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_a\",\"name\":\"get_time\",\"input\":{}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"city\\\":\\\"Paris\\\"}\"}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_b\",\"name\":\"get_weather\",\"input\":{}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{}\"}}\n\nevent: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\nevent: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":2}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":5,\"input_tokens\":10}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";

describe("createOpenaiToAnthropicStreamTransform — byte identity without the thought_signature field", () => {
	beforeEach(() => {
		vi.spyOn(crypto, "randomUUID").mockReturnValue(FIXED_UUID);
	});

	it("(1) text + two tool_calls + finish chunk with usage + `choices: []` usage tail + [DONE]", async () => {
		const output = await runThrough(
			createOpenaiToAnthropicStreamTransform("fallback-model"),
			BASELINE_STREAM_FULL,
		);
		expect(output).toBe(BASELINE_FULL);
	});

	it("(2) truncated after the tool calls — no finish_reason, no [DONE] (flush path)", async () => {
		const output = await runThrough(
			createOpenaiToAnthropicStreamTransform("fallback-model"),
			BASELINE_STREAM_TRUNCATED,
		);
		expect(output).toBe(BASELINE_TRUNCATED);
	});

	it("(3) a stream carrying an extra top-level unknown field", async () => {
		const output = await runThrough(
			createOpenaiToAnthropicStreamTransform("fallback-model"),
			BASELINE_STREAM_UNKNOWN_FIELD,
		);
		expect(output).toBe(BASELINE_UNKNOWN_FIELD);
	});

	it("the three baselines hold byte for byte under arbitrary input splits too", async () => {
		for (const chunkSize of [1, 7, 64, 4096]) {
			expect(
				await runThrough(
					createOpenaiToAnthropicStreamTransform("fallback-model"),
					BASELINE_STREAM_FULL,
					chunkSize,
				),
			).toBe(BASELINE_FULL);
			expect(
				await runThrough(
					createOpenaiToAnthropicStreamTransform("fallback-model"),
					BASELINE_STREAM_TRUNCATED,
					chunkSize,
				),
			).toBe(BASELINE_TRUNCATED);
		}
	});

	it("the literals are real SSE, and (3) equals (1) — an unknown top-level field is ignored", () => {
		expect(eventsOf(BASELINE_FULL)).toEqual([
			"message_start",
			"content_block_start",
			"content_block_delta",
			"content_block_delta",
			"content_block_stop",
			"content_block_start",
			"content_block_delta",
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
			"content_block_stop",
			"message_delta",
			"message_stop",
		]);
		expect(eventsOf(BASELINE_TRUNCATED).slice(-1)).toEqual(["message_stop"]);
		expect(BASELINE_UNKNOWN_FIELD).toBe(BASELINE_FULL);
	});
});

// --- 8. stream side: createGeminiToOpenaiStreamTransform({ emitThoughtSignatures }) ---

function geminiFrame(body: Out): string {
	return `data: ${JSON.stringify(body)}\n\n`;
}

const FIRST_FRAME: Out = {
	candidates: [candidate([{ text: "Let me check.", thought: true }])],
	modelVersion: "gemini-test",
	usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2, totalTokenCount: 14 },
};

const LAST_FRAME: Out = {
	candidates: [candidate([{ text: "", thoughtSignature: SIG_B }], { finishReason: "STOP" })],
	usageMetadata: GEMINI_USAGE,
	modelVersion: "gemini-test",
};

/** A signed tool step spread over frames: thought, text, two calls (first signed), then the empty-text signature + finish. */
const SIGNED_FC_FRAME_BODIES: Out[] = [
	FIRST_FRAME,
	{ candidates: [candidate([{ text: "Checking the weather." }])], modelVersion: "gemini-test" },
	{
		candidates: [
			candidate([
				{ ...callPart("get_weather", { city: "Paris" }), thoughtSignature: SIG_A },
				callPart("get_time"),
			]),
		],
		usageMetadata: GEMINI_USAGE,
		modelVersion: "gemini-test",
	},
	LAST_FRAME,
];

const SIGNED_FC_FRAMES = SIGNED_FC_FRAME_BODIES.map(geminiFrame).join("");

/** The same stream cut before the finishReason frame (and before the fin signature). */
const SIGNED_FC_FRAMES_TRUNCATED = SIGNED_FC_FRAME_BODIES.slice(0, 3)
	.map(geminiFrame)
	.join("");

/** SIGNED_FC_FRAMES as ONE body — the non-stream reference of the same response. */
const SIGNED_FC_BODY: Out = {
	candidates: [
		candidate(
			[
				{ text: "Let me check.", thought: true },
				{ text: "Checking the weather." },
				{ ...callPart("get_weather", { city: "Paris" }), thoughtSignature: SIG_A },
				callPart("get_time"),
				{ text: "", thoughtSignature: SIG_B },
			],
			{ finishReason: "STOP" },
		),
	],
	usageMetadata: GEMINI_USAGE,
	modelVersion: "gemini-test",
};

const SIGNED_TEXT_FRAMES = [
	FIRST_FRAME,
	{ candidates: [candidate([{ text: "Hello" }])], modelVersion: "gemini-test" },
	LAST_FRAME,
]
	.map(geminiFrame)
	.join("");

/** Every `thought_signature` field of a chat-style stream, in order. */
function signatureFields(output: string): Out[] {
	return parseChatSse(output).flatMap((item) =>
		item === "[DONE]" || item.thought_signature === undefined
			? []
			: [item.thought_signature as Out],
	);
}

/** True of a chat chunk that carries a field and nothing else (no delta, no finish, no usage). */
function isFieldOnly(item: Out): boolean {
	if (item.thought_signature === undefined) {
		return false;
	}
	const choice = (item.choices as Out[])[0];
	return (
		Object.keys((choice?.delta ?? {}) as Out).length === 0 &&
		choice.finish_reason === null &&
		item.usage === undefined
	);
}

/** The field-only chunks of a chat stream, in order. */
function fieldOnlyChunks(output: string): Out[] {
	return parseChatSse(output).flatMap((item) =>
		item === "[DONE]" || !isFieldOnly(item) ? [] : [item],
	);
}

function firstDeltaOf(output: string): Out | undefined {
	return parseChatSse(output).flatMap((item) =>
		item === "[DONE]" ? [] : [(item.choices as Out[])[0]?.delta as Out],
	)[0];
}

/** choices of every chunk (same normalization as the sibling test files). */
function choicesOf(output: string): unknown[] {
	return parseChatSse(output).flatMap((item) =>
		item === "[DONE]" ? [] : [(item as Out).choices],
	);
}

async function runGemini(input: string, opts?: { emitThoughtSignatures?: boolean }, chunkSize?: number) {
	return runThrough(createGeminiToOpenaiStreamTransform(opts), input, chunkSize);
}

describe("createGeminiToOpenaiStreamTransform — emitThoughtSignatures", () => {
	it("the field rides on the functionCall part's own chunk; the sibling call's chunk has none", async () => {
		const output = await runGemini(SIGNED_FC_FRAMES, { emitThoughtSignatures: true });
		const toolChunks = parseChatSse(output).flatMap((item) => {
			if (item === "[DONE]") {
				return [];
			}
			const delta = ((item.choices as Out[])[0]?.delta ?? {}) as Out;
			return Array.isArray(delta.tool_calls) ? [item as Out] : [];
		});
		expect(toolChunks.map((chunk) => chunk.thought_signature)).toEqual([
			{ slot: "fc", id: "call_0", value: SIG_A },
			undefined,
		]);
		// top-level on that very chunk, right after its choices
		expect(Object.keys(toolChunks[0])).toEqual([
			"id",
			"object",
			"created",
			"model",
			"choices",
			"thought_signature",
		]);
		// the thought / text parts are unsigned and carry no field
		expect(signatureFields(output)).toEqual([
			{ slot: "fc", id: "call_0", value: SIG_A },
			{ slot: "fin", value: SIG_B },
		]);
	});

	it("the empty-text part yields a chunk that carries only the field, right before the finish chunk", async () => {
		// ONE run: the position is asserted on the very list the chunk came from.
		const output = await runGemini(SIGNED_FC_FRAMES, { emitThoughtSignatures: true });
		const items = parseChatSse(output);
		const fieldOnly = fieldOnlyChunks(output);
		expect(fieldOnly).toHaveLength(1);
		expect(Object.keys(fieldOnly[0])).toEqual([
			"id",
			"object",
			"created",
			"model",
			"choices",
			"thought_signature",
		]);
		expect(fieldOnly[0].choices).toEqual([{ index: 0, delta: {}, finish_reason: null }]);
		expect(fieldOnly[0].thought_signature).toEqual({ slot: "fin", value: SIG_B });
		const fieldIndex = items.findIndex((item) => item !== "[DONE]" && isFieldOnly(item));
		const finishIndex = items.findIndex(
			(item) =>
				item !== "[DONE]" &&
				((item.choices as Out[])[0]?.finish_reason ?? null) !== null,
		);
		expect(fieldIndex).toBeGreaterThan(0);
		expect(finishIndex).toBe(fieldIndex + 1);
		// the termination is untouched: usage tail, then exactly one [DONE]
		expect(items.filter((item) => item === "[DONE]")).toHaveLength(1);
		expect(items.at(-1)).toBe("[DONE]");
		expect(items.at(-2)).toMatchObject({ choices: [] });
		expect((items.at(-2) as Out).usage).toMatchObject({
			prompt_tokens: 15,
			completion_tokens: 13,
		});
	});

	it("with the option absent, {} or false → no thought_signature key anywhere", async () => {
		let reference: unknown[] | undefined;
		for (const opts of [undefined, {}, { emitThoughtSignatures: false }]) {
			const output = await runGemini(SIGNED_FC_FRAMES, opts);
			expect(output).not.toContain("thought_signature");
			const normalized = JSON.stringify(choicesOf(output));
			if (reference === undefined) {
				reference = JSON.parse(normalized);
			}
			expect(normalized).toBe(JSON.stringify(reference));
		}
		// and the empty-text part produces no chunk at all without the option
		expect(choicesOf(await runGemini(SIGNED_FC_FRAMES)).length).toBeLessThan(
			choicesOf(await runGemini(SIGNED_FC_FRAMES, { emitThoughtSignatures: true })).length,
		);
	});

	it("the option adds the field and nothing else: every other chunk is unchanged", async () => {
		const off = choicesOf(await runGemini(SIGNED_FC_FRAMES));
		const on = choicesOf(await runGemini(SIGNED_FC_FRAMES, { emitThoughtSignatures: true }));
		// strip the one field-only chunk and the field is the whole difference
		expect(on.filter((choice) => JSON.stringify(choice) !== JSON.stringify([{ index: 0, delta: {}, finish_reason: null }]))).toEqual(off);
	});

	it("a thought part with a signature → fin on its reasoning chunk; an empty thought part → a field-only chunk", async () => {
		const output = await runGemini(
			[
				{
					candidates: [
						candidate([
							{ text: "reasoning", thought: true, thoughtSignature: SIG_A },
							{ text: "", thought: true, thoughtSignature: SIG_B },
							{ text: "answer" },
						]),
					],
					modelVersion: "gemini-test",
				},
			]
				.map(geminiFrame)
				.join(""),
			{ emitThoughtSignatures: true },
		);
		expect(signatureFields(output)).toEqual([
			{ slot: "fin", value: SIG_A },
			{ slot: "fin", value: SIG_B },
		]);
		expect(fieldOnlyChunks(output)).toHaveLength(1);
		expect(fieldOnlyChunks(output)[0].thought_signature).toEqual({ slot: "fin", value: SIG_B });
		expect(firstDeltaOf(output)).toEqual({ role: "assistant" });
	});

	it("a signed part of an unmapped kind (bare thoughtSignature, inlineData) → a field-only chunk", async () => {
		const frames = [
			{
				candidates: [
					candidate(
						[
							{ thoughtSignature: SIG_A },
							{
								inlineData: { mimeType: "image/png", data: "AA==" },
								thoughtSignature: SIG_B,
							},
							{ text: "answer" },
						],
						{ finishReason: "STOP" },
					),
				],
				modelVersion: "gemini-test",
			},
		]
			.map(geminiFrame)
			.join("");
		const output = await runGemini(frames, { emitThoughtSignatures: true });
		expect(signatureFields(output)).toEqual([
			{ slot: "fin", value: SIG_A },
			{ slot: "fin", value: SIG_B },
		]);
		// two signed parts without a chunk of their own → two field-only chunks
		expect(
			fieldOnlyChunks(output).map((chunk) => chunk.thought_signature),
		).toEqual([{ slot: "fin", value: SIG_A }, { slot: "fin", value: SIG_B }]);
		// without the option those parts produce no chunk at all
		const plain = parseChatSse(await runGemini(frames));
		expect(
			plain.flatMap((item) =>
				item === "[DONE]" ? [] : [Object.keys((item.choices as Out[])[0].delta as Out)],
			),
		).toEqual([["role"], ["content"], []]);
	});

	it("stream and non-stream agree: the fields reassembled over a stream equal collectGeminiThoughtSignatures of the same parts", async () => {
		const bodies: Out[] = [
			FC_RESPONSE,
			TEXT_RESPONSE,
			{
				candidates: [
					candidate([
						{ text: "", thoughtSignature: SIG_A },
						{ ...callPart("f"), thoughtSignature: SIG_B },
						callPart("g"),
						{ text: "tail", thoughtSignature: "SIG-C" },
					]),
				],
			},
		];
		for (const body of bodies) {
			const parts = (body.candidates as Out[])[0].content.parts as Out[];
			// one frame per part, then a finish-only frame
			const frames = [
				...parts.map((part) => ({ candidates: [candidate([part])], modelVersion: "gemini-test" })),
				{ candidates: [candidate([], { finishReason: "STOP" })], usageMetadata: GEMINI_USAGE, modelVersion: "gemini-test" },
			]
				.map(geminiFrame)
				.join("");
			for (const chunkSize of [undefined, 1, 3]) {
				const fields = signatureFields(
					await runGemini(frames, { emitThoughtSignatures: true }, chunkSize),
				);
				const callTokens = fields
					.filter((field) => field.slot === "fc")
					.map((field) => fc(field.id as string, field.value as string));
				const finals = fields.filter((field) => field.slot === "fin");
				const reassembled = [
					...callTokens,
					...(finals.length > 0 ? [fin(finals.at(-1).value as string)] : []),
				];
				expect(reassembled).toEqual(collect(body));
			}
		}
	});

	it("an in-stream error frame keeps its terminal shape and carries no field", async () => {
		const frames = [
			{ candidates: [candidate([{ ...callPart("f"), thoughtSignature: SIG_A }])], modelVersion: "gemini-test" },
			{ error: { code: 503, message: "upstream", status: "UNAVAILABLE" } },
		]
			.map(geminiFrame)
			.join("");
		const output = await runGemini(frames, { emitThoughtSignatures: true });
		const items = parseChatSse(output);
		expect(signatureFields(output)).toEqual([
			{ slot: "fc", id: "call_0", value: SIG_A },
		]);
		expect(items.at(-2)).toMatchObject({ choices: [{ delta: {}, finish_reason: "stop" }] });
		expect((items.at(-2) as Out).thought_signature).toBeUndefined();
		expect(items.at(-1)).toBe("[DONE]");
	});
});

// --- 9. stream side: createOpenaiToAnthropicStreamTransform reads the field ---

/** One reassembled content block of an anthropic-style stream. */
type Block = {
	index: number;
	type: string;
	text: string;
	signature: string;
	json: string;
	stopped: boolean;
	id?: unknown;
	name?: unknown;
};

/** Event order + content blocks rebuilt from an anthropic-style SSE stream. */
function reassemble(output: string): {
	events: string[];
	blocks: Block[];
	messageDelta: Out | undefined;
} {
	const events: string[] = [];
	const blocks: Block[] = [];
	let messageDelta: Out | undefined;
	for (const event of parseAnthropicSse(output)) {
		events.push(String(event.type));
		const block = blocks.find((entry) => entry.index === event.index);
		if (event.type === "content_block_start") {
			const contentBlock = event.content_block as Out;
			blocks.push({
				index: event.index as number,
				type: String(contentBlock.type),
				text: "",
				signature: "",
				json: "",
				stopped: false,
				id: contentBlock.id,
				name: contentBlock.name,
			});
		} else if (event.type === "content_block_delta" && block) {
			const delta = event.delta as Out;
			if (delta.type === "text_delta") {
				block.text += delta.text;
			} else if (delta.type === "signature_delta") {
				block.signature += delta.signature;
			} else if (delta.type === "input_json_delta") {
				block.json += delta.partial_json;
			}
		} else if (event.type === "content_block_stop" && block) {
			block.stopped = true;
		} else if (event.type === "message_delta") {
			messageDelta = event;
		}
	}
	return { events, blocks, messageDelta };
}

const thinkingBlocks = (output: string): Block[] =>
	reassemble(output).blocks.filter((block) => block.type === "thinking");

const SIG_FIELD_FC = { slot: "fc", id: "call_a", value: SIG_A };
const SIG_FIELD_FIN = { slot: "fin", value: SIG_B };

describe("createOpenaiToAnthropicStreamTransform — the thought_signature field", () => {
	beforeEach(() => {
		vi.spyOn(crypto, "randomUUID").mockReturnValue(FIXED_UUID);
	});

	const runAnthropic = (stream: string, chunkSize?: number) =>
		runThrough(
			createOpenaiToAnthropicStreamTransform("fallback-model"),
			stream,
			chunkSize,
		);

	/** The baseline tool stream with the fc field on the first tool chunk. */
	const toolStreamWithFc = (): string =>
		TOOL_CHUNKS.map((body, index) =>
			chatChunk(index === 2 ? { ...body, thought_signature: SIG_FIELD_FC } : body),
		).join("");

	it("ONE thinking block as the LAST content block, right before message_delta; its signature decodes to the tokens", async () => {
		const stream = `${toolStreamWithFc()}${chatChunk({ ...BASELINE_FINISH_CHUNK, thought_signature: SIG_FIELD_FIN })}${chatChunk({ choices: [], usage: BASELINE_USAGE })}data: [DONE]\n\n`;
		const output = await runAnthropic(stream);
		const { events, blocks, messageDelta } = reassemble(output);
		const baselineEvents = eventsOf(BASELINE_FULL);
		// up to the closed tool blocks: the baseline's events, one for one
		expect(events.slice(0, 11)).toEqual(baselineEvents.slice(0, 11));
		// then the carrier block on the next free index (text 0, tools 1–2) …
		expect(events.slice(11, 14)).toEqual([
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
		]);
		// … then exactly the baseline tail (a token on the finish chunk itself
		// is still pending when the block is emitted)
		expect(events.slice(14)).toEqual(baselineEvents.slice(11));
		const thinking = blocks.filter((block) => block.type === "thinking");
		expect(thinking).toHaveLength(1);
		expect(thinking[0]).toMatchObject({ index: 3, text: "", json: "", stopped: true });
		expect(decode(thinking[0].signature)).toEqual([fc("call_a", SIG_A), fin(SIG_B)]);
		// everything from message_delta on is byte-identical to the baseline
		const tailOf = (text: string) => text.slice(text.indexOf("event: message_delta"));
		expect(tailOf(output)).toBe(tailOf(BASELINE_FULL));
		expect(messageDelta).toEqual({
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 5, input_tokens: 10 },
		});
		// byte-split input gives the same stream
		for (const chunkSize of [1, 5, 64]) {
			expect(await runAnthropic(stream, chunkSize)).toBe(output);
		}
	});

	it("a malformed thought_signature value is ignored — the output stays byte-identical to the baseline", async () => {
		const malformed: unknown[] = [
			"zgs1.fc.YQ.Yg",
			42,
			null,
			true,
			[],
			{},
			{ slot: "fc" },
			{ slot: "fc", id: "call_a" },
			{ slot: "fc", id: 1, value: SIG_A },
			{ slot: "fc", id: "", value: SIG_A },
			{ slot: "fc", id: "call_a", value: "" },
			{ slot: "fin" },
			{ slot: "fin", value: "" },
			{ slot: "fin", value: 7 },
			{ slot: "bogus", value: SIG_A },
		];
		for (const value of malformed) {
			// the field on EVERY JSON chunk of the baseline stream
			const stream = BASELINE_STREAM_FULL.replaceAll(
				'"model":"test-model",',
				`"model":"test-model","thought_signature":${JSON.stringify(value)},`,
			);
			expect(stream).not.toBe(BASELINE_STREAM_FULL);
			expect(await runAnthropic(stream)).toBe(BASELINE_FULL);
		}
	});

	it("a token that arrives after the finish chunk is still emitted before message_stop", async () => {
		const late = chatChunk({
			choices: [{ index: 0, delta: {}, finish_reason: null }],
			thought_signature: SIG_FIELD_FIN,
		});
		const stream = `${BASELINE_TOOL_STREAM}${chatChunk(BASELINE_FINISH_CHUNK)}${late}data: [DONE]\n\n`;
		const { events, blocks } = reassemble(await runAnthropic(stream));
		expect(events.slice(0, 11)).toEqual(eventsOf(BASELINE_FULL).slice(0, 11));
		expect(events.slice(11)).toEqual([
			"message_delta",
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
			"message_stop",
		]);
		expect(decode(blocks.at(-1)?.signature)).toEqual([fin(SIG_B)]);
	});

	it("[DONE] without a finish chunk, and a bare flush: the carrier block goes out before message_stop", async () => {
		// (a) ends with [DONE] and no finishReason  (b) neither finishReason nor [DONE]
		// BASELINE_TRUNCATED is 10 events: message_start, the text block (4), the
		// two open tool blocks (4), message_stop.
		for (const stream of [`${toolStreamWithFc()}data: [DONE]\n\n`, toolStreamWithFc()]) {
			const { events, blocks } = reassemble(await runAnthropic(stream));
			const baseline = eventsOf(BASELINE_TRUNCATED);
			expect(baseline).toHaveLength(10);
			expect(events.slice(0, 9)).toEqual(baseline.slice(0, 9));
			expect(events.slice(9)).toEqual([
				"content_block_start",
				"content_block_delta",
				"content_block_stop",
				"message_stop",
			]);
			expect(decode(blocks.at(-1)?.signature)).toEqual([fc("call_a", SIG_A)]);
			expect(events).not.toContain("message_delta");
		}
	});

	it("several fc tokens and several fin tokens → still ONE block: fc in arrival order, the LAST fin; exactly once", async () => {
		const fields: Out[] = [
			{},
			{},
			{ thought_signature: SIG_FIELD_FC },
			{ thought_signature: { slot: "fin", value: "FIN-1" } },
			{ thought_signature: { slot: "fc", id: "call_b", value: "SIG-B" } },
		];
		const toolChunks = TOOL_CHUNKS.map((body, index) => chatChunk(body, fields[index]));
		const stream = `${toolChunks.join("")}${chatChunk({ ...BASELINE_FINISH_CHUNK, thought_signature: { slot: "fin", value: "FIN-2" } })}${chatChunk({ choices: [], usage: BASELINE_USAGE })}data: [DONE]\n\n`;
		const { events, blocks } = reassemble(await runAnthropic(stream));
		expect(blocks.map((block) => [block.index, block.type])).toEqual([
			[0, "text"],
			[1, "tool_use"],
			[2, "tool_use"],
			[3, "thinking"],
		]);
		expect(decode(blocks[3].signature)).toEqual([
			fc("call_a", SIG_A),
			fc("call_b", "SIG-B"),
			fin("FIN-2"),
		]);
		// the finish path emitted it; [DONE] and flush() added nothing after
		expect(events.filter((type) => type === "content_block_start")).toHaveLength(4);
		expect(events.filter((type) => type === "message_stop")).toHaveLength(1);
		expect(events.at(-1)).toBe("message_stop");
	});
});

// --- 10. two-hop stream: gemini → chat (emitThoughtSignatures) → anthropic ---

/** The exact wiring of the anthropic inbound leg: two transforms piped back to back. */
async function runTwoHop(
	frames: string,
	opts?: { emitThoughtSignatures?: boolean },
	chunkSize?: number,
): Promise<string> {
	const gemini = createGeminiToOpenaiStreamTransform(opts);
	const anthropic = createOpenaiToAnthropicStreamTransform("fallback-model");
	const reader = gemini.readable.pipeThrough(anthropic).getReader();
	const writer = gemini.writable.getWriter();
	const bytes = new TextEncoder().encode(frames);
	const write = (async () => {
		if (chunkSize === undefined) {
			await writer.write(bytes);
		} else {
			for (let i = 0; i < bytes.length; i += chunkSize) {
				await writer.write(bytes.slice(i, i + chunkSize));
			}
		}
		await writer.close();
	})();
	let output = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		output += new TextDecoder().decode(value);
	}
	await write;
	return output;
}

/** The tool step without any signature — the same frames, unsigned. */
const UNSIGNED_FRAMES = withoutSignatures(
	SIGNED_FC_FRAME_BODIES.map((body) => JSON.parse(JSON.stringify(body))),
)
	.map(geminiFrame)
	.join("");

describe("two-hop stream: gemini → chat (emitThoughtSignatures) → anthropic", () => {
	beforeEach(() => {
		vi.spyOn(crypto, "randomUUID").mockReturnValue(FIXED_UUID);
	});

	it("a function-call step: exactly ONE thinking block before message_delta, carrying the same tokens as the non-stream carrier", async () => {
		const output = await runTwoHop(SIGNED_FC_FRAMES, { emitThoughtSignatures: true });
		const { events, blocks, messageDelta } = reassemble(output);
		const thinking = thinkingBlocks(output);
		expect(thinking).toHaveLength(1);
		// the next free content block index: text 0, tools 1–2
		expect(thinking[0]).toMatchObject({ index: 3, text: "", json: "", stopped: true });
		// the LAST content block: after the tool blocks closed, before message_delta
		expect(events.slice(-5)).toEqual([
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
			"message_delta",
			"message_stop",
		]);
		// same tokens as geminiToAnthropicResponse of the same response
		const carrier = (geminiToAnthropicResponse(SIGNED_FC_BODY).content as Out[])[0];
		expectCarrier(carrier, [fc("call_0", SIG_A), fin(SIG_B)]);
		expect(decode(thinking[0].signature)).toEqual(decode(carrier.signature));
		// everything else is the ordinary chat → anthropic conversion
		expect(
			blocks
				.filter((block) => block.type === "tool_use")
				.map((block) => [block.id, block.name, JSON.parse(block.json)]),
		).toEqual([
			["call_0", "get_weather", { city: "Paris" }],
			["call_1", "get_time", {}],
		]);
		expect(blocks.find((block) => block.type === "text")).toMatchObject({
			text: "Checking the weather.",
			stopped: true,
		});
		// usage rides the finish chunk through both hops (prompt 12 + 3, completion 9 + 4)
		expect(messageDelta?.usage).toEqual({ output_tokens: 13, input_tokens: 15 });
		// Since the design D6 tool-call upgrade (task 11-06, S3 addendum) the
		// gemini finish chunk of a tool-call step is `finish_reason:
		// "tool_calls"`, so this leg reports tool_use — a client whose tool loop
		// is driven by stop_reason runs the tools. (Before the upgrade the
		// chunk was "stop" and the leg reported end_turn.)
		expect(messageDelta?.delta).toEqual({ stop_reason: "tool_use" });
	});

	it("truncated after the signature (no finishReason frame) → the block is emitted before message_stop", async () => {
		const output = await runTwoHop(SIGNED_FC_FRAMES_TRUNCATED, { emitThoughtSignatures: true });
		const { events, blocks } = reassemble(output);
		// the gemini leg invents no finish; the anthropic leg closes with flush()
		expect(events).not.toContain("message_delta");
		expect(events.slice(-4)).toEqual([
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
			"message_stop",
		]);
		expect(thinkingBlocks(output)).toHaveLength(1);
		// the truncated stream never carried the fin signature
		expect(decode(blocks.at(-1)?.signature)).toEqual([fc("call_0", SIG_A)]);
	});

	it("a step without a function call: the empty-text fin signature → one thinking block before message_delta", async () => {
		const output = await runTwoHop(SIGNED_TEXT_FRAMES, { emitThoughtSignatures: true });
		const { events } = reassemble(output);
		const thinking = thinkingBlocks(output);
		expect(thinking).toHaveLength(1);
		expect(thinking[0]).toMatchObject({ index: 1 });
		expect(events.slice(-5)).toEqual([
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
			"message_delta",
			"message_stop",
		]);
		expect(decode(thinking[0].signature)).toEqual([fin(SIG_B)]);
		// the same token the non-stream carrier of the same step carries
		const carrier = (geminiToAnthropicResponse(TEXT_RESPONSE).content as Out[])[0];
		expect(decode(carrier.signature)).toEqual([fin(SIG_B)]);
	});

	it("no signature anywhere → no thinking block, and the output equals the two-hop without the option byte for byte", async () => {
		const withOption = await runTwoHop(UNSIGNED_FRAMES, { emitThoughtSignatures: true });
		expect(withOption).not.toContain("thinking");
		expect(withOption).not.toContain("signature");
		expect(withOption).toBe(await runTwoHop(UNSIGNED_FRAMES));
		expect(withOption).toBe(await runTwoHop(UNSIGNED_FRAMES, { emitThoughtSignatures: false }));
		expect(eventsOf(withOption).slice(-2)).toEqual(["message_delta", "message_stop"]);
		// sanity: the signed frames really do differ by the block
		expect(
			eventsOf(await runTwoHop(SIGNED_FC_FRAMES, { emitThoughtSignatures: true })).slice(-5),
		).not.toEqual(eventsOf(withOption).slice(-5));
	});

	it("byte-split input (1 / 3 / 7 bytes per write) yields the same two-hop output", async () => {
		const reference = await runTwoHop(SIGNED_FC_FRAMES, { emitThoughtSignatures: true });
		for (const chunkSize of [1, 3, 7]) {
			expect(await runTwoHop(SIGNED_FC_FRAMES, { emitThoughtSignatures: true }, chunkSize)).toBe(
				reference,
			);
		}
	});

	it("stream closure: the reassembled assistant message replays to the upstream raw signature", async () => {
		const { blocks } = reassemble(
			await runTwoHop(SIGNED_FC_FRAMES, { emitThoughtSignatures: true }),
		);
		// what an anthropic client echoes back: the blocks as it assembled them
		const assistantContent: Out[] = blocks.map((block) => {
			if (block.type === "thinking") {
				return { type: "thinking", thinking: block.text, signature: block.signature };
			}
			if (block.type === "text") {
				return { type: "text", text: block.text };
			}
			return {
				type: "tool_use",
				id: block.id,
				name: block.name,
				input: JSON.parse(block.json),
			};
		});
		expect(assistantContent.map((block) => block.type)).toEqual([
			"text",
			"tool_use",
			"tool_use",
			"thinking",
		]);
		const gemini = anthropicToGeminiRequest({
			model: "gemini-test",
			max_tokens: 1024,
			messages: [
				{ role: "user", content: "Weather in Paris?" },
				{ role: "assistant", content: assistantContent },
				{
					role: "user",
					content: [toolResult("call_0", "15C"), toolResult("call_1", "12:00")],
				},
			],
		});
		expect(contentsOf(gemini)[1].parts).toEqual([
			{ text: "Checking the weather." },
			{
				functionCall: { name: "get_weather", args: { city: "Paris" } },
				thoughtSignature: SIG_A,
			},
			// this stream also carried a fin signature (the empty-text part): it
			// takes the LAST unsigned part of the model content — the second call
			{ functionCall: { name: "get_time", args: {} }, thoughtSignature: SIG_B },
		]);
	});
});

// --- 11. anthropicToGeminiRequest: the alignment guard ---

describe("anthropicToGeminiRequest — the alignment guard", () => {
	it("assistant counts that do not match → no carrier attached, ONE warn", () => {
		// Unreachable through plain data (the hub emits exactly one chat assistant
		// message per anthropic assistant message), so a role that reads
		// "assistant" once and something else afterwards is the only way in
		// without mocking the hub.
		let reads = 0;
		const shifty = {
			get role() {
				reads++;
				return reads === 1 ? "assistant" : "user";
			},
			content: [thinking(encode([fc("call_0", SIG_A)])), toolUse("call_0", "f")],
		};
		const gemini = anthropicToGeminiRequest({
			model: "gemini-test",
			max_tokens: 10,
			messages: [
				{ role: "user", content: "go" },
				shifty,
				{ role: "user", content: [toolResult("call_0", "42")] },
			],
		});
		// the hub still converted it as an assistant message …
		expect(contentsOf(gemini).map((content) => content.role)).toEqual([
			"user",
			"model",
			"user",
		]);
		// … but nothing was aligned onto it: no signature, the current-turn dummy
		expect(contentsOf(gemini)[1].parts).toEqual([
			{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
		]);
		expect(warnCalls).toHaveLength(1);
		expect(warnCalls[0][0]).toBe(
			"[format-converter] skipped thought signature carriers",
		);
		expect(warnCalls[0][1]).toMatchObject({
			reason: "assistant_message_count_mismatch",
			anthropic: 0,
			chat: 1,
		});
	});
});
