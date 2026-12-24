import { describe, expect, it } from "vitest";
import { captureTool } from "./tool-fixtures.js";

const handler = (text: string) => async (_args: unknown) => ({ content: [{ type: "text" as const, text }] });

describe("captureTool", () => {
  it("rejects zero and multiple tool registrations", () => {
    const outcomes = [0, 2].map((count) => {
      try {
        captureTool((server) => {
          for (let i = 0; i < count; i++) {
            server.registerTool("fixture-" + i, { description: "Synthetic" }, handler("Synthetic"));
          }
        });
        return "accepted";
      } catch (error) {
        return error instanceof Error ? error.message : "unexpected error";
      }
    });
    expect(outcomes.join("|")).toBe("Expected exactly one tool registration, got 0|Expected exactly one tool registration, got 2");
  });

  it("captures each single handler and metadata independently", async () => {
    const firstHandler = handler("First");
    const secondHandler = handler("Second");
    const firstMeta = { description: "First" };
    const secondMeta = { description: "Second" };
    const first = captureTool((server) => { server.registerTool("first", firstMeta, firstHandler); });
    const second = captureTool((server) => { server.registerTool("second", secondMeta, secondHandler); });

    expect(first.call).toBe(firstHandler);
    expect(first.meta).toBe(firstMeta);
    expect(second.call).toBe(secondHandler);
    expect(second.meta).toBe(secondMeta);
    expect(await first.call({})).toEqual({ content: [{ type: "text", text: "First" }] });
    expect(await second.call({})).toEqual({ content: [{ type: "text", text: "Second" }] });
  });
});
