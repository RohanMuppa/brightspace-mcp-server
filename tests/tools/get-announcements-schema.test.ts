import { describe, it, expect, beforeAll } from "vitest";
import { listedTool } from "./mcp-fixtures.js";
import { registerGetAnnouncements } from "../../src/tools/get-announcements.js";

/**
 * Issue #148: a client read get_announcements' count as an unbounded number,
 * asked for 100, and was refused by validation that caps it at 50. The cap has
 * to be in the schema the client actually receives from tools/list, and the
 * description has to say what to do when a course has more than the cap,
 * using offset and the returned continuation metadata.
 */

let countSchema: Record<string, unknown>;
let toolDescription: string;

beforeAll(async () => {
  const tool = await listedTool("get_announcements", server =>
    registerGetAnnouncements(server, {} as any, { courseFilter: { activeOnly: true } } as any));
  countSchema = (tool.inputSchema.properties as Record<string, Record<string, unknown>>).count;
  toolDescription = tool.description ?? "";
});

describe("get_announcements exposed schema (#148)", () => {
  it("advertises the same 1..50 bounds the runtime enforces on count", () => {
    expect(countSchema.minimum).toBe(1);
    expect(countSchema.maximum).toBe(50);
  });

  it("states the cap of 50 in the count description", () => {
    expect(countSchema.description).toMatch(/\b50\b/);
  });

  it("tells the caller how to reach announcements beyond the cap", () => {
    const text = `${countSchema.description} ${toolDescription}`;
    expect(text).toMatch(/offset/i);
    expect(text).toMatch(/nextOffset/i);
    expect(text).toMatch(/modifiedSince/);
    expect(text).toMatch(/courseId/);
  });
});
