import { describe, expect, it } from "vitest";
import { withClient } from "./mcp-fixtures.js";
import { registerGetAnnouncements } from "../../src/tools/get-announcements.js";
import { registerGetVideoTranscript } from "../../src/tools/get-video-transcript.js";

describe("advertised archival limits", () => {
  it("exposes the same count, character, and offset bounds enforced at runtime", async () => {
    await withClient("schema-contract", server => {
      registerGetAnnouncements(server, {} as any, {} as any);
      registerGetVideoTranscript(server, {} as any);
    }, async client => {
      const { tools } = await client.listTools();
      const announcements = tools.find((tool) => tool.name === "get_announcements")!.inputSchema.properties!;
      const transcript = tools.find((tool) => tool.name === "get_video_transcript")!.inputSchema.properties!;
      expect(announcements.count).toMatchObject({ type: "integer", minimum: 1, maximum: 50 });
      expect(announcements.offset).toMatchObject({ type: "integer", minimum: 0 });
      expect(transcript.maxChars).toMatchObject({ type: "integer", exclusiveMinimum: 0, maximum: 100000 });
      expect(transcript.offset).toMatchObject({ type: "integer", minimum: 0 });
      const invalid = await client.callTool({ name: "get_announcements", arguments: { count: 51 } });
      expect(invalid.isError).toBe(true);
      const invalidTranscript = await client.callTool({ name: "get_video_transcript", arguments: { maxChars: 100001 } });
      expect(invalidTranscript.isError).toBe(true);
    });
  });
});

