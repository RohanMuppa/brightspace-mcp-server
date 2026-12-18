import { describe, expect, it, vi } from "vitest";
import * as html from "../../src/utils/html-converter.js";
import { contentFields, moduleFields, moduleTree } from "./content-fixtures.js";

const OLD = "2026-01-01T00:00:00Z";
const NEW = "2026-09-20T00:00:00Z";
const CUTOFF = "2026-09-15T00:00:00Z";
const COURSE_ID = 101;
const courseFileLink =
  "/d2l/common/dialogs/quickLink/quickLink.d2l?type=coursefile&amp;ou=101&amp;fileId=Notes%2FWeek%20(1).pdf";
const keptModule = '<p><a href="' + courseFileLink + '">Reading</a></p>';
const oldTopic = "<p>Earlier reading</p>";
const newTopic = "<p><em>Today's reading</em></p>";
const omittedModule = "<p>Different module</p>";

const module = (id: number, title: string, body: string) => ({
  ...moduleFields, Id: id, Type: 0, Title: title, Description: { Html: body }, LastModifiedDate: OLD,
});
const topic = (id: number, title: string, body: unknown, date: string) => ({
  ...contentFields, Id: id, Type: 1, TopicType: 1, Title: title,
  Description: { Html: body, Text: title + " plain text" }, LastModifiedDate: date,
});

function fixture(excludedHtml: unknown = oldTopic) {
  return moduleTree(COURSE_ID, [module(1, "Readings", keptModule), module(2, "Other", omittedModule)], id =>
    id === 1
      ? [topic(11, "Earlier", oldTopic, OLD), topic(12, "Current", newTopic, NEW)]
      : [topic(13, "Other", excludedHtml, OLD)]
  );
}

describe("get_course_content filtered Markdown", () => {
  it.each([
    ["title", { moduleTitle: "readings" }, [oldTopic, newTopic], 2],
    ["date", { modifiedSince: CUTOFF }, [newTopic], 1],
    ["both", { moduleTitle: "readings", modifiedSince: CUTOFF }, [newTopic], 1],
  ] as const)("converts only the displayed %s result", async (_filter, args, topics, count) => {
    const convert = vi.spyOn(html, "convertHtmlToMarkdown");
    try {
      const { read, requested } = fixture();
      const body = await read(args);
      expect(body.topicCount).toBe(count);
      expect(body.contentTree).toHaveLength(1);
      expect(body.contentTree[0]).toMatchObject({
        id: 1, description: expect.stringMatching(/^\[Reading\]\(/),
        courseFiles: ["Notes/Week (1).pdf"],
      });
      expect(body.contentTree[0].children.at(-1)).toMatchObject({
        description: "Current plain text", content: "_Today's reading_", isCompleted: false,
      });
      expect(convert.mock.calls.map(([value]) => value)).toEqual([keptModule, ...topics]);
      expect(requested).toContain("/d2l/api/le/1.0/101/content/modules/2/structure/");
    } finally {
      convert.mockRestore();
    }
  });

  it("still rejects a malformed HTML field in an unselected result", async () => {
    const { raw } = fixture({ unexpected: true });
    expect((await raw({ moduleTitle: "readings" })).isError).toBe(true);
  });
});
