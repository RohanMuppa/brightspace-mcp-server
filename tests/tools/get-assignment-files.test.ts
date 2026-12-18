import { describe, it, expect } from "vitest";
import { buildZip } from "../file-fixtures.js";
import { registerGetAssignmentFiles, fileKind } from "../../src/tools/get-assignment-files.js";
import { oversizeBody } from "./oversize-body.js";
import { attachment, attachmentTool, checkOversize, type FileBody, type ReadOptions } from "./assignment-file-fixtures.js";
import { BASE, body as parse } from "./course-tool-fixtures.js";

/**
 * Reading the spec document attached to an assignment was the one student
 * workflow with no tool at all: instructions text was surfaced, the attached
 * PDF or DOCX never was.
 *
 * Shapes here match what a live Purdue course returned: attachments embedded
 * in the folder object as { FileId, FileName, Size }, and a per-file download
 * that answers with the real bytes and content type.
 */

const COURSE = 101;

const folder = (
  id: number,
  name: string,
  attachments: unknown[] = [],
  extra: Record<string, unknown> = {}
) => ({
  Id: id,
  Name: name,
  DueDate: "2026-09-30T03:59:00.000Z",
  IsHidden: false,
  GroupTypeId: null,
  Attachments: attachments,
  ...extra,
});

/** A minimal but genuine DOCX: one deflated word/document.xml in a real zip. */
function docxBuffer(text: string): Buffer {
  const xml = `<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`;
  return buildZip([{ name: "word/document.xml", content: Buffer.from(xml), deflate: true }]);
}

const setup = attachmentTool(registerGetAssignmentFiles, {
  baseUrl: BASE, streamHeaders: { "Content-Length": "1" },
});

describe("fileKind", () => {
  it("maps the extensions that matter and defaults to other", () => {
    expect(fileKind("spec.pdf")).toBe("pdf");
    expect(fileKind("Lab4.DOCX")).toBe("docx");
    expect(fileKind("data.xlsx")).toBe("xlsx");
    expect(fileKind("deck.pptx")).toBe("pptx");
    expect(fileKind("diagram.png")).toBe("image");
    expect(fileKind("notes.md")).toBe("text");
    expect(fileKind("archive.zip")).toBe("other");
    expect(fileKind("noextension")).toBe("other");
  });
});

describe("get_assignment_files discovery", () => {
  it("lists only assignments that have attachments, and downloads nothing", async () => {
    const { call, rawRequested } = setup([
      folder(1, "Lab 4", [attachment(11, "spec.pdf", 2048)]),
      folder(2, "Reading", []),
      folder(3, "Project", [attachment(31, "starter.xlsx"), attachment(32, "rubric.docx")]),
    ]);

    const payload = parse(await call({ courseId: COURSE }));

    expect(payload.assignments).toHaveLength(2);
    expect(payload.assignments[0]).toMatchObject({
      folderId: 1,
      folderName: "Lab 4",
      url: `${BASE}/d2l/lms/dropbox/user/folder_submit_files.d2l?db=1&grpid=0&ou=${COURSE}`,
    });
    expect(payload.assignments[0].attachments[0]).toEqual({
      fileId: 11,
      fileName: "spec.pdf",
      size: 2048,
      kind: "pdf",
      downloadArgs: { courseId: COURSE, folderId: 1, fileId: 11, source: "assignmentAttachment" },
    });
    expect(payload.assignments[1].attachments.map((a: any) => a.kind)).toEqual(["xlsx", "docx"]);
    expect(rawRequested).toEqual([]);
  });

  it("excludes hidden folders", async () => {
    const { call } = setup([
      folder(1, "Visible", [attachment(11, "a.pdf")]),
      folder(2, "Hidden", [attachment(21, "b.pdf")], { IsHidden: true }),
    ]);

    const payload = parse(await call({ courseId: COURSE }));
    expect(payload.assignments.map((a: any) => a.folderId)).toEqual([1]);
  });

  it("accepts the paged envelope as well as a bare array", async () => {
    const { call } = setup({ Objects: [folder(1, "Lab 4", [attachment(11, "spec.pdf")])] });

    const payload = parse(await call({ courseId: COURSE }));
    expect(payload.assignments).toHaveLength(1);
  });

  it("says so plainly when no assignment has a file", async () => {
    const { call } = setup([folder(1, "Reading", [])]);

    const payload = parse(await call({ courseId: COURSE }));
    expect(payload.assignments).toEqual([]);
    expect(payload.note).toMatch(/no assignment/i);
  });

  it("narrows to one folder when folderId is given", async () => {
    const { call } = setup([
      folder(1, "Lab 4", [attachment(11, "spec.pdf")]),
      folder(2, "Project", [attachment(21, "rubric.docx")]),
    ]);

    const payload = parse(await call({ courseId: COURSE, folderId: 2 }));
    expect(payload.assignments).toHaveLength(1);
    expect(payload.assignments[0].folderName).toBe("Project");
  });
});

describe("get_assignment_files reading one file", () => {
  const args = { courseId: COURSE, folderId: 1, fileId: 11 };
  async function read(name: string, file?: FileBody, { size, ...options }: ReadOptions = {}) {
    const { call, rawRequested } = setup([folder(1, "Lab 4", [attachment(11, name, size)])], file);
    const payload = parse(await call({ ...args, ...options }));
    return { payload, rawRequested };
  }

  it("reads notebook cells around malformed entries and honors maxChars", async () => {
    const notebook = Buffer.from(JSON.stringify({ cells: [
      { cell_type: "markdown", source: "Start here" },
      null,
      { cell_type: "code", source: [42, "bad source"] },
      { cell_type: "code", source: ["x = 1\n", "print(x)"], outputs: [{ data: { "image/png": "PLOT" } }] },
    ] }));
    const { call } = setup([folder(1, "Lab 4", [attachment(11, "starter.IPYNB")])], notebook);
    const { file } = parse(await call(args));
    expect(file).toMatchObject({ kind: "ipynb", truncated: false });
    expect(file.text).toContain("skipped: 2");
    expect(file.text).toContain("Start here\n\n[Cell 4 (code)]\nx = 1\nprint(x)");
    expect(file.text).not.toMatch(/PLOT|bad source/);
    expect(parse(await call({ ...args, maxChars: 25 })).file).toMatchObject({
      text: file.text.slice(0, 25), truncated: true,
    });
  });

  it("returns the text of a DOCX attachment", async () => {
    const { payload, rawRequested } = await read("spec.docx", docxBuffer("Build a parser and submit the source"));

    expect(payload.file.text).toContain("Build a parser");
    expect(payload.file.truncated).toBe(false);
    expect(payload.file.kind).toBe("docx");
    expect(rawRequested).toEqual(["/d2l/api/le/1.0/101/dropbox/folders/1/attachments/11"]);
  });

  it("keeps numbered slides and their separators intact at the preview boundary", async () => {
    const slide = (n: number, xml: string) => ({
      name: `ppt/slides/slide${n}.xml`, content: Buffer.from(`<p:sld><a:t>${xml}</a:t></p:sld>`), deflate: true,
    });
    const deck = buildZip([slide(10, "C&amp;D"), slide(2, "  "), slide(1, "ABC"), slide(11, "")]);
    const full = "ABC\n\nC&D";
    for (const maxChars of [2, 3, 4, 5, full.length - 1, full.length, full.length + 1]) {
      const { payload } = await read("lecture.pptx", deck, { maxChars });
      expect(payload.file).toMatchObject({ text: full.slice(0, maxChars), truncated: full.length > maxChars });
    }
  });

  it("keeps truncated Word previews identical across rich text runs", async () => {
    const run = "<w:r><w:rPr><w:b/></w:rPr><w:t>Read &amp; discuss 🌱.</w:t></w:r>";
    const xml = "<w:document><w:body>" + ("<w:p>" + run + "</w:p>").repeat(200) + "</w:body></w:document>";
    const doc = buildZip([{ name: "word/document.xml", content: Buffer.from(xml), deflate: true }]);
    const expected = "Read & discuss 🌱. ".repeat(200).trim();
    for (const maxChars of [1, 16, 17, 128, expected.length, expected.length + 1]) {
      const { payload } = await read("guide.docx", doc, { maxChars });
      expect(payload.file).toMatchObject({
        text: expected.slice(0, maxChars), truncated: expected.length > maxChars, bytes: doc.length,
      });
    }
  });

  it("truncates at maxChars and says it did", async () => {
    const { payload } = await read("spec.docx", docxBuffer("x".repeat(500)), { maxChars: 50 });

    expect(payload.file.text).toHaveLength(50);
    expect(payload.file.truncated).toBe(true);
  });

  it("keeps worksheet headers, cell delimiters and truncation in Excel previews", async () => {
    const sheet = (n: number, entries: string) => ({
      name: `xl/worksheets/sheet${n}.xml`,
      content: Buffer.from(`<worksheet><sheetData><row r="1">${entries}</row></sheetData></worksheet>`),
      deflate: true,
    });
    const archive = buildZip([
      sheet(10, '<c r="A1" t="inlineStr"><is><t>Carry &amp; compare 🌱</t></is></c>'),
      sheet(2, '<c r="A1" t="s"><v>0</v></c><c r="B1"/><c r="C1"><f>8/2</f><v>4</v></c>'),
      { name: "xl/sharedStrings.xml", content: Buffer.from("<sst><si><t>Reading list</t></si></sst>") },
    ]);
    const full = "Sheet 2\nA1=Reading list\tC1=4\n\nSheet 10\nA1=Carry & compare 🌱";
    for (const maxChars of [1, 8, 19, 30, full.length - 1, full.length, full.length + 1]) {
      const { payload } = await read("plan.xlsx", archive, { maxChars });
      expect(payload.file).toMatchObject({
        text: full.slice(0, maxChars), truncated: full.length > maxChars, bytes: archive.length,
      });
    }
  });

  it("reads plain text directly", async () => {
    const { payload } = await read("readme.txt", Buffer.from("Answer all six questions.", "utf-8"));
    expect(payload.file.text).toBe("Answer all six questions.");
  });

  it("reports a type it cannot read instead of failing", async () => {
    const { payload } = await read("diagram.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(payload.file.text).toBeNull();
    expect(payload.file.note).toMatch(/download_file/);
  });

  it("skips the download when extractText is false", async () => {
    const { payload, rawRequested } = await read("spec.docx", docxBuffer("unused"), { extractText: false });

    expect(payload.file.text).toBeNull();
    expect(rawRequested).toEqual([]);
  });

  it("stops reading an attachment whose body runs past the extraction limit", async () => {
    // Content-Length: 1 and a listed Size of 1, but the body keeps going.
    const { stream, state } = oversizeBody();
    const { payload } = await read("spec.pdf", stream, { size: 1 });

    expect(payload.file).toMatchObject({ fileId: 11, text: null });
    expect(payload.file.note).toMatch(/extraction limit.*downloadPath/);
    checkOversize(state);
  });

  it("refuses an attachment listed over the extraction limit without fetching it", async () => {
    const { payload, rawRequested } = await read("huge.pdf", undefined, { size: 3 * 1024 * 1024 * 1024 });

    expect(payload.file.note).toMatch(/extraction limit/);
    expect(rawRequested).toEqual([]);
  });

  it("names the available files when the fileId is wrong", async () => {
    const { call } = setup([folder(1, "Lab 4", [attachment(11, "spec.pdf")])], Buffer.alloc(0));

    const payload = parse(await call({ courseId: COURSE, folderId: 1, fileId: 999 }));
    expect(payload.error).toMatch(/no attachment with id 999/i);
    expect(payload.available[0].fileId).toBe(11);
  });

  it("reports a missing assignment clearly", async () => {
    const { call } = setup([folder(1, "Lab 4", [])]);

    const payload = parse(await call({ courseId: COURSE, folderId: 42 }));
    expect(payload.error).toMatch(/no visible assignment with id 42/i);
  });

  it("requires folderId when fileId is given", async () => {
    const { call } = setup([folder(1, "Lab 4", [attachment(11, "a.pdf")])]);

    const payload = parse(await call({ courseId: COURSE, fileId: 11 }));
    expect(payload.error).toMatch(/folderId is required/i);
  });
});
