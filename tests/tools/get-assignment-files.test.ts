import { describe, it, expect } from "vitest";
import { buildZip } from "../file-fixtures.js";
import { registerGetAssignmentFiles, fileKind } from "../../src/tools/get-assignment-files.js";
import { oversizeBody } from "./oversize-body.js";
import { attachment, attachmentTool, checkOversize, type FileBody, type ReadOptions } from "./assignment-file-fixtures.js";
import { BASE, body as parse, captureTool, le } from "./course-tool-fixtures.js";
import { CallDiagnostic } from "../../src/utils/diagnostics.js";
import { trackToolActivity } from "../../src/utils/dev-activity.js";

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

  it("truncates at maxChars and says it did", async () => {
    const { payload } = await read("spec.docx", docxBuffer("x".repeat(500)), { maxChars: 50 });

    expect(payload.file.text).toHaveLength(50);
    expect(payload.file.truncated).toBe(true);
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
    const { call, rawRequested } = setup([folder(1, "Lab 4", [attachment(11, "spec.pdf")])], Buffer.alloc(0));

    const payload = parse(await call({ courseId: COURSE, folderId: 1, fileId: 999 }));
    expect(payload).toMatchObject({
      courseId: COURSE, folderId: 1, fileId: 999,
      error: 'No attachment with id 999 on assignment "Lab 4".',
    });
    expect(rawRequested).toEqual([]);
    expect(payload.available).toEqual([{
      fileId: 11, fileName: "spec.pdf", size: 1024, kind: "pdf",
      downloadArgs: { courseId: COURSE, folderId: 1, fileId: 11, source: "assignmentAttachment" },
    }]);
  });

  it("reports a missing assignment clearly", async () => {
    const { call } = setup([folder(1, "Lab 4", [])]);

    const payload = parse(await call({ courseId: COURSE, folderId: 42 }));
    expect(payload.error).toMatch(/no visible assignment with id 42/i);
  });

  it("requires folderId before reading an assignment file or listing", async () => {
    const message = "Fictional attachment text.";
    const file = attachment(11, "a.txt", Buffer.byteLength(message));
    const item = folder(1, "Fictional assignment", [file]);
    const listing = ["get", le(COURSE, "/dropbox/folders/"), { ttl: 600_000 }];
    const download = ["getRaw", le(COURSE, "/dropbox/folders/1/attachments/11")];
    const requiredWire = JSON.stringify({ content: [{ type: "text", text: JSON.stringify({
      courseId: COURSE, error: "folderId is required when fileId is given.",
    }) }] });
    const genericWire = JSON.stringify({
      content: [{ type: "text", text: "An unexpected error occurred. Please try again." }], isError: true,
    });
    const observations: string[] = [];
    for (const unreadable of [false, true]) {
      const events: unknown[][] = [];
      const reasons: string[] = [];
      const api = {
        le,
        async get(route: string, options: unknown) {
          events.push(["get", route, options]);
          if (unreadable) throw new Error("fictional listing read unavailable");
          return [item];
        },
        async getRaw(route: string) {
          events.push(["getRaw", route]);
          return new Response(message);
        },
      };
      const { call } = captureTool(server => {
        trackToolActivity(server, () => {
          const diagnostic = new CallDiagnostic("get_assignment_files", row =>
            reasons.push([row.stage, row.reason, row.outcome].join("/")));
          return { diagnostic, finish: (outcome: "success" | "error", _ms: number, kind: unknown) =>
            diagnostic.finish(outcome, kind) } as never;
        });
        registerGetAssignmentFiles(server, api as never, BASE);
      });
      const invalid = JSON.stringify(await call({ courseId: COURSE, fileId: 11 }));
      const request = events.length === 0 ? "none"
        : JSON.stringify(events) === JSON.stringify([listing]) ? "listing" : "unexpected";
      const wire = invalid === requiredWire ? "required" : invalid === genericWire ? "generic" : "unexpected";
      observations.push([request, wire, reasons.join(",")].join("/"));

      // A valid read still fetches the list, then the selected file, or reports a real listing failure.
      events.length = 0;
      reasons.length = 0;
      const valid = await call({ courseId: COURSE, folderId: 1, fileId: 11 });
      if (unreadable) {
        expect(JSON.stringify(valid)).toBe(genericWire);
        expect(events).toEqual([listing]);
        expect(reasons).toEqual(["listing/unknown/error"]);
      } else {
        const url = BASE + "/d2l/lms/dropbox/user/folder_submit_files.d2l?db=1&grpid=0&ou=" + COURSE;
        const downloadArgs = { courseId: COURSE, folderId: 1, fileId: 11, source: "assignmentAttachment" };
        expect(parse(valid)).toEqual({
          courseId: COURSE, folderId: 1, folderName: item.Name, url, urlKind: "assignment",
          file: { fileId: 11, fileName: "a.txt", size: file.Size, kind: "text",
            bytes: file.Size, text: message, truncated: false, downloadArgs },
        });
        expect(events).toEqual([listing, download]);

        events.length = 0;
        const discovery = await call({ courseId: COURSE });
        expect(parse(discovery)).toEqual({ courseId: COURSE, assignments: [{
          folderId: 1, folderName: item.Name, dueDate: item.DueDate, url, urlKind: "assignment",
          attachments: [{ fileId: 11, fileName: "a.txt", size: file.Size, kind: "text", downloadArgs }],
        }] });
        expect(events).toEqual([listing]);
      }
    }
    expect(observations.join("|")).toBe("none/required/listing/invalidInput/error|none/required/listing/invalidInput/error");
  });
});
