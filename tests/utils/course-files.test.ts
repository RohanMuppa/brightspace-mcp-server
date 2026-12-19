import { describe, expect, it } from "vitest";
import { extractCourseFilePaths, parseCoursePath } from "../../src/utils/course-files.js";

const ORIGIN = "https://brightspace.example";

describe("course files linked from HTML", () => {
  it("keeps first-seen file order, the final href, and course and origin checks", () => {
    const quick = (file: string, course = 101) =>
      `/d2l/common/dialogs/quickLink/quickLink.d2l?type=coursefile&amp;ou=${course}&amp;fileId=${encodeURIComponent(file)}`;
    const a = quick("Notes/First (draft).pdf");
    const b = quick("Notes/Second.pdf");
    const html = [
      `<A title="Week 1 > Notes" href="${quick("Unused.pdf")}" HREF="${a}">A</A>`,
      `<a href="${quick("Other course.pdf", 202)}">Other course</a>`,
      `<a href="https://elsewhere.example${b}">Other site</a>`,
      `<a href="${a}">Duplicate</a>`,
      `<a href="${b}">B</a>`,
    ].join("");
    expect(extractCourseFilePaths(html, 101, ORIGIN)).toEqual(["Notes/First (draft).pdf", "Notes/Second.pdf"]);
  });
});

describe("enforced course-file raw authorities", () => {
  it.each([
    `${ORIGIN}\\shadow/content/enforced/tenant-folder/a.pdf`,
    `${ORIGIN}\t/content/enforced/tenant-folder/a.pdf`,
    `${ORIGIN}\n/content/enforced/tenant-folder/a.pdf`,
    `${ORIGIN}\r/content/enforced/tenant-folder/a.pdf`,
    `${ORIGIN}?next=/content/enforced/tenant-folder/a.pdf`,
    `${ORIGIN}#next/content/enforced/tenant-folder/a.pdf`,
    "https:///brightspace.example/content/enforced/tenant-folder/a.pdf",
  ])("rejects malformed authority/path boundaries: %s", (input) => {
    expect(parseCoursePath(input, 101, ORIGIN)).toHaveProperty("error");
  });

  it.each([
    `${ORIGIN}/content/enforced/101-course/Notes/a.pdf`,
    `${ORIGIN}/content/enforced/101-course/Notes/a.pdf?download=1`,
    `${ORIGIN}/content/enforced/101-course/Notes/a.pdf#page=2`,
    "https://brightspace.example:443/content/enforced/101-course/Notes/a.pdf",
  ])("preserves valid same-origin links: %s", (input) => {
    expect(parseCoursePath(input, 101, ORIGIN)).toBe("Notes/a.pdf");
  });

  it.each([
    `${ORIGIN}/content/enforced/101-course/csfiles\\home_dir\\notes.pdf`,
    "/content/enforced/101-course/csfiles\\home_dir\\notes.pdf",
  ])("preserves legacy backslash path separators: %s", (input) => {
    expect(parseCoursePath(input, 101, ORIGIN)).toBe(
      "csfiles/home_dir/notes.pdf",
    );
  });

  it.each([
    "https://elsewhere.example/content/enforced/101-course/a.pdf",
    "https://user:pass@brightspace.example/content/enforced/101-course/a.pdf",
    `${ORIGIN}/content/enforced/102-course/a.pdf`,
    `${ORIGIN}/content/enforced/101-course/../a.pdf`,
    `${ORIGIN}/content/enforced/101-course/%2e%2e/a.pdf`,
  ])("keeps existing origin and course boundaries: %s", (input) => {
    expect(parseCoursePath(input, 101, ORIGIN)).toHaveProperty("error");
  });
});
