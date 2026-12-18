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

  it.each([["map.png", "image"], ["materials.zip", "other"]])(
    "reports received bytes without text for %s, even when the listed size is wrong",
    async (name, kind) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
          controller.enqueue(new Uint8Array([3, 4, 5]));
          controller.close();
        },
      });
      const { payload } = await read(name, stream, { size: 1 });

      expect(payload.file).toMatchObject({
        fileId: 77, fileName: name, kind, size: 1, bytes: 5, text: null, truncated: false,
      });
      expect(payload.file.note).toMatch(/download_file/);
    }
  );

  it.each(["prompts.pdf", "materials.zip"])("stops reading %s when its body runs past the extraction limit", async (name) => {
    // The listed Size understates the file and there is no Content-Length.
    const { stream, state } = oversizeBody();
    const { payload } = await read(name, stream, { size: 1 });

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
