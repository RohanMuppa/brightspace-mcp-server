import { expect, it } from "vitest";
import { ApiError, DEFAULT_CACHE_TTLS } from "../../src/api/index.js";
import { registerGetAssignmentFiles } from "../../src/tools/get-assignment-files.js";
import { CallDiagnostic } from "../../src/utils/diagnostics.js";
import { trackToolActivity } from "../../src/utils/dev-activity.js";
import { resultErrorKind } from "../../src/utils/error-kind.js";
import { attachment } from "./assignment-file-fixtures.js";
import { BASE, captureTool, le } from "./course-tool-fixtures.js";

const courseId = 101;
const folderId = 1;
const fileId = 11;
const listRequest = ["get", le(courseId, "/dropbox/folders/"), { ttl: DEFAULT_CACHE_TTLS.assignments }];
const fileRequest = ["getRaw", le(courseId, "/dropbox/folders/1/attachments/11")];
const message = "Fictional attachment text.";
const file = attachment(fileId, "spec.txt", Buffer.byteLength(message));
const folder = { Id: folderId, Name: "Fictional assignment", DueDate: null, GroupTypeId: null,
  IsHidden: false, Attachments: [file] };

const wire = (data: unknown) => JSON.stringify({ content: [{ type: "text", text: JSON.stringify(data) }] });
const errorWire = (text: string) => JSON.stringify({ content: [{ type: "text", text }], isError: true });
const empty = wire({ courseId, assignments: [], note: "No assignment in this course has an attached file." });
const missing = wire({ courseId, folderId, error: "No visible assignment with id 1 in course 101." });
const generic = errorWire("An unexpected error occurred. Please try again.");
const unreadable = errorWire(
  "Brightspace returned an unreadable assignment folder list. Do not treat this as no folders " +
  "or as a missing assignment. Check the course in Brightspace."
);

async function read(list: unknown, args: { courseId: number; folderId?: number; fileId?: number },
  rejected?: ApiError) {
  const requested: unknown[][] = [];
  const reasons: string[] = [];
  const api = {
    le,
    async get(path: string, options: unknown) {
      requested.push(["get", path, options]);
      if (rejected) throw rejected;
      return list;
    },
    async getRaw(path: string) {
      requested.push(["getRaw", path]);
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
  const result = await call(args);
  return { result, requested, reasons, text: JSON.stringify(result) };
}

const calls = [{ courseId }, { courseId, folderId }, { courseId, folderId, fileId }];
const malformed = [null, {}, { Objects: null }, 42, { Objects: {} }, { Objects: 0 }, { Objects: "not an array" }];

it("reports unreadable folder responses without claiming no files or a missing assignment", async () => {
  const observed: string[] = [];
  for (const shape of malformed) {
    for (const args of calls) {
      const { result, requested, reasons, text } = await read(shape, args);
      expect(requested).toEqual([listRequest]);
      const label = text === unreadable ? "unreadable" : text === empty ? "empty"
        : text === missing ? "missing" : text === generic ? "generic" : "unexpected";
      const kind = result.isError ? resultErrorKind(result) : "ok";
      observed.push([label, kind, reasons.join(",")].join("/"));
    }
  }
  expect(observed.join("|")).toBe(Array(malformed.length * calls.length)
    .fill("unreadable/unknown/listing/unreadable/error").join("|"));
});

it("retains the ordinary empty and missing results for actual empty arrays", async () => {
  for (const shape of [[], { Objects: [] }]) {
    for (const args of calls) {
      const { requested, reasons, text } = await read(shape, args);
      expect(requested).toEqual([listRequest]);
      expect(text).toBe(args.folderId === undefined ? empty : missing);
      expect(reasons).toEqual([args.folderId === undefined ? "listing/none/success" : "listing/notFound/error"]);
    }
  }
});

it("keeps visible files, hidden folders, metadata and the selected file request unchanged", async () => {
  const hidden = { ...folder, Id: 2, IsHidden: true };
  const url = BASE + "/d2l/lms/dropbox/user/folder_submit_files.d2l?db=1&grpid=0&ou=" + courseId;
  const downloadArgs = { courseId, folderId, fileId, source: "assignmentAttachment" };
  const metadata = { fileId, fileName: file.FileName, size: file.Size, kind: "text" };
  const discover = wire({ courseId, assignments: [{ folderId, folderName: folder.Name, dueDate: null,
    url, urlKind: "assignment", attachments: [{ ...metadata, downloadArgs }] }] });
  const selected = wire({ courseId, folderId, folderName: folder.Name, url, urlKind: "assignment",
    file: { ...metadata, bytes: file.Size, text: message, truncated: false, downloadArgs } });
  for (const list of [[folder, hidden], { Objects: [folder, hidden] }]) {
    for (const args of calls.slice(0, 2)) {
      const { requested, text } = await read(list, args);
      expect(text).toBe(discover);
      expect(requested).toEqual([listRequest]);
    }
    const visible = await read(list, calls[2]);
    expect(visible.text).toBe(selected);
    expect(visible.requested).toEqual([listRequest, fileRequest]);
    const blocked = await read(list, { courseId, folderId: 2, fileId });
    expect(blocked.text).toBe(wire({ courseId, folderId: 2, error: "No visible assignment with id 2 in course 101." }));
    expect(blocked.requested).toEqual([listRequest]);
  }
});

it("preserves the existing permission and missing resource errors", async () => {
  for (const [status, kind, text] of [
    [403, "permission", "Access denied. You may not have permission to access this resource."],
    [404, "notFound", "Resource not found. The course or item may not exist, or you may not have access."],
  ] as const) {
    for (const args of calls) {
      const rejected = new ApiError(status, le(courseId, "/dropbox/folders/"), "Synthetic refusal");
      const result = await read(null, args, rejected);
      expect(result.text).toBe(errorWire(text));
      expect(resultErrorKind(result.result)).toBe(kind);
      expect(result.reasons).toEqual(["listing/" + kind + "/error"]);
      expect(result.requested).toEqual([listRequest]);
    }
  }
});
