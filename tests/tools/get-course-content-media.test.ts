import { describe, expect, it } from "vitest";
import { content, moduleFields } from "./content-fixtures.js";

/**
 * An embedded video (TypeIdentifier ContentService) is a topic with no file
 * behind it, so download_file cannot fetch it. It is labelled so a caller
 * does not take it for a file that is missing.
 */
const topic = (id: number, extra: Record<string, unknown>) => ({
  ...moduleFields, Id: id, Title: `Topic ${id}`, Type: 1, ...extra,
});

async function media(items: unknown[], args?: object) {
  const { read } = content(1, path => path.endsWith("/content/root/") ? items : []);
  return (await read(args)).contentTree as any[];
}

describe("get_course_content embedded media", () => {
  it("marks a ContentService topic as embedded media download_file cannot fetch", async () => {
    const [video] = await media([topic(5, { TypeIdentifier: "ContentService", TopicType: 3, Url: "/d2l/lti/x" })]);
    expect(video.embeddedMedia).toBe(true);
    expect(video.note).toMatch(/download_file cannot fetch/);
  });

  it("matches the type case-insensitively", async () => {
    const [video] = await media([topic(5, { TypeIdentifier: "contentservice" })]);
    expect(video.embeddedMedia).toBe(true);
  });

  it("leaves files, links and untyped topics unmarked", async () => {
    const tree = await media([
      topic(1, { TypeIdentifier: "File", TopicType: 1, Url: "/a.pdf" }),
      topic(2, { TypeIdentifier: "Link", TopicType: 2, Url: "https://x.test" }),
      topic(3, { TopicType: 1 }),
    ]);
    for (const item of tree) {
      expect(item.embeddedMedia).toBeUndefined();
      expect(item.note).toBeUndefined();
    }
  });

  it("still reports a media link under the link filter", async () => {
    const tree = await media([topic(5, { TypeIdentifier: "ContentService", TopicType: 3, Url: "/v" })], { typeFilter: "link" });
    expect(tree[0].embeddedMedia).toBe(true);
    expect(tree[0].topicType).toBe("link");
  });
});

