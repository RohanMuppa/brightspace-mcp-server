import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toolCallAnswer, v1ValidationMessage } from "../../src/tools/legacy-wire.js";

/**
 * The text of a failed argument check as MCP SDK v1 worded it. The expected
 * strings below were produced by running v1's own getParseErrorMessage
 * (SDK 1.32.2, `@modelcontextprotocol/sdk/server/zod-compat.js`) on the same
 * schema and input, not written by hand and not taken from v2.
 */
const CASES: Array<[string, z.ZodType, unknown, string]> = [
  [
    "several issues, one per line",
    z.object({ a: z.number(), b: z.string() }),
    {},
    "Invalid input: expected number, received undefined at a\nInvalid input: expected string, received undefined at b",
  ],
  [
    "a nested path",
    z.object({ user: z.object({ age: z.number() }) }),
    { user: { age: "x" } },
    "Invalid input: expected number, received string at user.age",
  ],
  [
    "an array index",
    z.object({ ids: z.array(z.number()) }),
    { ids: [1, "x"] },
    "Invalid input: expected number, received string at ids[1]",
  ],
  [
    "an array of objects",
    z.object({ items: z.array(z.object({ name: z.string() })) }),
    { items: [{ name: "ok" }, {}] },
    "Invalid input: expected string, received undefined at items[1].name",
  ],
  [
    "an issue at the root, which has no path to show",
    z.object({ a: z.number().optional() }).strict(),
    { extra: 1 },
    'Unrecognized key: "extra"',
  ],
  [
    "a coerced number that is not one",
    z.object({ courseId: z.coerce.number().int().positive() }),
    { courseId: "abc" },
    "Invalid input: expected number, received NaN at courseId",
  ],
];

const v2Failure = (tool: string) => ({
  isError: true,
  content: [{ type: "text", text: `Input validation error: Invalid arguments for tool ${tool}: whatever v2 wrote` }],
});

describe("v1ValidationMessage and toolCallAnswer", () => {
  it.each(CASES)("words %s as SDK v1 did", (_name, schema, input, expected) => {
    const parsed = schema.safeParse(input);
    if (parsed.success) throw new Error("the case must fail validation");
    expect(v1ValidationMessage(parsed.error.issues as never)).toBe(expected);

    const answer = toolCallAnswer("some_tool", input, schema, v2Failure("some_tool")) as any;
    expect(answer).toEqual({
      content: [
        { type: "text", text: `MCP error -32602: Input validation error: Invalid arguments for tool some_tool: ${expected}` },
      ],
      isError: true,
    });
  });

  it("leaves an answer that is not a validation failure alone", () => {
    const schema = z.object({ a: z.number() });
    const ok = { content: [{ type: "text", text: "fine" }] };
    const other = { isError: true, content: [{ type: "text", text: "Brightspace said no" }] };
    expect(toolCallAnswer("t", {}, schema, ok)).toBe(ok);
    expect(toolCallAnswer("t", {}, schema, other)).toBe(other);
  });

  it("never throws for a schema it cannot parse with, such as a raw shape", () => {
    const failure = v2Failure("t");
    expect(toolCallAnswer("t", {}, { a: z.number() }, failure)).toBe(failure);
    expect(toolCallAnswer("t", {}, undefined, failure)).toBe(failure);
    expect(toolCallAnswer("t", {}, null, failure)).toBe(failure);
  });

  it("falls back to the answer it was given when the schema now accepts the input", () => {
    const failure = v2Failure("t");
    expect(toolCallAnswer("t", { a: 1 }, z.object({ a: z.number() }), failure)).toBe(failure);
  });
});
