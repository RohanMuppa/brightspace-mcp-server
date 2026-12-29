import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The task note belongs to the tool that runs as a task, and nowhere else:
 * a reader of another tool's entry must not be told it may return a task.
 */

const tools = readFileSync(join(__dirname, "..", "..", "docs", "reference", "tools.md"), "utf-8");
const downloadHeading = "### download_course_files";
// A tool entry ends at the next heading of its own level or higher. Keep
// the overview too, so a copied task note outside any tool is not ignored.
const sections = tools.split(/(?=^#{1,3} )/m).map((section) => ({ name: section.split("\n")[0].trim(), text: section }));

describe("the Tasks note in docs/reference/tools.md", () => {
  it("sits inside the download_course_files entry and links to the Tasks section", () => {
    const entry = sections.find((section) => section.name === downloadHeading);
    expect(entry).toBeDefined();
    expect(entry!.text).toContain("Runs as a task in clients that support Tasks");
    expect(entry!.text).toContain("[Tasks](#tasks)");
    expect(tools).toMatch(/^## Tasks$/m);
  });

  it("is nowhere outside the download_course_files entry", () => {
    const elsewhere = sections.filter((section) => section.name !== downloadHeading && /Runs as a task/.test(section.text));
    expect(elsewhere.map((section) => section.name)).toEqual([]);
  });
});
