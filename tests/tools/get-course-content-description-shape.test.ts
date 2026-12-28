import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CACHE_TTLS } from "../../src/api/index.js";
import { registerGetCourseContent } from "../../src/tools/get-course-content.js";
import { contentFields, moduleFields } from "./content-fixtures.js";
import { le, parse, toolHandler } from "./tool-fixtures.js";

const COURSE = 101;
const origin = "https://school.fixture.invalid";
const moduleRow = (Id: number, Description: unknown = null) => ({
  ...moduleFields, Id, Title: "Module " + Id, Type: 0, Description,
});
const fileRow = (Id: number) => ({
  ...contentFields, Id, Title: "File " + Id, Type: 1, TopicType: 1,
});
const linkRow = {
  ...contentFields, Id: 102, Title: "Link 102", Type: 1, TopicType: 2, Url: "https://links.fixture.invalid/reading",
};

const completedDate = "2026-01-03T12:00:00Z";
const plainFile = (id: number) => ({
  type: "topic", topicType: "file", id, title: "File " + id, lastModified: null,
  isCompleted: id === 101, ...(id === 101 ? { completedDate } : {}),
  description: null, topicId: id,
});
const plainLink = {
  type: "topic", topicType: "link", id: 102, title: "Link 102", lastModified: null,
  isCompleted: false, url: "https://links.fixture.invalid/reading",
};
const moduleNode = (id: number, description: string | null, children: unknown[], courseFiles: string[] = []) => ({
  type: "module", id, title: "Module " + id, description,
  ...(courseFiles.length > 0 ? { courseFiles } : {}),
  lastModified: null, children,
});

async function observe(description: unknown, typeFilter: "all" | "file" = "all") {
  const globalFetch = vi.fn(async () => { throw new Error("Unexpected real fixture request"); });
  vi.stubGlobal("fetch", globalFetch);
  const get = vi.fn(async (path: string, _options: { ttl: number }) => {
    switch (path) {
      case le(COURSE, "/content/userprogress/"):
        return [{ UserId: 1, ContentObjectId: 101, IsRead: true, DateCompleted: completedDate }];
      case le(COURSE, "/content/root/"):
        return [moduleRow(10, description), moduleRow(20)];
      case le(COURSE, "/content/modules/10/structure/"):
        return [moduleRow(11), fileRow(101), linkRow];
      case le(COURSE, "/content/modules/20/structure/"):
        return [fileRow(201)];
      case le(COURSE, "/content/modules/11/structure/"):
        return [fileRow(111)];
      default: throw new Error("Unexpected synthetic content read");
    }
  });
  const call = toolHandler(registerGetCourseContent, { origin, le, get });
  const reply = await call({ courseId: COURSE, typeFilter });
  expect(get.mock.calls).toStrictEqual(
    ["/content/userprogress/", "/content/root/", "/content/modules/10/structure/",
      "/content/modules/20/structure/", "/content/modules/11/structure/"]
      .map(path => [le(COURSE, path), { ttl: DEFAULT_CACHE_TTLS.courseContent }]),
  );
  expect(globalFetch).not.toHaveBeenCalled();
  return reply;
}

async function check(description: unknown, expected: string | null, courseFiles: string[] = [], typeFilter: "all" | "file" = "all") {
  const reply = await observe(description, typeFilter);
  expect(reply.isError === true ? "error" : "result").toBe("result");
  const body = parse(reply);
  const actual: unknown = body.contentTree[0].description;
  expect(actual === null ? "null" : typeof actual).toBe(expected === null ? "null" : "string");
  expect(body).toStrictEqual({
    courseId: COURSE, typeFilter,
    contentTree: [
      moduleNode(10, expected, [
        moduleNode(11, null, [plainFile(111)]), plainFile(101),
        ...(typeFilter === "all" ? [plainLink] : []),
      ], courseFiles),
      moduleNode(20, null, [plainFile(201)]),
    ],
    topicCount: typeFilter === "all" ? 4 : 3, moduleCount: 3,
  });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("get_course_content module description field shape", () => {
  it("keeps readable descendants and plain text when module HTML is numeric", async () => {
    await check({ Html: 17, Text: "Plain module" }, "Plain module");
  });
  it("keeps an explicitly empty plain description when module HTML is false", async () => {
    await check({ Html: false, Text: "" }, "");
  });
  it("keeps descendants when module HTML is an object and plain text is missing", async () => {
    await check({ Html: { value: "not HTML" } }, null);
  });
  it("keeps descendants and fallback when module HTML is an array", async () => {
    await check({ Html: ["not HTML"], Text: "Fallback" }, "Fallback");
  });
  it("does not return a numeric module description when HTML is empty", async () => {
    await check({ Html: "", Text: 17 }, null);
  });
  it("does not return an object module description when HTML is missing", async () => {
    await check({ Text: { value: "not text" } }, null);
  });
  it("preserves absent fields and explicit null or empty plain text", async () => {
    await check(null, null);
    await check({}, null);
    await check({ Html: null, Text: null }, null);
    await check({ Html: "", Text: "" }, "");
  });
  it("preserves a plain-text fallback for whitespace-only HTML", async () => {
    await check({ Html: " \n ", Text: "Plain module" }, "Plain module");
  });
  it("preserves nonblank valid HTML, links and course file paths over a malformed plain field", async () => {
    const href = "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=coursefile&fileId=Notes%2ffixture.pdf";
    const Html = '<a href="' + href.replace(/&/g, "&amp;") + '&amp;d2lSessionVal=synthetic">Fixture notes</a>';
    await check({ Html, Text: { value: "ignored" } }, "[Fixture notes](" + href + ")", ["Notes/fixture.pdf"]);
  });
  it("preserves genuine plain text, module order and nested file filtering", async () => {
    await check({ Text: "Module files" }, "Module files", [], "file");
  });
});
