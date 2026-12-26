import { fileResponse, largePdfStream, pdfBuffer } from "../download-fixtures.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { toolHandler, le, parse, textOf } from "./tool-fixtures.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerDownloadDropboxSubmissionFile } from "../../src/tools/download-dropbox-submission-file.js";
import { ApiError } from "../../src/api/errors.js";
import { MAX_FILE_SIZE, DISK_MAX_FILE_SIZE } from "../../src/utils/file-validator.js";
import { secureStreamDownload } from "../../src/utils/download-helpers.js";

// Wrap the real helper so tests can see which cap the tool hands it.
vi.mock("../../src/utils/download-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/download-helpers.js")>();
  return { ...actual, secureStreamDownload: vi.fn(actual.secureStreamDownload) };
});

const COURSE_ID = 101;
const FOLDER_ID = 55;
const SUBMISSION_ID = 9001;
const FILE_ID = 1;

const submissionsList = (fileSize = 512) => [
  {
    Id: SUBMISSION_ID,
    Files: [{ FileId: FILE_ID, FileName: "hw1.pdf", Size: fileSize }],
  },
];

interface Setup {
  submissionsResult?: unknown | (() => never);
  rawResult?: unknown | (() => never);
  body?: Buffer | ReadableStream<Uint8Array>;
  contentLength?: number;
}

async function download(
  { submissionsResult = submissionsList(), rawResult, body = pdfBuffer(), contentLength }: Setup = {},
  overrides: object = {},
) {
  const apiClient = {
    le,
    get: vi.fn(async (_p: string) => {
      if (typeof submissionsResult === "function") return (submissionsResult as () => never)();
      return submissionsResult;
    }),
    getRaw: vi.fn(async (_p: string) => {
      if (typeof rawResult === "function") return (rawResult as () => never)();
      const length = contentLength ?? (body instanceof Buffer ? body.byteLength : undefined);
      return fileResponse(body, length === undefined ? {} : { "Content-Length": String(length) });
    }),
  };

  const call = toolHandler(registerDownloadDropboxSubmissionFile, apiClient);
  const result = await call({
    courseId: COURSE_ID, folderId: FOLDER_ID, submissionId: SUBMISSION_ID,
    fileId: FILE_ID, downloadPath: targetDir, ...overrides,
  });
  return { result, apiClient };
}

let root: string;
let targetDir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "download-dropbox-"));
  targetDir = path.join(root, "a", "b");
  await fs.mkdir(targetDir, { recursive: true });
});

afterEach(async () => {
  vi.mocked(secureStreamDownload).mockClear();
  await fs.rm(root, { recursive: true, force: true });
});

describe("download_dropbox_submission_file", () => {
  it("streams the file to disk through secureStreamDownload with the disk size cap", async () => {
    const { result } = await download();

    expect(result.isError).toBeUndefined();
    const parsed = parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.mimeType).toBe("application/pdf");
    expect(await fs.readFile(parsed.filePath)).toHaveLength(pdfBuffer().byteLength);
    expect(vi.mocked(secureStreamDownload)).toHaveBeenCalledWith(
      expect.objectContaining({ targetDir, filename: "hw1.pdf", maxBytes: DISK_MAX_FILE_SIZE })
    );
  });

  // #185: the staff download tool still buffered submissions under a 50 MB cap
  // after download_file's disk mode moved to streaming.
  it("downloads a submission whose listed size is 150 MB, streaming it to disk", async () => {
    const { result, apiClient } = await download({
      submissionsResult: submissionsList(150 * 1024 * 1024),
      body: largePdfStream(60),
      contentLength: 60 * 1024 * 1024,
    }, { customFilename: "Group 4 deck.pdf" });

    expect(result.isError).toBeUndefined();
    const parsed = parse(result);
    expect(parsed).toMatchObject({
      success: true,
      filePath: path.join(targetDir, "Group 4 deck.pdf"),
      fileSize: 60 * 1024 * 1024,
      mimeType: "application/pdf",
      originalFilename: "hw1.pdf",
    });
    expect((await fs.stat(parsed.filePath)).size).toBe(60 * 1024 * 1024);
    expect(apiClient.getRaw).toHaveBeenCalledTimes(1);
    // D2L's single-file route: no "/download" suffix (that path answers 404 on a live school).
    expect(apiClient.getRaw.mock.calls[0][0]).toMatch(/\/submissions\/\d+\/files\/\d+$/);
    // Only the published file is left; the temporary .part file is gone.
    expect(await fs.readdir(targetDir)).toEqual(["Group 4 deck.pdf"]);
  });

  it("saves a body over 50 MB even when the listed size and Content-Length are small", async () => {
    const { result } = await download({ body: largePdfStream(MAX_FILE_SIZE / 1024 / 1024 + 1), contentLength: 0 });

    expect(result.isError).toBeUndefined();
    expect(parse(result).fileSize).toBe(MAX_FILE_SIZE + 1024 * 1024);
  });

  it("refuses a file whose listed size exceeds the 2 GB disk cap before downloading anything", async () => {
    const { result, apiClient } = await download({ submissionsResult: submissionsList(DISK_MAX_FILE_SIZE + 1) });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("too large");
    expect(textOf(result)).toContain(`Maximum allowed: ${DISK_MAX_FILE_SIZE / 1024 / 1024}MB`);
    expect(apiClient.getRaw).not.toHaveBeenCalled();
    expect(await fs.readdir(targetDir)).toEqual([]);
  });

  it("refuses a download whose Content-Length exceeds the disk cap without writing anything", async () => {
    const { result } = await download({ contentLength: 3 * 1024 * 1024 * 1024 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("too large");
    expect(vi.mocked(secureStreamDownload)).not.toHaveBeenCalled();
    expect(await fs.readdir(targetDir)).toEqual([]);
  });

  it("returns the instructor/TA note when Brightspace refuses the download itself with 403", async () => {
    const { result } = await download({
      rawResult: () => { throw new ApiError(403, "/download", "Forbidden"); },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Instructor or TA access required for this course");
    expect(await fs.readdir(targetDir)).toEqual([]);
  });

  it("refuses a file type that is not on the allowlist, leaving nothing behind", async () => {
    // No recognizable magic-byte signature, and a NUL byte rules out the
    // plain-text fallback too, so validateFileType has nothing to allow.
    const unknownBinary = Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), Buffer.alloc(64, 0xff)]);
    const { result } = await download({ body: unknownBinary }, { customFilename: "totally-safe.pdf" });

    expect(result.isError).toBe(true);
    expect(await fs.readdir(targetDir)).toEqual([]);
  });

  it("returns a clear instructor/TA note on 403 while listing submissions, not a generic error", async () => {
    const { result } = await download({
      submissionsResult: () => { throw new ApiError(403, "/submissions/", "Forbidden"); },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Instructor or TA access required for this course");
  });

  it("reports the folder as not found on 404 while listing submissions", async () => {
    const { result } = await download({
      submissionsResult: () => { throw new ApiError(404, "/submissions/", "Not Found"); },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`Folder ${FOLDER_ID} not found`);
  });

  it("rejects a relative downloadPath", async () => {
    const { result } = await download({}, { downloadPath: "relative/path" });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("absolute path");
  });

  it("names the unknown file id and lists what is actually available", async () => {
    const { result } = await download({}, { fileId: 999 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("hw1.pdf");
  });
});

