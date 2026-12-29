import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pdfBuffer } from "../download-fixtures.js";
import { secureDownload, secureStreamDownload } from "../../src/utils/download-helpers.js";
import { DownloadError, diskWriteFailure, type DownloadFailureKind } from "../../src/utils/download-errors.js";
import { sanitizeError } from "../../src/tools/tool-helpers.js";
import { failureReason } from "../../src/utils/diagnostics.js";
import { errorKind } from "../../src/utils/error-kind.js";

/**
 * A disk that cannot take the file is not a dropped connection. The stream
 * helper used to call any write failure that left the body short "Download
 * incomplete: the connection closed", which sent students to retry a download
 * that could never work (and the sync to retry it three times).
 */

const writes = vi.hoisted(() => ({ failWith: undefined as NodeJS.ErrnoException | undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createWriteStream: ((file: string, options?: object) => {
      const { failWith } = writes;
      if (!failWith) return actual.createWriteStream(file, options as never);
      return new Writable({ write: (_chunk, _encoding, callback) => callback(failWith) });
    }) as typeof actual.createWriteStream,
  };
});

const PDF = pdfBuffer(2048);
const errno = (code: string, syscall = "write") =>
  Object.assign(new Error(`${code}: simulated, ${syscall}`), { code, syscall }) as NodeJS.ErrnoException;

function bodyOf(bytes: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "download-disk-"));
  writes.failWith = undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.chmod(dir, 0o755).catch(() => {});
  await fs.rm(dir, { recursive: true, force: true });
});

const save = () =>
  secureStreamDownload({ targetDir: dir, filename: "Notes.pdf", body: bodyOf(PDF), maxBytes: 10_000_000, expectedBytes: PDF.length * 2 }).catch((e) => e);

describe("diskWriteFailure", () => {
  it.each<[string, DownloadFailureKind]>([
    ["ENOSPC", "diskFull"], ["EDQUOT", "diskFull"], ["EACCES", "diskPermission"],
    ["EPERM", "diskPermission"], ["EROFS", "readOnly"], ["EBUSY", "fileBusy"],
  ])("names %s as %s", (code, kind) => {
    const failure = diskWriteFailure(errno(code));
    expect(failure).toBeInstanceOf(DownloadError);
    expect(failure?.kind).toBe(kind);
  });

  it("leaves everything else alone", () => {
    expect(diskWriteFailure(errno("ENOENT"))).toBeUndefined();
    expect(diskWriteFailure(errno("EACCES", "connect"))).toBeUndefined();
    expect(diskWriteFailure(new DownloadError("tooLarge", "big"))).toBeUndefined();
    expect(diskWriteFailure(new TypeError("terminated", { cause: errno("ECONNRESET", "read") }))).toBeUndefined();
    // A cut connection carries its code on the cause, never on the error itself.
    expect(diskWriteFailure(new TypeError("fetch failed", { cause: errno("EPERM") }))).toBeUndefined();
    expect(diskWriteFailure(undefined)).toBeUndefined();
  });
});

describe("secureStreamDownload: the disk cannot take the file", () => {
  it.each<[string, DownloadFailureKind]>([
    ["ENOSPC", "diskFull"], ["EACCES", "diskPermission"], ["EPERM", "diskPermission"],
    ["EROFS", "readOnly"], ["EBUSY", "fileBusy"],
  ])("a %s while writing is %s, not an incomplete download", async (code, kind) => {
    writes.failWith = errno(code);
    const error = await save();
    expect(error).toBeInstanceOf(DownloadError);
    expect((error as DownloadError).kind).toBe(kind);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("still reports a connection cut as incomplete", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(PDF.subarray(0, 100)));
        controller.error(new TypeError("terminated"));
      },
    });
    const error = await secureStreamDownload({ targetDir: dir, filename: "Notes.pdf", body, maxBytes: 10_000_000, expectedBytes: PDF.length }).catch((e) => e);
    expect((error as DownloadError).kind).toBe("incomplete");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder that cannot be written to is a permission problem", async () => {
    await fs.chmod(dir, 0o555);
    const error = await save();
    expect((error as DownloadError).kind).toBe("diskPermission");
  });
});

describe("secureDownload: the disk cannot take the file", () => {
  it("names a full disk", async () => {
    vi.spyOn(fs, "writeFile").mockRejectedValueOnce(errno("ENOSPC"));
    const error = await secureDownload({ targetDir: dir, filename: "Notes.pdf", data: PDF }).catch((e) => e);
    expect((error as DownloadError).kind).toBe("diskFull");
  });

  it("removes the part of the file that did fit", async () => {
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file, _data, options) => {
      await write(file, PDF.subarray(0, 100), options);
      throw errno("ENOSPC");
    });
    const error = await secureDownload({ targetDir: dir, filename: "Notes.pdf", data: PDF }).catch((e) => e);
    expect((error as DownloadError).kind).toBe("diskFull");
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("leaves a file alone that another program made under the same name in the meantime", async () => {
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file, data, options) => {
      await write(file, "theirs");
      return write(file, data, options);
    });
    await expect(secureDownload({ targetDir: dir, filename: "Notes.pdf", data: PDF })).rejects.toThrow(/EEXIST/);
    expect(await fs.readFile(path.join(dir, "Notes.pdf"), "utf8")).toBe("theirs");
  });
});

describe("what the student is told", () => {
  const text = (kind: DownloadFailureKind) => {
    const result = sanitizeError(new DownloadError(kind, "x"));
    return result.content[0].type === "text" ? result.content[0].text : "";
  };

  it.each<[DownloadFailureKind, RegExp]>([
    ["diskFull", /full/i], ["diskPermission", /permission was denied, or another program has it locked/],
    ["readOnly", /read-only/], ["fileBusy", /Another program is using/],
  ])("says what happened for %s", (kind, words) => {
    expect(text(kind)).toMatch(words);
    expect(text(kind)).not.toMatch(/connection/i);
    expect(text(kind)).toMatch(/^Could not save the file\./);
  });

  it("is reported as a destination problem, with the reason the usage reports already use", () => {
    const full = new DownloadError("diskFull", "x");
    expect(errorKind(full)).toBe("destination");
    expect(failureReason(full)).toBe("diskFull");
    expect(failureReason(new DownloadError("readOnly", "x"))).toBe("readOnly");
    expect(failureReason(new DownloadError("fileBusy", "x"))).toBe("fileBusy");
    expect(failureReason(new DownloadError("diskPermission", "x"))).toBe("diskPermission");
  });
});
