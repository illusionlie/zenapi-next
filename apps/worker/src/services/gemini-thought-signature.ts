/**
 * Gemini thought signatures: the gateway's carrier codec, the response-side
 * collection, the request-side replay and the dummy fallback (task
 * 11-06-gemini-outbound-format, design D13).
 *
 * Why this exists: Gemini 4 / 3 put an opaque `thoughtSignature` on the FIRST
 * `functionCall` part of every step, and on the last part of a step that has
 * no function call. The API is stateless, so a caller must send each signature
 * back on the very part it arrived on — the first functionCall part of every
 * step of the CURRENT turn that lacks one is rejected with an upstream 400
 * (research Q2.2 / Q2.3). Only the anthropic inbound protocol has a field the
 * client echoes back verbatim (the `signature` of a `thinking` block), so that
 * field is the carrier; chat / responses inbound have none and rely on the
 * documented dummy value instead (research Q2.5).
 *
 * Pure functions only — no DB / settings / network / crypto — and nothing here
 * throws on bad input: every carrier is client-supplied and every body is
 * upstream-supplied. This module is imported by format-converter.ts and
 * imports nothing from it (the id rule below lives here for that reason).
 */

// --- types ---

type GeminiPart = Record<string, unknown>;

type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

/**
 * One collected signature. `fc` belongs to a functionCall part and is keyed by
 * the chat tool call id of that call — the id a client echoes back in its
 * tool_use / tool_call_id — so the replay finds the part by id, not by
 * position. `fin` is the signature of a step without a function call; it lives
 * on the step's last part.
 */
export type GeminiThoughtSignature =
	| { slot: "fc"; id: string; value: string }
	| { slot: "fin"; value: string };

/**
 * The upstream's documented escape hatch for a current-turn function call
 * that has no signature of its own — a call bridged from another model's
 * history (research Q2.5, value verbatim). It skips the validation; the
 * step's reasoning continuity is lost, the tool loop keeps working.
 */
export const GEMINI_DUMMY_THOUGHT_SIGNATURE =
	"skip_thought_signature_validator";

// --- carrier codec ---
//
// Grammar: `zgs1.<slot>.<base64url(key)>.<base64url(value)>`, tokens joined
// with `;`. key = the tool call id for `fc`, empty for `fin`. base64url
// without padding, so no field can contain `.` or `;` and non-ASCII values
// survive (btoa alone is latin1-only — bytes go through TextEncoder).

const CARRIER_PREFIX = "zgs1.";
const CARRIER_SEPARATOR = ";";
// Untrusted-input guards (the carrier arrives inside a client request): at
// most this many tokens are accepted, and a token whose encoded form is longer
// than this is ignored.
const CARRIER_TOKEN_LIMIT = 64;
const CARRIER_TOKEN_ENCODED_LIMIT = 65536;
// Only this prefix of a carrier is ever scanned: it already holds 64 tokens of
// the maximum accepted length, so a longer string can only add dropped tokens.
const CARRIER_SCAN_LIMIT =
	CARRIER_TOKEN_LIMIT * (CARRIER_TOKEN_ENCODED_LIMIT + CARRIER_PREFIX.length);

const BASE64URL_ALPHABET = /^[A-Za-z0-9_-]*$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64UrlEncode(value: string): string {
	// btoa takes a latin1 string only: build it from the UTF-8 bytes, one char
	// per byte (no spread — a signature has no size limit worth a call stack).
	let binary = "";
	for (const byte of textEncoder.encode(value)) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/** Inverse of base64UrlEncode; null for anything that is not clean base64url. */
function base64UrlDecode(value: string): string | null {
	// Padding is never produced by this codec and `.` / `;` are structural, so
	// the alphabet check doubles as the field-integrity check.
	if (value.length % 4 === 1 || !BASE64URL_ALPHABET.test(value)) {
		return null;
	}
	try {
		const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
		const padded = `${base64}${"=".repeat((4 - (value.length % 4)) % 4)}`;
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		// Not fatal: an invalid UTF-8 sequence reads as U+FFFD instead of throwing.
		return textDecoder.decode(bytes);
	} catch {
		return null;
	}
}

/**
 * Validates one signature token of unknown shape — the stream chunk field
 * (design D13) and the codec's own input both go through here. null when it is
 * not a well-formed `fc` / `fin` token with non-empty strings.
 */
export function readThoughtSignatureToken(
	value: unknown,
): GeminiThoughtSignature | null {
	if (!isRecord(value)) {
		return null;
	}
	const signature = value.value;
	if (typeof signature !== "string" || signature === "") {
		return null;
	}
	if (value.slot === "fin") {
		return { slot: "fin", value: signature };
	}
	if (value.slot === "fc" && typeof value.id === "string" && value.id !== "") {
		return { slot: "fc", id: value.id, value: signature };
	}
	return null;
}

function encodeCarrierToken(token: GeminiThoughtSignature): string | null {
	const normalized = readThoughtSignatureToken(token);
	if (normalized === null) {
		return null;
	}
	const key = normalized.slot === "fc" ? normalized.id : "";
	return `${CARRIER_PREFIX}${normalized.slot}.${base64UrlEncode(key)}.${base64UrlEncode(normalized.value)}`;
}

function decodeCarrierToken(raw: string): GeminiThoughtSignature | null {
	const body = raw.slice(CARRIER_PREFIX.length);
	const firstDot = body.indexOf(".");
	const lastDot = body.lastIndexOf(".");
	// slot.key.value — exactly three fields.
	if (firstDot === -1 || lastDot === firstDot) {
		return null;
	}
	const slot = body.slice(0, firstDot);
	const key = body.slice(firstDot + 1, lastDot);
	const value = base64UrlDecode(body.slice(lastDot + 1));
	if (value === null || value === "") {
		return null;
	}
	if (slot === "fin" && key === "") {
		return { slot: "fin", value };
	}
	if (slot === "fc") {
		const id = base64UrlDecode(key);
		if (id !== null && id !== "") {
			return { slot: "fc", id, value };
		}
	}
	return null;
}

/**
 * Encodes tokens into the carrier string carried by an anthropic `thinking`
 * block's `signature` field. A token that is not well-formed is left out
 * rather than encoded; an empty list yields "".
 */
export function encodeThoughtSignatureCarrier(
	tokens: readonly GeminiThoughtSignature[],
): string {
	const encoded: string[] = [];
	for (const token of Array.isArray(tokens) ? tokens : []) {
		const tokenText = encodeCarrierToken(token);
		if (tokenText !== null) {
			encoded.push(tokenText);
		}
	}
	return encoded.join(CARRIER_SEPARATOR);
}

/**
 * Decodes a client-supplied `signature` back into tokens. Never throws.
 *   - segments without the `zgs1.` prefix are not ours: a genuine Anthropic
 *     signature (or any other string) is ignored silently and yields [];
 *   - a `zgs1.` segment that is malformed, longer than the per-token limit, or
 *     beyond the 64th is dropped, with ONE aggregate warning per call.
 */
export function decodeThoughtSignatureCarrier(
	signature: unknown,
): GeminiThoughtSignature[] {
	if (typeof signature !== "string" || signature.length === 0) {
		return [];
	}
	const scanned =
		signature.length > CARRIER_SCAN_LIMIT
			? signature.slice(0, CARRIER_SCAN_LIMIT)
			: signature;
	const tokens: GeminiThoughtSignature[] = [];
	let dropped = 0;
	for (const raw of scanned.split(CARRIER_SEPARATOR)) {
		if (!raw.startsWith(CARRIER_PREFIX)) {
			continue;
		}
		if (
			tokens.length >= CARRIER_TOKEN_LIMIT ||
			raw.length > CARRIER_TOKEN_ENCODED_LIMIT
		) {
			dropped++;
			continue;
		}
		const token = decodeCarrierToken(raw);
		if (token === null) {
			dropped++;
			continue;
		}
		tokens.push(token);
	}
	if (dropped > 0) {
		console.warn(
			"[format-converter] dropped unusable thought signature tokens",
			{
				count: dropped,
			},
		);
	}
	return tokens;
}

// --- id rule ---

/**
 * The chat id of a Gemini functionCall: the upstream functionCall.id when
 * present and non-empty, else the deterministic `call_<index>` (design D6) —
 * the exact form openaiToGeminiRequest recognises as gateway-generated and
 * never replays to the upstream. `index` is the call's ordinal among the
 * response's functionCall parts. It lives here because the response converter
 * and collectGeminiThoughtSignatures must derive the SAME id: the collection
 * keys `fc` signatures by it.
 */
export function geminiToolCallId(upstreamId: unknown, index: number): string {
	return typeof upstreamId === "string" && upstreamId !== ""
		? upstreamId
		: `call_${index}`;
}

// --- response side: Gemini body → tokens ---

/** A non-empty `thoughtSignature` string, undefined when the part has none. */
function readPartSignature(part: Record<string, unknown>): string | undefined {
	const value = part.thoughtSignature;
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** Same predicate as the response converter: a part that carries a call. */
function isFunctionCallPart(part: Record<string, unknown>): boolean {
	return part.functionCall !== undefined && part.functionCall !== null;
}

function isFunctionResponsePart(part: Record<string, unknown>): boolean {
	return part.functionResponse !== undefined && part.functionResponse !== null;
}

/** True when the part carries a signature already (a real one or the dummy). */
function hasSignature(part: Record<string, unknown>): boolean {
	return readPartSignature(part) !== undefined;
}

/**
 * Collects the thought signatures of candidates[0].content.parts, in content
 * order — the non-stream twin of the stream transform's `thought_signature`
 * chunk field:
 *   - a part with a signature that carries a functionCall → `{ slot: "fc" }`,
 *     id per geminiToolCallId with index = its ordinal among the parts that
 *     carry a functionCall (dropped calls included, exactly like the response
 *     converter counts them). A call the response converter drops (nameless,
 *     malformed) has no chat tool call to align with, so its signature is
 *     dropped too;
 *   - any other signed part (thought, text, the empty text part streaming
 *     uses for a signature) → `{ slot: "fin" }`, the last one wins;
 *   - `fc` tokens come first in part order, then the single `fin`.
 * No candidates / a malformed body → []. Never throws, never mutates.
 */
export function collectGeminiThoughtSignatures(
	geminiBody: unknown,
): GeminiThoughtSignature[] {
	const tokens: GeminiThoughtSignature[] = [];
	let finalSignature: GeminiThoughtSignature | undefined;
	const candidate =
		isRecord(geminiBody) && Array.isArray(geminiBody.candidates)
			? geminiBody.candidates[0]
			: undefined;
	const content = isRecord(candidate) ? candidate.content : undefined;
	const rawParts = isRecord(content) ? content.parts : undefined;
	if (!Array.isArray(rawParts)) {
		return [];
	}
	let callIndex = 0;
	for (const raw of rawParts) {
		if (!isRecord(raw)) {
			continue;
		}
		const value = readPartSignature(raw);
		if (isFunctionCallPart(raw)) {
			const index = callIndex;
			callIndex++;
			if (value === undefined) {
				continue;
			}
			const fn = isRecord(raw.functionCall) ? raw.functionCall : undefined;
			const name = typeof fn?.name === "string" ? fn.name : "";
			if (fn === undefined || name === "") {
				continue;
			}
			tokens.push({
				slot: "fc",
				id: geminiToolCallId(fn.id, index),
				value,
			});
		} else if (value !== undefined) {
			finalSignature = { slot: "fin", value };
		}
	}
	if (finalSignature !== undefined) {
		tokens.push(finalSignature);
	}
	return tokens;
}

// --- request side: tokens → replayed model content ---

/**
 * Applies decoded tokens to the parts of ONE replayed model content. Never
 * throws; mutates `parts` in place.
 *   - `fc` tokens first, in token order: the functionCall part whose tool call
 *     id equals the token id (`functionCallParts` maps id → part — the id is
 *     the chat tool call id even when it is not written to functionCall.id).
 *     No match, or the part already signed → the token is dropped;
 *   - then `fin` (the last one when several): the LAST part that does not yet
 *     carry a signature, whatever its kind. All signed → dropped.
 * Returns the number of tokens applied. Real signatures are never overwritten.
 */
export function applyThoughtSignatures(
	parts: GeminiPart[],
	functionCallParts: ReadonlyMap<string, GeminiPart>,
	tokens: readonly GeminiThoughtSignature[],
): number {
	if (!Array.isArray(parts) || !Array.isArray(tokens)) {
		return 0;
	}
	let applied = 0;
	let finalToken: GeminiThoughtSignature | undefined;
	for (const token of tokens) {
		const normalized = readThoughtSignatureToken(token);
		if (normalized === null) {
			continue;
		}
		if (normalized.slot === "fin") {
			finalToken = normalized;
			continue;
		}
		const target = functionCallParts.get(normalized.id);
		if (target === undefined || hasSignature(target)) {
			continue;
		}
		target.thoughtSignature = normalized.value;
		applied++;
	}
	if (finalToken !== undefined) {
		for (let index = parts.length - 1; index >= 0; index--) {
			const part = parts[index];
			if (isRecord(part) && !hasSignature(part)) {
				part.thoughtSignature = finalToken.value;
				applied++;
				break;
			}
		}
	}
	return applied;
}

// --- request side: the dummy fallback ---

/**
 * Fills the signatures a bridged history cannot have (design D13, all inbound
 * protocols). The CURRENT turn is every model content after the last user
 * content holding at least one part that is not a functionResponse — Gemini
 * starts a turn at the most recent user message with standard content and a
 * tool-result-only content does not start one (research Q2.2). With no such
 * user content every model content belongs to the current turn (fail-safe).
 *
 * For each model content of the current turn that has a functionCall part:
 * when its FIRST functionCall part carries no signature, it gets the dummy
 * value. Model contents of earlier turns are never touched (the upstream does
 * not validate them) and an existing signature is never overwritten. Returns
 * the number of parts touched. Never throws; mutates `contents` in place.
 */
export function injectDummyThoughtSignatures(
	contents: GeminiContent[],
): number {
	if (!Array.isArray(contents)) {
		return 0;
	}
	let turnStart = -1;
	for (const [index, content] of contents.entries()) {
		if (
			!isRecord(content) ||
			content.role !== "user" ||
			!Array.isArray(content.parts)
		) {
			continue;
		}
		const hasStandardPart = content.parts.some(
			(part) => !isRecord(part) || !isFunctionResponsePart(part),
		);
		if (hasStandardPart) {
			turnStart = index;
		}
	}
	let injected = 0;
	for (const content of contents.slice(turnStart + 1)) {
		if (
			!isRecord(content) ||
			content.role !== "model" ||
			!Array.isArray(content.parts)
		) {
			continue;
		}
		let firstCall: GeminiPart | undefined;
		for (const part of content.parts) {
			if (isRecord(part) && isFunctionCallPart(part)) {
				firstCall = part;
				break;
			}
		}
		if (firstCall === undefined || hasSignature(firstCall)) {
			continue;
		}
		firstCall.thoughtSignature = GEMINI_DUMMY_THOUGHT_SIGNATURE;
		injected++;
	}
	return injected;
}
