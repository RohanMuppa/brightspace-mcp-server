import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { secureDownload, secureStreamDownload } from "../../src/utils/download-helpers.js";
import { DownloadError } from "../../src/utils/download-errors.js";
import { registerDownloadDropboxSubmissionFile } from "../../src/tools/download-dropbox-submission-file.js";
import { registerGetSyllabus } from "../../src/tools/get-syllabus.js";
import { registerDownloadFile } from "../../src/tools/download-file.js";
import { registerDownloadCourseFiles } from "../../src/tools/download-course-files.js";
import { sanitizeError } from "../../src/tools/tool-helpers.js";
import { resultErrorKind } from "../../src/utils/error-kind.js";

/**
 * Every tool that writes to disk goes through these helpers, so the protected
 * destination rule lives here and a new tool cannot forget it.
 */
const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(64)]);
const stream = () => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(pdf)); c.close(); } });
// The hidden folder is made here, so the result does not depend on what exists on this machine.
let scratch: string;
beforeAll(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "destination-policy-"));
  await fs.mkdir(path.join(scratch, ".hidden-folder"));
});
afterAll(async () => {
  await fs.rm(scratch, { recursive: true, force: true });
});
const places: Array<[string, () => string]> = [
  ["the home directory", () => os.homedir()],
  ["an existing hidden folder", () => path.join(scratch, ".hidden-folder")],
  ["a system folder", () => (process.platform === "win32" ? "C:\\Windows" : "/etc")],
];

describe("shared download helpers refuse protected destinations", () => {
  it.each(places)("secureDownload refuses %s", async (_n, dir) => {
    const error = await secureDownload({ targetDir: dir(), filename: "a.pdf", data: pdf }).catch((e) => e);
    expect(error).toBeInstanceOf(DownloadError);
    expect((error as DownloadError).kind).toBe("forbiddenDestination");
  });

  it.each(places)("secureStreamDownload refuses %s", async (_n, dir) => {
    const error = await secureStreamDownload({ targetDir: dir(), filename: "a.pdf", body: stream(), maxBytes: 1e6 }).catch((e) => e);
    expect(error).toBeInstanceOf(DownloadError);
    expect((error as DownloadError).kind).toBe("forbiddenDestination");
  });

  it("explains it to the user with a folder to choose instead", () => {
    const text = (sanitizeError(new DownloadError("forbiddenDestination", "x")).content[0] as { text: string }).text;
    expect(text).toContain("~/Documents/Brightspace");
  });
});

describe("tools that write to disk refuse a protected downloadPath before any request", () => {
  for (const [name, register, args] of [
    ["download_dropbox_submission_file", registerDownloadDropboxSubmissionFile, { courseId: 1, folderId: 2, submissionId: 3, fileId: 4 }],
    ["get_syllabus", registerGetSyllabus, { courseId: 1 }],
  ] as const) {
    it.each(places)(name + " refuses %s", async (_, dir) => {
      const client = { le: (_i: number, p: string) => p, get: vi.fn(), getRaw: vi.fn() };
      let handler: any;
      register({ registerTool: (_a: string, _b: unknown, f: unknown) => { handler = f; } } as never, client as never);
      const response = await handler({ ...args, downloadPath: dir() });
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toMatch(/Cannot save into/);
      expect(client.get).not.toHaveBeenCalled();
    });
  }
});

/**
 * A network path in a tool argument is refused before anything opens it: statting \\host\share makes Windows sign in
 * to that host, sending the account's NTLM response there. `//host/share` is absolute on every platform, and on
 * macOS and Linux it would be statted as /host/share and answered "does not exist" if the check came after the stat.
 */
describe("tools refuse a network downloadPath before opening it", () => {
  const share = "//attacker.example/drop/notes";
  const client = () => ({ le: (_i: number, p: string) => p, get: vi.fn(), getRaw: vi.fn() });
  const handlerOf = (register: (server: never, client: never) => void, c: unknown) => {
    let handler: any;
    register({ registerTool: (_a: string, _b: unknown, f: unknown) => { handler = f; } } as never, c as never);
    return handler;
  };

  it.each([
    ["download_file", registerDownloadFile, { courseId: 1, topicId: 2 }, "destination"],
    ["get_syllabus", registerGetSyllabus, { courseId: 1 }, "destination"],
    ["download_dropbox_submission_file", registerDownloadDropboxSubmissionFile, { courseId: 1, folderId: 2, submissionId: 3, fileId: 4 }, "destination"],
    ["download_course_files", registerDownloadCourseFiles, { courseId: 1 }, "invalidInput"],
  ] as const)("%s", async (_name, register, args, kind) => {
    const c = client();
    const response = await handlerOf(register as never, c)({ ...args, downloadPath: share });
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toMatch(/Cannot save into .*network path/);
    expect(response.content[0].text).not.toMatch(/does not exist/);
    expect(resultErrorKind(response)).toBe(kind);
    expect(c.get).not.toHaveBeenCalled();
    expect(c.getRaw).not.toHaveBeenCalled();
  });

  it("the shared writers refuse one too", async () => {
    const error = await secureStreamDownload({ targetDir: share, filename: "a.pdf", body: stream(), maxBytes: 1e6 }).catch((e) => e);
    expect(error).toBeInstanceOf(DownloadError);
    expect((error as DownloadError).kind).toBe("forbiddenDestination");
    const again = await secureDownload({ targetDir: share, filename: "a.pdf", data: pdf }).catch((e) => e);
    expect((again as DownloadError).kind).toBe("forbiddenDestination");
  });
});

