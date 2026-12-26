import { minimalPdf } from "../file-fixtures.js";
import { describe, it, expect } from "vitest";
import { registerGetAnnouncementFiles } from "../../src/tools/get-announcement-files.js";
import { oversizeBody } from "./oversize-body.js";
import { attachment, attachmentTool, checkOversize, type FileBody, type ReadOptions } from "./assignment-file-fixtures.js";
import { body as parse } from "./course-tool-fixtures.js";

/**
 * Instructors attach handouts to announcements, not only to content or
 * assignments: field-notes prompts, rubrics, updated schedules. Those files
 * live on the news item, so neither get_course_content nor
 * get_assignment_files could ever reach them.
 */

const COURSE = 101;

const news = (id: number, title: string, attachments: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  Id: id,
  Title: title,
  StartDate: "2026-09-18T00:00:00.000Z",
  CreatedDate: "2026-09-18T00:00:00.000Z",
  IsPublished: true,
  Attachments: attachments,
  ...extra,
});

const setup = attachmentTool(registerGetAnnouncementFiles);

describe("get_announcement_files discovery", () => {
  it("lists only announcements that carry files, and downloads nothing", async () => {
    const { call, rawRequested } = setup([
      news(1, "Field notes", [attachment(77, "prompts.pdf", 2048)]),
      news(2, "Reminder", []),
    ]);

    const payload = parse(await call({ courseId: COURSE }));

    expect(payload.announcements).toEqual([
      {
        newsId: 1,
        title: "Field notes",
        date: "2026-09-18T00:00:00.000Z",
        attachments: [{ fileId: 77, fileName: "prompts.pdf", size: 2048, kind: "pdf" }],
      },
    ]);
    expect(rawRequested).toEqual([]);
  });

  it("leaves out an unpublished draft's files", async () => {
    const { call } = setup([news(1, "Draft", [attachment(77, "prompts.pdf")], { IsPublished: false })]);

    const payload = parse(await call({ courseId: COURSE }));
    expect(payload.announcements).toEqual([]);
  });

  it("says so plainly when no announcement has a file", async () => {
    const { call } = setup([news(1, "Reminder", [])]);

    const payload = parse(await call({ courseId: COURSE }));
    expect(payload.note).toMatch(/no announcement/i);
  });

  it("reports a missing announcement clearly", async () => {
    const { call } = setup([news(1, "Field notes", [])]);

    const payload = parse(await call({ courseId: COURSE, newsId: 42 }));
    expect(payload.error).toMatch(/no announcement with id 42/i);
  });
});

describe("get_announcement_files reading one file", () => {
  const args = { courseId: COURSE, newsId: 1, fileId: 77 };
  async function read(name: string, file?: FileBody, { size, ...options }: ReadOptions = {}) {
    const { call, rawRequested } = setup([news(1, "Field notes", [attachment(77, name, size)])], file);
    const payload = parse(await call({ ...args, ...options }));
    return { payload, rawRequested };
  }

  it.each(["null", '{"cells":{}}', '{"cells":[]}', '{"cells":[null]}'])(
    "explains why a notebook has no readable source for %s",
    async (body) => {
      const { call } = setup([news(1, "Lab", [attachment(77, "example.ipynb")])], Buffer.from(body));
      const { file } = parse(await call({ courseId: COURSE, newsId: 1, fileId: 77 }));
      expect(file).toMatchObject({ kind: "ipynb", text: null, truncated: false });
      expect(file.note).toMatch(/notebook/i);
    }
  );

  it("returns the text of a PDF attached to an announcement", async () => {
    const { payload, rawRequested } = await read("prompts.pdf", minimalPdf("Describe the site in three sentences"));

    expect(payload.file.text).toContain("Describe the site in three sentences");
    expect(payload.file.truncated).toBe(false);
    expect(rawRequested).toEqual(["/d2l/api/le/1.0/101/news/1/attachments/77"]);
  });

  it("truncates the extracted text at maxChars and says it did", async () => {
    const { payload } = await read("prompts.pdf", minimalPdf("Describe the site in three sentences"), { maxChars: 8 });

    expect(payload.file.text).toBe("Describe");
    expect(payload.file.truncated).toBe(true);
  });

  it("returns metadata only for a file type it cannot read", async () => {
    const { payload } = await read("map.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    expect(payload.file).toMatchObject({ fileId: 77, fileName: "map.png", kind: "image", text: null });
    expect(payload.file.note).toMatch(/download_file/);
  });

  it("stops reading an attachment whose body runs past the extraction limit", async () => {
    // The listed Size understates the file and there is no Content-Length.
    const { stream, state } = oversizeBody();
    const { payload } = await read("prompts.pdf", stream, { size: 1 });

    expect(payload.file).toMatchObject({ fileId: 77, text: null });
    expect(payload.file.note).toMatch(/extraction limit.*downloadPath/);
    checkOversize(state);
  });

  it("refuses an attachment listed over the extraction limit without fetching it", async () => {
    const { payload, rawRequested } = await read("huge.pdf", undefined, { size: 3 * 1024 * 1024 * 1024 });

    expect(payload.file.note).toMatch(/extraction limit/);
    expect(rawRequested).toEqual([]);
  });

  it("names the available files when the fileId is wrong", async () => {
    const { call } = setup([news(1, "Field notes", [attachment(77, "prompts.pdf")])]);

    const payload = parse(await call({ courseId: COURSE, newsId: 1, fileId: 99 }));

    expect(payload.error).toMatch(/no attachment with id 99/i);
    expect(payload.available.map((a: any) => a.fileId)).toEqual([77]);
  });

  it("requires newsId when fileId is given", async () => {
    const { call } = setup([news(1, "Field notes", [attachment(77, "a.pdf")])]);

    const payload = parse(await call({ courseId: COURSE, fileId: 77 }));
    expect(payload.error).toMatch(/newsId is required/i);
  });
});

