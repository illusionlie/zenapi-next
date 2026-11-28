import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	anthropicToOpenaiRequest,
	normalizeGeminiSchema,
	openaiToGeminiRequest,
} from "../apps/worker/src/services/format-converter";
import { encodeThoughtSignatureCarrier } from "../apps/worker/src/services/gemini-thought-signature";

// Dropped parts, unmatched tool results and gemini-shaped fields warn by
// design (design D5 / spec §3.4) — silence the noise and keep the calls for
// assertions. Pure functions only: no randomness, timers or network.
let warnCalls: unknown[][] = [];

beforeEach(() => {
	warnCalls = [];
	vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
		warnCalls.push(args);
	});
});

// --- helpers ---

type Out = Record<string, unknown>;
type Content = { role: string; parts: Array<Record<string, unknown>> };

// Tests are excluded from tsc; this single cast keeps the call sites honest
// while letting fixtures use `content: null` (what real assistants send
// together with tool_calls).
function convert(body: Record<string, unknown>): Out {
	return openaiToGeminiRequest(
		body as Parameters<typeof openaiToGeminiRequest>[0],
	);
}

function contentsOf(out: Out): Content[] {
	return out.contents as Content[];
}

function generationConfigOf(out: Out): Record<string, unknown> {
	return out.generationConfig as Record<string, unknown>;
}

/** thinkingConfig produced for a given effort, undefined when none is sent. */
function thinkingConfigOf(effort: unknown): Record<string, unknown> | undefined {
	const out = convert({
		messages: [user("hi")],
		reasoning_effort: effort,
	});
	return out.generationConfig === undefined
		? undefined
		: (generationConfigOf(out).thinkingConfig as Record<string, unknown>);
}

function functionDeclarationsOf(out: Out): Array<Record<string, unknown>> {
	const tools = out.tools as Array<{
		functionDeclarations: Array<Record<string, unknown>>;
	}>;
	return tools[0].functionDeclarations;
}

/** First warn call with the given message whose payload field equals value. */
function findWarn(
	message: string,
	field?: string,
	value?: unknown,
): Record<string, unknown> | undefined {
	for (const entry of warnCalls) {
		if (entry[0] !== message) {
			continue;
		}
		const payload = (entry[1] ?? {}) as Record<string, unknown>;
		if (field === undefined || payload[field] === value) {
			return payload;
		}
	}
	return undefined;
}

function collectKeys(value: unknown, into: string[]): void {
	if (Array.isArray(value)) {
		for (const item of value) {
			collectKeys(item, into);
		}
		return;
	}
	if (value && typeof value === "object") {
		for (const [key, sub] of Object.entries(value)) {
			into.push(key);
			collectKeys(sub, into);
		}
	}
}

const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });

function toolCall(
	id: string | undefined,
	name: string,
	args?: Record<string, unknown>,
): Record<string, unknown> {
	return {
		id,
		type: "function",
		function: { name, arguments: JSON.stringify(args ?? {}) },
	};
}

function assistantWithCalls(
	...calls: Array<Record<string, unknown>>
): Record<string, unknown> {
	return { role: "assistant", content: null, tool_calls: calls };
}

function toolResult(
	toolCallId: unknown,
	content: unknown,
): Record<string, unknown> {
	return { role: "tool", tool_call_id: toolCallId, content };
}

function fnTool(
	name: string,
	parameters?: Record<string, unknown>,
): Record<string, unknown> {
	return {
		type: "function",
		function: parameters ? { name, parameters } : { name },
	};
}

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgo=";

const HI_ONLY = { contents: [{ role: "user", parts: [{ text: "hi" }] }] };

// Design D13: a functionCall part of the CURRENT turn that has no signature of
// its own gets the upstream's documented dummy value (research Q2.5, verbatim)
// — the first functionCall part of each current-turn model content.
const DUMMY = "skip_thought_signature_validator";

// --- normalizeGeminiSchema ---

describe("normalizeGeminiSchema", () => {
	it("upper-cases every schema type over a nested tree (properties / items / nested objects)", () => {
		const schema = {
			type: "object",
			properties: {
				name: { type: "string" },
				age: { type: "integer", minimum: 0 },
				ratio: { type: "number" },
				flags: { type: "array", items: { type: "boolean" } },
				nested: {
					type: "object",
					properties: {
						deep: {
							type: "array",
							items: {
								type: "object",
								properties: { x: { type: "string" } },
							},
						},
					},
				},
			},
			required: ["name"],
		};
		expect(normalizeGeminiSchema(schema)).toEqual({
			type: "OBJECT",
			properties: {
				name: { type: "STRING" },
				age: { type: "INTEGER", minimum: 0 },
				ratio: { type: "NUMBER" },
				flags: { type: "ARRAY", items: { type: "BOOLEAN" } },
				nested: {
					type: "OBJECT",
					properties: {
						deep: {
							type: "ARRAY",
							items: {
								type: "OBJECT",
								properties: { x: { type: "STRING" } },
							},
						},
					},
				},
			},
			required: ["name"],
		});
	});

	it("covers the whole JSON-Schema type set, null included", () => {
		expect(
			normalizeGeminiSchema({
				anyOf: [
					{ type: "string" },
					{ type: "null" },
					{ type: "number" },
					{ type: "integer" },
					{ type: "boolean" },
					{ type: "array" },
					{ type: "object" },
				],
			}),
		).toEqual({
			anyOf: [
				{ type: "STRING" },
				{ type: "NULL" },
				{ type: "NUMBER" },
				{ type: "INTEGER" },
				{ type: "BOOLEAN" },
				{ type: "ARRAY" },
				{ type: "OBJECT" },
			],
		});
	});

	it("walks every keyword that carries sub-schemas", () => {
		const schema = {
			allOf: [{ type: "string" }],
			oneOf: [{ type: "number" }],
			anyOf: [{ type: "boolean" }],
			$defs: { Item: { type: "object" } },
			definitions: { Legacy: { type: "array" } },
			additionalProperties: { type: "string" },
			unevaluatedProperties: { type: "integer" },
			patternProperties: { "^x-": { type: "string" } },
			dependentSchemas: { credit_card: { type: "object" } },
			items: { type: "object" },
			contains: { type: "string" },
			propertyNames: { type: "string" },
			not: { type: "null" },
			if: { type: "string" },
			then: { type: "number" },
			else: { type: "boolean" },
		};
		const out = normalizeGeminiSchema(schema);
		expect(out.allOf).toEqual([{ type: "STRING" }]);
		expect(out.oneOf).toEqual([{ type: "NUMBER" }]);
		expect(out.anyOf).toEqual([{ type: "BOOLEAN" }]);
		expect(out.$defs).toEqual({ Item: { type: "OBJECT" } });
		expect(out.definitions).toEqual({ Legacy: { type: "ARRAY" } });
		expect(out.additionalProperties).toEqual({ type: "STRING" });
		expect(out.unevaluatedProperties).toEqual({ type: "INTEGER" });
		expect(out.patternProperties).toEqual({ "^x-": { type: "STRING" } });
		expect(out.dependentSchemas).toEqual({
			credit_card: { type: "OBJECT" },
		});
		expect(out.items).toEqual({ type: "OBJECT" });
		expect(out.contains).toEqual({ type: "STRING" });
		expect(out.propertyNames).toEqual({ type: "STRING" });
		expect(out.not).toEqual({ type: "NULL" });
		expect(out.if).toEqual({ type: "STRING" });
		expect(out.then).toEqual({ type: "NUMBER" });
		expect(out.else).toEqual({ type: "BOOLEAN" });
	});

	it("never touches data that merely contains a `type` key (required / enum / const / default / examples)", () => {
		const schema = {
			type: "object",
			properties: {
				// a property literally named "type"
				type: { type: "string", enum: ["object", "string"] },
				config: {
					type: "object",
					default: { type: "array" },
					examples: [{ type: "string" }],
					const: { type: "number" },
				},
			},
			required: ["type"],
			default: { type: "number" },
			examples: [[{ type: "boolean" }]],
		};
		expect(normalizeGeminiSchema(schema)).toEqual({
			type: "OBJECT",
			properties: {
				type: { type: "STRING", enum: ["object", "string"] },
				config: {
					type: "OBJECT",
					default: { type: "array" },
					examples: [{ type: "string" }],
					const: { type: "number" },
				},
			},
			required: ["type"],
			default: { type: "number" },
			examples: [[{ type: "boolean" }]],
		});
	});

	it("keeps already-upper and unknown type values; known values match case-insensitively", () => {
		expect(normalizeGeminiSchema({ type: "STRING" })).toEqual({
			type: "STRING",
		});
		expect(normalizeGeminiSchema({ type: "Integer" })).toEqual({
			type: "INTEGER",
		});
		expect(normalizeGeminiSchema({ type: "custom" })).toEqual({
			type: "custom",
		});
	});

	// --- nullable types (design D5 "可空类型改写") ---

	it('rewrites ["string","null"] into anyOf: the non-null type with the other keywords, plus a NULL branch', () => {
		const schema = {
			type: ["string", "null"],
			description: "optional label",
			minLength: 1,
			enum: ["a", "b", null],
		};
		expect(normalizeGeminiSchema(schema)).toEqual({
			anyOf: [
				{
					type: "STRING",
					description: "optional label",
					minLength: 1,
					enum: ["a", "b", null],
				},
				{ type: "NULL" },
			],
		});
	});

	it("nullable: true with a string type → the same anyOf shape as the array form, and the key never survives", () => {
		const viaNullable = normalizeGeminiSchema({
			type: "integer",
			nullable: true,
			minimum: 0,
		});
		expect(viaNullable).toEqual({
			anyOf: [{ type: "INTEGER", minimum: 0 }, { type: "NULL" }],
		});
		expect(JSON.stringify(viaNullable)).toBe(
			JSON.stringify(
				normalizeGeminiSchema({ type: ["integer", "null"], minimum: 0 }),
			),
		);
	});

	it("emits one branch per non-null member for multi-member unions (NULL branch only when null is present)", () => {
		expect(
			normalizeGeminiSchema({
				type: ["string", "number", "null"],
				description: "d",
			}),
		).toEqual({
			anyOf: [
				{ type: "STRING", description: "d" },
				{ type: "NUMBER" },
				{ type: "NULL" },
			],
		});
		expect(
			normalizeGeminiSchema({ type: ["string", "number"], description: "d" }),
		).toEqual({
			anyOf: [{ type: "STRING", description: "d" }, { type: "NUMBER" }],
		});
	});

	it("matches the null member and the other members case-insensitively", () => {
		expect(normalizeGeminiSchema({ type: ["Integer", "NULL"] })).toEqual({
			anyOf: [{ type: "INTEGER" }, { type: "NULL" }],
		});
		expect(normalizeGeminiSchema({ type: "Null" })).toEqual({ type: "NULL" });
	});

	it("never emits a `nullable` key anywhere in the tree, whatever its value", () => {
		const out = normalizeGeminiSchema({
			type: "object",
			nullable: false,
			properties: {
				a: { type: "string", nullable: true },
				b: { type: ["boolean", "null"], nullable: false },
				c: { type: "number", nullable: "true" },
			},
			items: { type: "string", nullable: true },
		});
		const keys: string[] = [];
		collectKeys(out, keys);
		expect(keys).not.toContain("nullable");
		expect(out).toEqual({
			type: "OBJECT",
			properties: {
				a: { anyOf: [{ type: "STRING" }, { type: "NULL" }] },
				b: { anyOf: [{ type: "BOOLEAN" }, { type: "NULL" }] },
				// only the boolean true is a nullable marker; other values are
				// dropped without changing the schema
				c: { type: "NUMBER" },
			},
			items: { anyOf: [{ type: "STRING" }, { type: "NULL" }] },
		});
	});

	it("still descends into the sub-schemas hanging off a rewritten branch, nested nullable types included", () => {
		expect(
			normalizeGeminiSchema({
				type: ["object", "null"],
				properties: {
					label: { type: ["string", "null"] },
					count: { type: "integer", nullable: true },
					nested: {
						type: "array",
						items: { type: ["number", "null"], nullable: true },
					},
				},
				additionalProperties: { type: "boolean" },
				required: ["count"],
			}),
		).toEqual({
			anyOf: [
				{
					type: "OBJECT",
					properties: {
						label: { anyOf: [{ type: "STRING" }, { type: "NULL" }] },
						count: { anyOf: [{ type: "INTEGER" }, { type: "NULL" }] },
						nested: {
							type: "ARRAY",
							items: { anyOf: [{ type: "NUMBER" }, { type: "NULL" }] },
						},
					},
					additionalProperties: { type: "BOOLEAN" },
					required: ["count"],
				},
				{ type: "NULL" },
			],
		});
	});

	it("leaves `type` that is data untouched: required entries, and nullable / array-typed values inside default / examples / const", () => {
		const data = {
			default: { type: ["string", "null"], nullable: true },
			examples: [{ nullable: true }, { type: ["number", "null"] }],
			const: { nullable: false, type: "number" },
		};
		const out = normalizeGeminiSchema({
			type: ["object", "null"],
			properties: {
				// a property literally named "type" / "nullable" (their VALUES
				// are sub-schemas and are rewritten like any other)
				type: { type: ["string", "null"], enum: ["object", "string"] },
				nullable: { type: "boolean", nullable: true },
			},
			required: ["type", "nullable"],
			...data,
		});
		const first = out.anyOf[0];
		expect(first.properties).toEqual({
			type: {
				anyOf: [{ type: "STRING", enum: ["object", "string"] }, { type: "NULL" }],
			},
			nullable: { anyOf: [{ type: "BOOLEAN" }, { type: "NULL" }] },
		});
		expect(first.required).toEqual(["type", "nullable"]);
		for (const key of Object.keys(data)) {
			expect(first[key]).toEqual(data[key]);
		}
	});

	it("collapses a one-member union inline; ['null'] is just NULL", () => {
		expect(
			normalizeGeminiSchema({ type: ["string"], description: "d" }),
		).toEqual({ type: "STRING", description: "d" });
		expect(normalizeGeminiSchema({ type: ["null"], description: "d" })).toEqual(
			{ type: "NULL", description: "d" },
		);
		expect(normalizeGeminiSchema({ type: ["null", "null"] })).toEqual({
			type: "NULL",
		});
	});

	it("passes a degenerate empty `type` array through verbatim, unless nullable makes it null-only", () => {
		expect(normalizeGeminiSchema({ type: [], description: "d" })).toEqual({
			type: [],
			description: "d",
		});
		expect(
			normalizeGeminiSchema({ type: [], nullable: true, description: "d" }),
		).toEqual({ type: "NULL", description: "d" });
	});

	it("nullable: true without a type of its own wraps the whole schema as the non-null branch", () => {
		expect(
			normalizeGeminiSchema({ nullable: true, description: "d" }),
		).toEqual({ anyOf: [{ description: "d" }, { type: "NULL" }] });
		expect(
			normalizeGeminiSchema({
				nullable: true,
				anyOf: [{ type: "string" }, { type: "number" }],
			}),
		).toEqual({
			anyOf: [
				{ anyOf: [{ type: "STRING" }, { type: "NUMBER" }] },
				{ type: "NULL" },
			],
		});
	});

	it("never mutates its input, nullable forms included", () => {
		const input = {
			type: ["object", "null"],
			nullable: true,
			properties: { a: { type: ["string", "null"] } },
			items: { type: "number", nullable: true },
		};
		const snapshot = JSON.stringify(input);
		const out = normalizeGeminiSchema(input);
		expect(JSON.stringify(input)).toBe(snapshot);
		expect(out.anyOf[0].properties).not.toBe(input.properties);
		expect(out.anyOf[0].properties.a.anyOf[0]).not.toBe(input.properties.a);
	});

	it("reaches tool parameters through openaiToGeminiRequest", () => {
		const out = convert({
			messages: [user("hi")],
			tools: [
				fnTool("book", {
					type: "object",
					properties: {
						when: { type: ["string", "null"], description: "when" },
						seats: { type: "integer", nullable: true },
					},
					required: ["when"],
				}),
			],
		});
		expect(functionDeclarationsOf(out)[0].parameters).toEqual({
			type: "OBJECT",
			properties: {
				when: {
					anyOf: [{ type: "STRING", description: "when" }, { type: "NULL" }],
				},
				seats: { anyOf: [{ type: "INTEGER" }, { type: "NULL" }] },
			},
			required: ["when"],
		});
	});

	it("reaches response_format json_schema through openaiToGeminiRequest", () => {
		const out = convert({
			messages: [user("hi")],
			response_format: {
				type: "json_schema",
				json_schema: {
					name: "r",
					schema: {
						type: "object",
						properties: { note: { type: ["string", "null"] } },
					},
				},
			},
		});
		expect(generationConfigOf(out).responseJsonSchema).toEqual({
			type: "OBJECT",
			properties: {
				note: { anyOf: [{ type: "STRING" }, { type: "NULL" }] },
			},
		});
	});

	it("keeps bare booleans and draft-07 tuple items under schema-bearing keywords", () => {
		expect(
			normalizeGeminiSchema({
				additionalProperties: false,
				items: [{ type: "string" }, { type: "number" }],
			}),
		).toEqual({
			additionalProperties: false,
			items: [{ type: "STRING" }, { type: "NUMBER" }],
		});
	});

	it("copies non-schema keywords verbatim and preserves key order", () => {
		const schema = {
			title: "T",
			type: "array",
			description: "d",
			format: "date-time",
			minItems: 1,
			propertyOrdering: ["b", "a"],
			items: { type: "string" },
		};
		const out = normalizeGeminiSchema(schema);
		expect(Object.keys(out)).toEqual(Object.keys(schema));
		expect(out).toEqual({
			title: "T",
			type: "ARRAY",
			description: "d",
			format: "date-time",
			minItems: 1,
			propertyOrdering: ["b", "a"],
			items: { type: "STRING" },
		});
	});

	it("returns {} for a non-object input", () => {
		for (const input of [undefined, null, "string", 42, [], true]) {
			expect(normalizeGeminiSchema(input)).toEqual({});
		}
	});

	it("never mutates its input", () => {
		const input = {
			type: "object",
			properties: { a: { type: "string" } },
			items: { type: "number" },
		};
		const snapshot = JSON.stringify(input);
		const out = normalizeGeminiSchema(input);
		expect(JSON.stringify(input)).toBe(snapshot);
		expect(out).not.toBe(input);
		expect(out.properties).not.toBe(input.properties);
		expect(out.items).not.toBe(input.items);
	});

	// Untrusted input: the walk is recursive while JSON.parse is not, so a
	// client can send a schema nested deeper than any call stack. Without a
	// bound it threw a RangeError out of buildChannelRequest (called outside
	// the proxy route's try) → HTTP 500. Past the cap the sub-schema is copied
	// as is with one warning; everything above the cap is still normalised.
	const CAP_WARN = "[format-converter] schema nesting too deep, copied as is";

	it("does not recurse past a bounded depth: a pathologically nested schema never throws", () => {
		const MAX_DEPTH = 64;
		// Built in memory — an in-process JSON.stringify of it would itself
		// overflow, so nothing below may serialise or deep-compare it.
		const DEPTH = 100_000;
		let node: Record<string, unknown> = { type: "string" };
		for (let level = 0; level < DEPTH; level++) {
			node = { type: "object", properties: { a: node } };
		}
		const atDepth = (
			start: Record<string, unknown>,
			depth: number,
		): Record<string, unknown> => {
			let current = start;
			for (let level = 0; level < depth; level++) {
				current = (
					current.properties as Record<string, Record<string, unknown>>
				).a;
			}
			return current;
		};

		let out: Record<string, unknown> | undefined;
		expect(() => {
			out = normalizeGeminiSchema(node);
		}).not.toThrow();
		if (out === undefined) {
			throw new Error("converter returned nothing");
		}

		// every level above the cap is normalised…
		for (const depth of [0, 1, MAX_DEPTH - 2, MAX_DEPTH - 1]) {
			expect(atDepth(out, depth).type).toBe("OBJECT");
		}
	// …and the first level past it is the verbatim (shallow) copy: casing
		// as sent, a new object, its own children passed through by reference
		const capped = atDepth(out, MAX_DEPTH);
		const source = atDepth(node, MAX_DEPTH);
		expect(capped.type).toBe("object");
		expect(capped).not.toBe(source);
		expect(capped.properties).toBe(source.properties);
		// exactly one warning — the guard fires once, the tail is not walked
		expect(warnCalls.filter((call) => call[0] === CAP_WARN)).toEqual([
			[CAP_WARN, { maxDepth: MAX_DEPTH }],
		]);
		// the input is untouched
		expect(atDepth(node, 0).type).toBe("object");
	});

	it("converts a request carrying a pathologically nested schema without throwing (tools and response_format)", () => {
		let node: Record<string, unknown> = { type: "string" };
		for (let level = 0; level < 100_000; level++) {
			node = { type: "object", properties: { a: node } };
		}
		// openaiToGeminiRequest only (its output is not serialised here: the
		// body stays as deep as the client sent it)
		let out: Out | undefined;
		expect(() => {
			out = openaiToGeminiRequest({
				model: "m",
				messages: [{ role: "user", content: "hi" }],
				tools: [{ type: "function", function: { name: "f", parameters: node } }],
				response_format: { type: "json_schema", json_schema: { name: "r", schema: node } },
			} as Parameters<typeof openaiToGeminiRequest>[0]);
		}).not.toThrow();
		if (out === undefined) {
			throw new Error("converter returned nothing");
		}
		const parameters = functionDeclarationsOf(out)[0].parameters as Record<string, unknown>;
		expect(parameters.type).toBe("OBJECT");
		const responseSchema = generationConfigOf(out).responseJsonSchema as Record<string, unknown>;
		expect(responseSchema.type).toBe("OBJECT");
		// one warning per schema that hits the cap
		expect(
			warnCalls.filter((call) => call[0] === CAP_WARN),
		).toHaveLength(2);
	});
});

// --- openaiToGeminiRequest: shape and roles ---

describe("openaiToGeminiRequest — request shape and roles", () => {
	it("emits only the whitelisted top-level keys; model and stream are not part of the body", () => {
		const out = convert({
			model: "gemini-4-carbon",
			stream: true,
			messages: [user("hi")],
		});
		expect(out).toEqual(HI_ONLY);
		expect(warnCalls).toEqual([]);
	});

	it("emits the keys in the contract order when every section is present", () => {
		const out = convert({
			messages: [{ role: "system", content: "sys" }, user("hi")],
			tools: [fnTool("f")],
			tool_choice: "auto",
			max_tokens: 100,
		});
		expect(Object.keys(out)).toEqual([
			"systemInstruction",
			"contents",
			"tools",
			"toolConfig",
			"generationConfig",
		]);
	});

	it("uses lowerCamelCase keys throughout the body (API-reference casing)", () => {
		const out = convert({
			messages: [{ role: "system", content: "sys" }, user("hi")],
			tools: [fnTool("f")],
			tool_choice: { type: "function", function: { name: "f" } },
			max_completion_tokens: 64,
			top_p: 0.5,
			stop: "END",
			reasoning_effort: "low",
			response_format: { type: "json_object" },
		});
		const keys: string[] = [];
		collectKeys(out, keys);
		expect(keys).toEqual(
			expect.arrayContaining([
				"systemInstruction",
				"contents",
				"role",
				"parts",
				"text",
				"tools",
				"functionDeclarations",
				"toolConfig",
				"functionCallingConfig",
				"allowedFunctionNames",
				"generationConfig",
				"maxOutputTokens",
				"topP",
				"stopSequences",
				"responseMimeType",
				"thinkingConfig",
				"thinkingLevel",
				"includeThoughts",
			]),
		);
		expect(keys.filter((key) => key.includes("_"))).toEqual([]);
	});

	it("maps user → user and assistant → model, one content per message", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user("hi"),
					assistant("hello"),
					user("bye"),
					assistant("ok"),
				],
			}),
		);
		expect(contents).toEqual([
			{ role: "user", parts: [{ text: "hi" }] },
			{ role: "model", parts: [{ text: "hello" }] },
			{ role: "user", parts: [{ text: "bye" }] },
			{ role: "model", parts: [{ text: "ok" }] },
		]);
	});

	it("never emits a role other than user / model, whatever the inbound roles", () => {
		const contents = contentsOf(
			convert({
				messages: [
					{ role: "system", content: "s" },
					{ role: "developer", content: "d" },
					{ role: "function", name: "f", content: "42" },
					{ role: "weird", content: "huh" },
					assistantWithCalls(toolCall("call_0", "f")),
					toolResult("call_0", "42"),
				],
			}),
		);
		expect(contents.map((content) => content.role)).toEqual([
			"user",
			"user",
			"model",
			"user",
		]);
		// an unknown role is treated as user, like the Anthropic leg
		expect(contents[1]).toEqual({ role: "user", parts: [{ text: "huh" }] });
	});

	it("an assistant message with empty content and no tool calls produces no content", () => {
		for (const content of ["", null, undefined, []]) {
			const contents = contentsOf(
				convert({
					messages: [
						user("hi"),
						{ role: "assistant", content },
						assistant("ok"),
					],
				}),
			);
			expect(contents).toEqual([
				{ role: "user", parts: [{ text: "hi" }] },
				{ role: "model", parts: [{ text: "ok" }] },
			]);
		}
	});

	it("converts assistant text-part arrays and puts text before tool calls", () => {
		const contents = contentsOf(
			convert({
				messages: [
					{
						role: "assistant",
						content: [{ type: "text", text: "part" }],
					},
					{
						role: "assistant",
						content: "checking",
						reasoning_content: "hidden reasoning",
						tool_calls: [toolCall("call_0", "f")],
					},
				],
			}),
		);
		// reasoning_content is not replayed as text. No user content at all →
		// both model contents are the current turn → the call gets the dummy.
		expect(contents).toEqual([
			{ role: "model", parts: [{ text: "part" }] },
			{
				role: "model",
				parts: [
					{ text: "checking" },
					{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
				],
			},
		]);
	});

	it("a fully dropped or empty user content falls back to one empty text part", () => {
		for (const content of ["", null, undefined, [], [{ type: "bogus" }]]) {
			expect(convert({ messages: [user(content)] })).toEqual({
				contents: [{ role: "user", parts: [{ text: "" }] }],
			});
		}
		expect(
			findWarn("[format-converter] dropped unknown content part", "partType", "bogus"),
		).toBeTruthy();
	});

	it("messages missing / not an array / non-object entries → contents: []", () => {
		for (const messages of [undefined, "not-an-array", [null, 42, "x"], []]) {
			expect(convert({ messages })).toEqual({ contents: [] });
		}
	});
});

// --- openaiToGeminiRequest: system instruction ---

describe("openaiToGeminiRequest — systemInstruction", () => {
	it("hoists system and developer messages into one text part, joined with blank lines (multi-system join)", () => {
		const out = convert({
			messages: [
				{ role: "system", content: "A" },
				user("hi"),
				{ role: "developer", content: "B" },
				{
					role: "system",
					content: [
						{ type: "text", text: "C1" },
						{ type: "text", text: "C2" },
					],
				},
				assistant("ok"),
			],
		});
		expect(out.systemInstruction).toEqual({
			parts: [{ text: "A\n\nB\n\nC1\nC2" }],
		});
		// hoisted messages leave no content behind
		expect(contentsOf(out)).toEqual([
			{ role: "user", parts: [{ text: "hi" }] },
			{ role: "model", parts: [{ text: "ok" }] },
		]);
	});

	it("omits systemInstruction when there is no system text or when it is blank", () => {
		expect(convert({ messages: [user("hi")] })).not.toHaveProperty(
			"systemInstruction",
		);
		for (const content of ["   ", null, [], ""]) {
			expect(
				convert({
					messages: [{ role: "system", content }, user("hi")],
				}),
			).toEqual(HI_ONLY);
		}
	});
});

// --- openaiToGeminiRequest: multimodal parts ---

describe("openaiToGeminiRequest — multimodal parts", () => {
	it("http(s) image_url → fileData.fileUri, without a mimeType (string and object forms)", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user([
						{ type: "image_url", image_url: "https://img.example/cat.jpg" },
						{
							type: "image_url",
							image_url: { url: "http://img.example/dog.png", detail: "low" },
						},
					]),
				],
			}),
		);
		expect(contents[0].parts).toEqual([
			{ fileData: { fileUri: "https://img.example/cat.jpg" } },
			{ fileData: { fileUri: "http://img.example/dog.png" } },
		]);
		expect(warnCalls).toEqual([]);
	});

	it("data URL image → inlineData with mimeType + data", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user([
						{ type: "text", text: "look" },
						{ type: "image_url", image_url: { url: PNG_DATA_URL } },
						{ type: "text", text: "now" },
					]),
				],
			}),
		);
		expect(contents[0].parts).toEqual([
			{ text: "look" },
			{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
			{ text: "now" },
		]);
	});

	it("drops a non-image data URL and unusable image_url parts with a warn", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user([
						{
							type: "image_url",
							image_url: { url: "data:text/plain;base64,aGk=" },
						},
						{ type: "image_url", image_url: { url: "" } },
						{ type: "image_url", image_url: { url: "ftp://x/a.png" } },
						{ type: "image_url", image_url: { detail: "low" } },
						{ type: "image_url" },
						{ type: "image_url", image_url: PNG_DATA_URL },
					]),
				],
			}),
		);
		expect(contents[0].parts).toEqual([
			{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
		]);
		expect(
			findWarn(
				"[format-converter] dropped unusable image_url part",
				"reason",
				"unsupported_url_scheme_or_media_type",
			),
		).toBeTruthy();
		expect(
			findWarn(
				"[format-converter] dropped unusable image_url part",
				"reason",
				"missing_url",
			),
		).toBeTruthy();
	});

	it("input_audio → inlineData (format → audio/<format>; a data URL carries its own media type)", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user([
						{
							type: "input_audio",
							input_audio: { data: "UklGRg==", format: "wav" },
						},
						{
							type: "input_audio",
							input_audio: { data: "//uQx", format: "MP3" },
						},
						{
							type: "input_audio",
							input_audio: {
								data: "data:audio/ogg;base64,T0dG",
								format: "wav",
							},
						},
					]),
				],
			}),
		);
		expect(contents[0].parts).toEqual([
			{ inlineData: { mimeType: "audio/wav", data: "UklGRg==" } },
			{ inlineData: { mimeType: "audio/mp3", data: "//uQx" } },
			{ inlineData: { mimeType: "audio/ogg", data: "T0dG" } },
		]);
		expect(warnCalls).toEqual([]);
	});

	it("drops an input_audio part without data or without a usable format", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user([
						{ type: "input_audio", input_audio: { format: "wav" } },
						{ type: "input_audio", input_audio: { data: "UklGRg==" } },
						{
							type: "input_audio",
							input_audio: { data: "UklGRg==", format: "  " },
						},
						{ type: "input_audio", input_audio: "not-an-object" },
					]),
				],
			}),
		);
		expect(contents[0].parts).toEqual([{ text: "" }]);
		expect(
			findWarn(
				"[format-converter] dropped unusable input_audio part",
				"reason",
				"missing_data",
			),
		).toBeTruthy();
		expect(
			findWarn(
				"[format-converter] dropped unusable input_audio part",
				"reason",
				"unsupported_audio_format",
			),
		).toBeTruthy();
	});

	it("file → inlineData base64 PDF (data URL, or raw base64 with a .pdf filename)", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user([
						{
							type: "file",
							file: {
								filename: "doc.pdf",
								file_data: "data:application/pdf;base64,JVBERi0=",
							},
						},
						{
							type: "file",
							file: { filename: "RAW.PDF", file_data: "JVBERi0xLjQK" },
						},
					]),
				],
			}),
		);
		expect(contents[0].parts).toEqual([
			{ inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } },
			{ inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQK" } },
		]);
		expect(warnCalls).toEqual([]);
	});

	it("drops any other file (file_id only, non-PDF, base64 without a .pdf name) with a warn", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user([
						{ type: "file", file: { file_id: "file-123", filename: "doc.pdf" } },
						{
							type: "file",
							file: {
								filename: "notes.txt",
								file_data: "data:text/plain;base64,aGk=",
							},
						},
						{
							type: "file",
							file: {
								filename: "doc.pdf",
								file_data: "data:image/png;base64,aGk=",
							},
						},
						{ type: "file", file: { file_data: "JVBERi0=" } },
						{ type: "file" },
					]),
				],
			}),
		);
		expect(contents[0].parts).toEqual([{ text: "" }]);
		expect(
			findWarn(
				"[format-converter] dropped unusable file part",
				"reason",
				"only_base64_pdf_is_supported",
			),
		).toBeTruthy();
	});

	it("drops unknown part types with a warn and degrades non-string text to an empty string", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user([
						{ type: "text", text: "kept" },
						{ type: "text", text: 42 },
						{ type: "refusal", refusal: "no" },
						{ type: "video_url", video_url: { url: "https://x/v" } },
						null,
					]),
				],
			}),
		);
		expect(contents[0].parts).toEqual([{ text: "kept" }, { text: "" }]);
		expect(
			findWarn(
				"[format-converter] dropped unknown content part",
				"partType",
				"refusal",
			),
		).toBeTruthy();
		expect(
			findWarn(
				"[format-converter] dropped unknown content part",
				"partType",
				"video_url",
			),
		).toBeTruthy();
		expect(warnCalls).toHaveLength(2);
	});
});

// --- openaiToGeminiRequest: tools and tool_choice ---

describe("openaiToGeminiRequest — tools and toolConfig", () => {
	it("maps function tools into one functionDeclarations list with a normalised schema", () => {
		const out = convert({
			messages: [user("hi")],
			tools: [
				{
					type: "function",
					function: {
						name: "get_weather",
						description: "Weather by city",
						parameters: {
							type: "object",
							properties: {
								city: { type: "string" },
								days: { type: "integer" },
							},
							required: ["city"],
						},
						strict: true,
					},
				},
			],
		});
		expect(out.tools).toEqual([
			{
				functionDeclarations: [
					{
						name: "get_weather",
						description: "Weather by city",
						parameters: {
							type: "OBJECT",
							properties: {
								city: { type: "STRING" },
								days: { type: "INTEGER" },
							},
							required: ["city"],
						},
					},
				],
			},
		]);
		// `strict` has no Gemini mapping
		expect(JSON.stringify(out.tools)).not.toContain("strict");
		expect(out).not.toHaveProperty("toolConfig");
		expect(warnCalls).toEqual([]);
	});

	it("leaves `parameters` absent when the client supplied no schema object", () => {
		const out = convert({
			messages: [user("hi")],
			tools: [
				fnTool("no_params"),
				{
					type: "function",
					function: { name: "null_params", parameters: null },
				},
				{
					type: "function",
					function: { name: "bad_params", parameters: "x" },
				},
			],
		});
		expect(functionDeclarationsOf(out)).toEqual([
			{ name: "no_params" },
			{ name: "null_params" },
			{ name: "bad_params" },
		]);
	});

	it("drops non-function tools and nameless declarations with a warn", () => {
		const out = convert({
			messages: [user("hi")],
			tools: [
				{ type: "web_search_preview" },
				{ type: "function", function: { description: "no name" } },
				{
					type: "function",
					function: { name: "keep", parameters: { type: "object" } },
				},
			],
		});
		expect(functionDeclarationsOf(out)).toEqual([
			{ name: "keep", parameters: { type: "OBJECT" } },
		]);
		expect(
			findWarn(
				"[format-converter] dropped unsupported tool",
				"toolType",
				"web_search_preview",
			),
		).toBeTruthy();
		expect(
			findWarn(
				"[format-converter] dropped unusable tool",
				"reason",
				"missing_function_name",
			),
		).toBeTruthy();
	});

	it("emits neither tools nor toolConfig when nothing usable is declared", () => {
		const out = convert({
			messages: [user("hi")],
			tools: [{ type: "web_search_preview" }],
			tool_choice: "required",
		});
		expect(out).toEqual(HI_ONLY);
	});

	it("maps tool_choice: auto → AUTO, required → ANY, none → NONE (tools are still sent)", () => {
		const modes: Array<[unknown, string]> = [
			["auto", "AUTO"],
			["required", "ANY"],
			["none", "NONE"],
		];
		for (const [toolChoice, mode] of modes) {
			const out = convert({
				messages: [user("hi")],
				tools: [fnTool("f")],
				tool_choice: toolChoice,
			});
			expect(out.toolConfig).toEqual({ functionCallingConfig: { mode } });
			expect(functionDeclarationsOf(out)).toEqual([{ name: "f" }]);
			// NONE forbids calls but the declarations stay in the request
			expect(out.tools).toHaveLength(1);
		}
	});

	it("maps a named function tool_choice to ANY + allowedFunctionNames", () => {
		const out = convert({
			messages: [user("hi")],
			tools: [fnTool("f"), fnTool("g")],
			tool_choice: { type: "function", function: { name: "g" } },
		});
		expect(out.toolConfig).toEqual({
			functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["g"] },
		});
	});

	it("warns and drops an unsupported tool_choice (unknown mode, function without a name)", () => {
		for (const toolChoice of ["sometimes", { type: "function", function: {} }, 7]) {
			const out = convert({
				messages: [user("hi")],
				tools: [fnTool("f")],
				tool_choice: toolChoice,
			});
			expect(out).not.toHaveProperty("toolConfig");
		}
		expect(
			findWarn(
				"[format-converter] dropped unsupported tool_choice",
				"toolChoiceType",
				"sometimes",
			),
		).toBeTruthy();
		expect(
			findWarn(
				"[format-converter] dropped unsupported tool_choice",
				"toolChoiceType",
				"function",
			),
		).toBeTruthy();
	});
});

// --- openaiToGeminiRequest: reasoning_effort → thinkingLevel ---

describe("openaiToGeminiRequest — reasoning_effort → thinkingLevel", () => {
	const LEVELS = [
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	] as const;

	it("maps every level verbatim onto the API-reference UPPER-CASE enum (whole table, no clamping)", () => {
		const table: Record<string, unknown> = {};
		for (const effort of LEVELS) {
			table[effort] = (thinkingConfigOf(effort) as Record<string, unknown>)
				.thinkingLevel;
		}
		// `minimal` is emitted as MINIMAL — never clamped into another level;
		// `max` shares xhigh's level (design D5)
		expect(table).toEqual({
			minimal: "MINIMAL",
			low: "LOW",
			medium: "MEDIUM",
			high: "HIGH",
			xhigh: "XHIGH",
			max: "XHIGH",
		});
	});

	it("emits exactly { thinkingLevel, includeThoughts: true } per level and never a thinkingBudget", () => {
		for (const effort of LEVELS) {
			expect(thinkingConfigOf(effort)).toEqual({
				thinkingLevel: expect.stringMatching(/^[A-Z]+$/),
				includeThoughts: true,
			});
			// no clamp against max_tokens either: the level and the client's
			// max tokens both travel untouched
			const out = convert({
				messages: [user("hi")],
				reasoning_effort: effort,
				max_tokens: 10,
			});
			expect(generationConfigOf(out)).toEqual({
				maxOutputTokens: 10,
				thinkingConfig: thinkingConfigOf(effort),
			});
			expect(JSON.stringify(out)).not.toContain("thinkingBudget");
		}
	});

	it("snapshots the emitted enum set to the API reference (UPPER-CASE form)", () => {
		const emitted = new Set<string>();
		for (const effort of LEVELS) {
			emitted.add(
				(thinkingConfigOf(effort) as Record<string, unknown>)
					.thinkingLevel as string,
			);
		}
		expect([...emitted].sort()).toEqual([
			"HIGH",
			"LOW",
			"MEDIUM",
			"MINIMAL",
			"XHIGH",
		]);
	});

	it("sends no thinkingConfig at all when effort is absent, 'none', numeric or unknown", () => {
		const noLevel: unknown[] = [undefined, null, "none", 4096, "turbo", "", true];
		for (const effort of noLevel) {
			// no other generation field → the whole generationConfig is omitted
			expect(
				convert({ messages: [user("hi")], reasoning_effort: effort }),
			).toEqual(HI_ONLY);
			// with another generation field the key must still be absent
			const out = convert({
				messages: [user("hi")],
				max_tokens: 10,
				reasoning_effort: effort,
			});
			expect(Object.keys(generationConfigOf(out))).toEqual([
				"maxOutputTokens",
			]);
			expect(Object.hasOwn(generationConfigOf(out), "thinkingConfig")).toBe(
				false,
			);
		}
	});

	it("an Anthropic-style client `thinking` object is not a carrier", () => {
		expect(
			convert({
				messages: [user("hi")],
				thinking: { type: "enabled", budget_tokens: 2048 },
			}),
		).toEqual(HI_ONLY);
	});

	it("reads reasoning.effort and reasoningEffort through extractReasoningEffort; the direct field wins", () => {
		expect(
			convert({ messages: [user("hi")], reasoning: { effort: "medium" } })
				.generationConfig,
		).toEqual({
			thinkingConfig: { thinkingLevel: "MEDIUM", includeThoughts: true },
		});
		expect(
			convert({ messages: [user("hi")], reasoningEffort: "xhigh" })
				.generationConfig,
		).toEqual({
			thinkingConfig: { thinkingLevel: "XHIGH", includeThoughts: true },
		});
		expect(
			convert({
				messages: [user("hi")],
				reasoning_effort: "low",
				reasoning: { effort: "high" },
			}).generationConfig,
		).toEqual({
			thinkingConfig: { thinkingLevel: "LOW", includeThoughts: true },
		});
	});

	it("still maps effort when max_tokens is absent and never defaults maxOutputTokens", () => {
		const out = convert({ messages: [user("hi")], reasoning_effort: "low" });
		expect(out.generationConfig).toEqual({
			thinkingConfig: { thinkingLevel: "LOW", includeThoughts: true },
		});
		expect(generationConfigOf(out)).not.toHaveProperty("maxOutputTokens");
	});

	it("keeps temperature / topP / maxOutputTokens next to thinkingConfig (no sampling strip)", () => {
		expect(
			convert({
				messages: [user("hi")],
				reasoning_effort: "high",
				temperature: 0.3,
				top_p: 0.9,
				max_tokens: 500,
			}).generationConfig,
		).toEqual({
			maxOutputTokens: 500,
			temperature: 0.3,
			topP: 0.9,
			thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
		});
	});
});

// --- openaiToGeminiRequest: generationConfig ---

describe("openaiToGeminiRequest — generationConfig", () => {
	it("max_completion_tokens wins over max_tokens; absent → no maxOutputTokens at all (no default)", () => {
		expect(
			generationConfigOf(
				convert({
					messages: [user("hi")],
					max_completion_tokens: 200,
					max_tokens: 100,
				}),
			),
		).toEqual({ maxOutputTokens: 200 });
		expect(
			generationConfigOf(convert({ messages: [user("hi")], max_tokens: 100 })),
		).toEqual({ maxOutputTokens: 100 });
		expect(convert({ messages: [user("hi")] })).toEqual(HI_ONLY);
		// a null max_completion_tokens falls back to max_tokens
		expect(
			generationConfigOf(
				convert({
					messages: [user("hi")],
					max_completion_tokens: null,
					max_tokens: 100,
				}),
			),
		).toEqual({ maxOutputTokens: 100 });
	});

	it("passes temperature / top_p / stop through as-is (stop string → stopSequences list)", () => {
		expect(
			generationConfigOf(
				convert({
					messages: [user("hi")],
					temperature: 0.7,
					top_p: 0.9,
					stop: "END",
				}),
			),
		).toEqual({ temperature: 0.7, topP: 0.9, stopSequences: ["END"] });
		expect(
			generationConfigOf(
				convert({ messages: [user("hi")], stop: ["END", "STOP"] }),
			),
		).toEqual({ stopSequences: ["END", "STOP"] });
	});

	it("does not send an empty stopSequences", () => {
		for (const stop of ["", [], undefined, null]) {
			expect(convert({ messages: [user("hi")], stop })).toEqual(HI_ONLY);
		}
	});

	it("response_format json_schema → responseMimeType + normalised responseJsonSchema (name / strict dropped)", () => {
		const out = convert({
			messages: [user("hi")],
			response_format: {
				type: "json_schema",
				json_schema: {
					name: "weather_answer",
					strict: true,
					schema: {
						type: "object",
						properties: {
							answer: { type: "string" },
							score: { type: "number" },
						},
						required: ["answer"],
					},
				},
			},
		});
		expect(generationConfigOf(out)).toEqual({
			responseMimeType: "application/json",
			responseJsonSchema: {
				type: "OBJECT",
				properties: {
					answer: { type: "STRING" },
					score: { type: "NUMBER" },
				},
				required: ["answer"],
			},
		});
		const serialized = JSON.stringify(generationConfigOf(out));
		expect(serialized).not.toContain("weather_answer");
		expect(serialized).not.toContain("strict");
	});

	it("response_format json_schema without a usable schema → responseJsonSchema: {}", () => {
		for (const jsonSchema of [undefined, null, "x", { name: "n" }]) {
			expect(
				generationConfigOf(
					convert({
						messages: [user("hi")],
						response_format: { type: "json_schema", json_schema: jsonSchema },
					}),
				),
			).toEqual({
				responseMimeType: "application/json",
				responseJsonSchema: {},
			});
		}
	});

	it("response_format json_object → responseMimeType only", () => {
		expect(
			generationConfigOf(
				convert({
					messages: [user("hi")],
					response_format: { type: "json_object" },
				}),
			),
		).toEqual({ responseMimeType: "application/json" });
	});

	it("response_format text / unknown / absent → nothing", () => {
		for (const responseFormat of [
			{ type: "text" },
			{ type: "xml" },
			"json_object",
			undefined,
			null,
		]) {
			expect(
				convert({ messages: [user("hi")], response_format: responseFormat }),
			).toEqual(HI_ONLY);
		}
	});
});

// --- openaiToGeminiRequest: tool call round-trip ---

describe("openaiToGeminiRequest — tool call round-trip", () => {
	it("parallel tool calls → ONE user content with an equal number of functionResponse parts right after the model content, in tool_calls order", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user("weather?"),
					assistantWithCalls(
						toolCall("call_0", "get_weather", { city: "Paris" }),
						toolCall("call_1", "get_time", { tz: "UTC" }),
						toolCall("call_2", "get_news"),
					),
					// results arrive out of order
					toolResult("call_1", "12:00"),
					toolResult("call_2", "headline"),
					toolResult("call_0", "sunny"),
					assistant("It is sunny in Paris at 12:00."),
				],
			}),
		);
		// After the last plain user content both model contents are the current
		// turn; only the first functionCall part of the call content gets the
		// dummy, the two other calls of the parallel triple stay bare.
		expect(contents).toEqual([
			{ role: "user", parts: [{ text: "weather?" }] },
			{
				role: "model",
				parts: [
					{
						functionCall: { name: "get_weather", args: { city: "Paris" } },
						thoughtSignature: DUMMY,
					},
					{ functionCall: { name: "get_time", args: { tz: "UTC" } } },
					{ functionCall: { name: "get_news", args: {} } },
				],
			},
			{
				role: "user",
				parts: [
					{
						functionResponse: {
							name: "get_weather",
							response: { content: "sunny" },
						},
					},
					{
						functionResponse: {
							name: "get_time",
							response: { content: "12:00" },
						},
					},
					{
						functionResponse: {
							name: "get_news",
							response: { content: "headline" },
						},
					},
				],
			},
			{ role: "model", parts: [{ text: "It is sunny in Paris at 12:00." }] },
		]);
		// shape invariants: every call in the model content, an equal number of
		// responses in exactly one user content directly after it, never interleaved
		const modelContent = contents[1];
		const responseContent = contents[2];
		expect(
			modelContent.parts.map((part) => Object.keys(part)),
		).toEqual([["functionCall", "thoughtSignature"], ["functionCall"], ["functionCall"]]);
		expect(responseContent.role).toBe("user");
		expect(
			responseContent.parts.map((part) => Object.keys(part)),
		).toEqual([["functionResponse"], ["functionResponse"], ["functionResponse"]]);
		expect(responseContent.parts).toHaveLength(modelContent.parts.length);
		expect(warnCalls).toEqual([]);
	});

	it("holds a user message that sits between the calls and their results, so the pair is never split", () => {
		// the chat hub emits an anthropic user turn's text before its
		// tool_result messages — the functionResponse content must still come
		// directly after the model content that made the calls
		const contents = contentsOf(
			convert({
				messages: [
					user("weather?"),
					assistantWithCalls(toolCall("call_0", "get_weather"), toolCall("call_1", "get_time")),
					user("take your time"),
					toolResult("call_1", "12:00"),
					toolResult("call_0", "sunny"),
					assistant("Done."),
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
		expect(contents[2].parts).toEqual([
			{
				functionResponse: {
					name: "get_weather",
					response: { content: "sunny" },
				},
			},
			{
				functionResponse: {
					name: "get_time",
					response: { content: "12:00" },
				},
			},
		]);
		expect(contents[3]).toEqual({
			role: "user",
			parts: [{ text: "take your time" }],
		});
		expect(warnCalls).toEqual([]);
	});

	it("accepts the chat hub's real output for an anthropic tool loop (text block before the tool results)", () => {
		// anthropicToOpenaiRequest emits a user turn's text BEFORE its
		// tool_result messages and in block order — the functionResponse content
		// must still be one user content directly after the model content, in
		// tool_calls order, with the text after it
		const chatBody = anthropicToOpenaiRequest({
			model: "m",
			max_tokens: 1024,
			system: "You are terse.",
			tools: [
				{
					name: "get_weather",
					description: "d",
					input_schema: {
						type: "object",
						properties: { city: { type: "string" } },
						required: ["city"],
					},
				},
			],
			messages: [
				{ role: "user", content: "weather in Paris?" },
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "toolu_a",
							name: "get_weather",
							input: { city: "Paris" },
						},
						{
							type: "tool_use",
							id: "toolu_b",
							name: "get_time",
							input: { tz: "UTC" },
						},
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_b", content: "12:00" },
						{ type: "tool_result", tool_use_id: "toolu_a", content: "sunny" },
						{ type: "text", text: "thanks" },
					],
				},
			],
		});
		const out = openaiToGeminiRequest(chatBody);
		// The plain chat hop carries no thought-signature carrier (only
		// anthropicToGeminiRequest attaches one), so under the tightened id rule
		// (design D5) neither side gets an id — not even for `toolu_…`. And the
		// call content sits before the last plain user content ("thanks"), a
		// historical turn: no dummy signature either.
		expect(out).toEqual({
			systemInstruction: { parts: [{ text: "You are terse." }] },
			contents: [
				{ role: "user", parts: [{ text: "weather in Paris?" }] },
				{
					role: "model",
					parts: [
						{
							functionCall: {
								name: "get_weather",
								args: { city: "Paris" },
							},
						},
						{
							functionCall: {
								name: "get_time",
								args: { tz: "UTC" },
							},
						},
					],
				},
				{
					role: "user",
					parts: [
						{
							functionResponse: {
								name: "get_weather",
								response: { content: "sunny" },
							},
						},
						{
							functionResponse: {
								name: "get_time",
								response: { content: "12:00" },
							},
						},
					],
				},
				{ role: "user", parts: [{ text: "thanks" }] },
			],
			tools: [
				{
					functionDeclarations: [
						{
							name: "get_weather",
							description: "d",
							parameters: {
								type: "OBJECT",
								properties: { city: { type: "STRING" } },
								required: ["city"],
							},
						},
					],
				},
			],
			generationConfig: { maxOutputTokens: 1024 },
		});
		expect(warnCalls).toEqual([]);
	});

	it("handles two sequential tool rounds", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user("q1"),
					assistantWithCalls(toolCall("call_0", "first")),
					toolResult("call_0", "r1"),
					user("q2"),
					assistantWithCalls(toolCall("call_1", "second")),
					toolResult("call_1", "r2"),
					assistant("done"),
				],
			}),
		);
		expect(
			contents.map((content) => [
				content.role,
				content.parts.map((part) => Object.keys(part)[0]),
			]),
		).toEqual([
			["user", ["text"]],
			["model", ["functionCall"]],
			["user", ["functionResponse"]],
			["user", ["text"]],
			["model", ["functionCall"]],
			["user", ["functionResponse"]],
			["model", ["text"]],
		]);
		expect(warnCalls).toEqual([]);
	});

	it("drops an unmatched tool_call_id with a warn", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user("weather?"),
					assistantWithCalls(toolCall("call_0", "get_weather")),
					toolResult("call_0", "sunny"),
					toolResult("call_9", "orphan"),
					toolResult("call_0", "duplicate"),
					assistant("ok"),
				],
			}),
		);
		expect(contents).toEqual([
			{ role: "user", parts: [{ text: "weather?" }] },
			{
				role: "model",
				parts: [
					{ functionCall: { name: "get_weather", args: {} }, thoughtSignature: DUMMY },
				],
			},
			{
				role: "user",
				parts: [
					{
						functionResponse: {
							name: "get_weather",
							response: { content: "sunny" },
						},
					},
				],
			},
			{ role: "model", parts: [{ text: "ok" }] },
		]);
		expect(
			findWarn(
				"[format-converter] dropped unmatched tool message",
				"toolCallId",
				"call_9",
			),
		).toBeTruthy();
	});

	it("drops a tool message that has no function-call turn to attach to", () => {
		// before any assistant message
		expect(
			contentsOf(convert({ messages: [toolResult("call_0", "x"), user("hi")] })),
		).toEqual([{ role: "user", parts: [{ text: "hi" }] }]);
		// after the previous turn was already resolved
		const contents = contentsOf(
			convert({
				messages: [
					user("q"),
					assistantWithCalls(toolCall("call_0", "f")),
					toolResult("call_0", "r"),
					assistant("ok"),
					toolResult("call_0", "late"),
					assistant("end"),
				],
			}),
		);
		expect(contents.map((content) => content.role)).toEqual([
			"user",
			"model",
			"user",
			"model",
			"model",
		]);
		expect(
			findWarn(
				"[format-converter] dropped unmatched tool message",
				"toolCallId",
				"call_0",
			),
		).toBeTruthy();
	});

	it("matches a tool result against the nearest preceding assistant turn only", () => {
		const contents = contentsOf(
			convert({
				messages: [
					user("q"),
					assistantWithCalls(toolCall("call_0", "first")),
					assistantWithCalls(toolCall("call_1", "second")),
					toolResult("call_0", "late"),
					toolResult("call_1", "ok"),
					assistant("done"),
				],
			}),
		);
		// Both call contents follow the last plain user content: each is a step
		// of the current turn and each first functionCall part gets the dummy.
		expect(contents).toEqual([
			{ role: "user", parts: [{ text: "q" }] },
			{
				role: "model",
				parts: [{ functionCall: { name: "first", args: {} }, thoughtSignature: DUMMY }],
			},
			{
				role: "model",
				parts: [{ functionCall: { name: "second", args: {} }, thoughtSignature: DUMMY }],
			},
			{
				role: "user",
				parts: [
					{
						functionResponse: { name: "second", response: { content: "ok" } },
					},
				],
			},
			{ role: "model", parts: [{ text: "done" }] },
		]);
		expect(
			findWarn(
				"[format-converter] dropped unmatched tool message",
				"toolCallId",
				"call_0",
			),
		).toBeTruthy();
	});

	it("keeps only the first result for a repeated tool_call_id (warn on the repeat)", () => {
		const contents = contentsOf(
			convert({
				messages: [
					assistantWithCalls(toolCall("call_0", "f")),
					toolResult("call_0", "first"),
					toolResult("call_0", "second"),
					assistant("done"),
				],
			}),
		);
		expect(contents[1]).toEqual({
			role: "user",
			parts: [
				{ functionResponse: { name: "f", response: { content: "first" } } },
			],
		});
		expect(
			findWarn(
				"[format-converter] dropped duplicate tool message",
				"toolCallId",
				"call_0",
			),
		).toBeTruthy();
	});

	it("writes an upstream id to both functionCall.id and functionResponse.id — only when the message carries a signature carrier", () => {
		// Id replay (design D5, tightened 2026-11-26): a non-gateway id is written
		// only when the assistant message decoded a thought-signature carrier.
		const withCarrier = (id: string, value = "SIG") => ({
			...assistantWithCalls(toolCall(id, "f")),
			thought_signature: encodeThoughtSignatureCarrier([
				{ slot: "fc", id, value },
			]),
		});
		const contents = contentsOf(
			convert({
				messages: [withCarrier("fc_7f3a"), toolResult("fc_7f3a", "42"), assistant("done")],
			}),
		);
		expect(contents[0].parts).toEqual([
			{ functionCall: { name: "f", args: {}, id: "fc_7f3a" }, thoughtSignature: "SIG" },
		]);
		expect(contents[1].parts).toEqual([
			{
				functionResponse: {
					name: "f",
					response: { content: "42" },
					id: "fc_7f3a",
				},
			},
		]);
		expect(warnCalls).toEqual([]);
		// The very same history without a carrier: neither side gets the id.
		const bare = contentsOf(
			convert({
				messages: [
					assistantWithCalls(toolCall("fc_7f3a", "f")),
					toolResult("fc_7f3a", "42"),
					assistant("done"),
				],
			}),
		);
		expect(bare[0].parts).toEqual([
			{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
		]);
		expect(bare[1].parts).toEqual([
			{ functionResponse: { name: "f", response: { content: "42" } } },
		]);
	});

	it("writes a gateway-generated `call_<n>` id to neither side", () => {
		for (const id of ["call_0", "call_17", "call_000"]) {
			const contents = contentsOf(
				convert({
					messages: [
						assistantWithCalls(toolCall(id, "f")),
						toolResult(id, "42"),
						assistant("done"),
					],
				}),
			);
			// (the dummy signature is the current-turn fallback, not an id)
			expect(contents[0].parts).toEqual([
				{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
			]);
			expect(contents[1].parts).toEqual([
				{ functionResponse: { name: "f", response: { content: "42" } } },
			]);
		}
	});

	it("treats only the exact gateway form (call_ + digits) as generated — lookalikes are upstream ids", () => {
		for (const id of ["call_abc1", "call_1x", "call_", "toolu_01ABC", "Call_1"]) {
			const contents = contentsOf(
				convert({
					messages: [
						{
							...assistantWithCalls(toolCall(id, "f")),
							thought_signature: encodeThoughtSignatureCarrier([
								{ slot: "fc", id, value: "SIG" },
							]),
						},
						toolResult(id, "42"),
						assistant("done"),
					],
				}),
			);
			expect(contents[0].parts[0].functionCall).toEqual({
				name: "f",
				args: {},
				id,
			});
			expect(contents[1].parts[0].functionResponse).toEqual({
				name: "f",
				response: { content: "42" },
				id,
			});
		}
	});

	it("never invents ids: a tool call without an id is emitted without one and cannot be matched", () => {
		const contents = contentsOf(
			convert({
				messages: [
					assistantWithCalls({
						type: "function",
						function: { name: "f", arguments: "{}" },
					}),
					{ role: "tool", content: "42" },
					assistant("done"),
				],
			}),
		);
		expect(contents[0].parts).toEqual([
			{ functionCall: { name: "f", args: {} }, thoughtSignature: DUMMY },
		]);
		expect(contents).toHaveLength(2);
		expect(
			findWarn("[format-converter] dropped unmatched tool message", "toolCallId", ""),
		).toBeTruthy();
	});

	it("replays functionCall args from the arguments string; unusable args degrade to {}", () => {
		const contents = contentsOf(
			convert({
				messages: [
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{ type: "function", function: { name: "a", arguments: "{\"x\":1,\"y\":[true,null]}" } },
							{ type: "function", function: { name: "b", arguments: "not json" } },
							{ type: "function", function: { name: "c", arguments: "[1,2]" } },
							{ type: "function", function: { name: "d", arguments: "" } },
							{ type: "function", function: { name: "e" } },
							{ type: "function", function: { name: "f", arguments: { x: 1 } } },
						],
					},
					assistant("done"),
				],
			}),
		);
		expect(contents[0].parts).toEqual([
			{ functionCall: { name: "a", args: { x: 1, y: [true, null] } }, thoughtSignature: DUMMY },
			{ functionCall: { name: "b", args: {} } },
			{ functionCall: { name: "c", args: {} } },
			{ functionCall: { name: "d", args: {} } },
			{ functionCall: { name: "e", args: {} } },
			{ functionCall: { name: "f", args: { x: 1 } } },
		]);
	});

	it("drops a tool_call without a function name with a warn", () => {
		const contents = contentsOf(
			convert({
				messages: [
					assistantWithCalls(
						{ id: "call_0", type: "function", function: { arguments: "{}" } },
						toolCall("call_1", "keep"),
					),
					toolResult("call_0", "orphan"),
					assistant("done"),
				],
			}),
		);
		// The first functionCall part of the built content is "keep" (the nameless
		// one is dropped before it) — that is the part the dummy lands on.
		expect(contents[0].parts).toEqual([
			{ functionCall: { name: "keep", args: {} }, thoughtSignature: DUMMY },
		]);
		expect(
			findWarn(
				"[format-converter] dropped unusable tool_call",
				"reason",
				"missing_function_name",
			),
		).toBeTruthy();
	});

	it("keeps tool result text: a string as-is, text parts concatenated, anything else empty", () => {
		const contents = contentsOf(
			convert({
				messages: [
					assistantWithCalls(
						toolCall("call_0", "s"),
						toolCall("call_1", "p"),
						toolCall("call_2", "o"),
						toolCall("call_3", "n"),
					),
					toolResult("call_0", "plain"),
					toolResult("call_1", [
						{ type: "text", text: "a" },
						{ type: "text", text: "b" },
					]),
					toolResult("call_2", [{ type: "image_url", image_url: { url: "x" } }]),
					toolResult("call_3", null),
					assistant("done"),
				],
			}),
		);
		expect(contents[1].parts).toEqual([
			{ functionResponse: { name: "s", response: { content: "plain" } } },
			{ functionResponse: { name: "p", response: { content: "ab" } } },
			{ functionResponse: { name: "o", response: { content: "" } } },
			{ functionResponse: { name: "n", response: { content: "" } } },
		]);
	});

	it("does not mutate the input body", () => {
		const body = {
			messages: [
				{ role: "system", content: "sys" },
				user([{ type: "text", text: "hi" }]),
				assistantWithCalls(toolCall("call_0", "f")),
				toolResult("call_0", "42"),
			],
			tools: [
				{
					type: "function",
					function: {
						name: "f",
						parameters: { type: "object", properties: { a: { type: "string" } } },
					},
				},
			],
			response_format: {
				type: "json_schema",
				json_schema: { name: "n", schema: { type: "object" } },
			},
		};
		const snapshot = JSON.stringify(body);
		convert(body);
		expect(JSON.stringify(body)).toBe(snapshot);
	});
});

// --- openaiToGeminiRequest: unknown / gemini-shaped fields ---

describe("openaiToGeminiRequest — unknown and gemini-shaped fields", () => {
	it("drops unknown chat fields silently and warns once for client-supplied gemini-shaped fields", () => {
		const out = convert({
			messages: [user("hi")],
			safetySettings: [
				{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
			],
			systemInstruction: { parts: [{ text: "not merged" }] },
			generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
			n: 2,
			seed: 7,
			logprobs: true,
			user: "u1",
			parallel_tool_calls: false,
			presence_penalty: 0.5,
		});
		expect(out).toEqual(HI_ONLY);
		expect(warnCalls).toHaveLength(1);
		const payload = findWarn(
			"[format-converter] dropped gemini-shaped request fields",
		);
		expect(payload).toBeTruthy();
		expect([...((payload?.fields as string[]) ?? [])].sort()).toEqual([
			"generationConfig",
			"safetySettings",
			"systemInstruction",
		]);
	});

	it("null-valued gemini-shaped fields are nothing to report", () => {
		const out = convert({
			messages: [user("hi")],
			safetySettings: null,
			contents: undefined,
		});
		expect(out).toEqual(HI_ONLY);
		expect(warnCalls).toEqual([]);
	});

	it("a client-supplied gemini-shaped generationConfig never leaks into the mapped one", () => {
		const out = convert({
			messages: [user("hi")],
			max_tokens: 10,
			generation_config: { topK: 40, candidateCount: 2 },
		});
		expect(generationConfigOf(out)).toEqual({ maxOutputTokens: 10 });
		const payload = findWarn(
			"[format-converter] dropped gemini-shaped request fields",
		);
		expect(payload?.fields).toEqual(["generation_config"]);
	});
});
