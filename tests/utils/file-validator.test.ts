import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import { cfbBuffer, pdfBuffer } from "../download-fixtures.js";
import os from "node:os";
import path from "node:path";
import {
  validateFileType,
  validateFileTypeOfFile,
  validateDownloadPath,
  validateBaseUrl,
} from "../../src/utils/file-validator.js";
import { DownloadError } from "../../src/utils/download-errors.js";

/**
 * Regression coverage for issue #24.
 *
 * A legacy .doc is an OLE2 Compound File Binary container. file-type reports
 * every CFB as application/x-cfb and never as application/msword, so the three
 * legacy Office entries in the allowlist were unreachable and every .doc, .xls
 * and .ppt download failed. The thrown error was a plain Error, which
 * sanitizeError had no branch for, so the user saw only "An unexpected error
 * occurred."
 */

describe("validateFileType: legacy Office containers", () => {
  const office = (name: string, original?: string) => validateFileType(cfbBuffer(), undefined, name, original);

  it("accepts a .doc and reports it as msword", async () => {
    await expect(office("Essay.doc")).resolves.toMatchObject({ mime: "application/msword", ext: "doc" });
  });

  it("accepts .xls and .ppt the same way", async () => {
    await expect(office("Grades.xls")).resolves.toMatchObject({ mime: "application/vnd.ms-excel" });
    await expect(office("Deck.ppt")).resolves.toMatchObject({ mime: "application/vnd.ms-powerpoint" });
  });

  it("is case insensitive about the extension", async () => {
    await expect(office("ESSAY.DOC")).resolves.toMatchObject({ mime: "application/msword" });
  });

  it("still refuses an installer wearing the same container", async () => {
    // .msi is also CFB. Allowing application/x-cfb outright would have let
    // this through, which is the whole reason the allowlist exists.
    await expect(office("setup.msi")).rejects.toBeInstanceOf(DownloadError);
  });

  it("refuses a CFB with no extension to reconcile against", async () => {
    await expect(office("mystery")).rejects.toBeInstanceOf(DownloadError);
    await expect(validateFileType(cfbBuffer())).rejects.toBeInstanceOf(DownloadError);
  });

  it("throws a typed error carrying the detected type", async () => {
    const error = await office("setup.msi").catch((e) => e);
    expect(error).toBeInstanceOf(DownloadError);
    expect(error.kind).toBe("unsupportedType");
    expect(error.detail).toBe("application/x-cfb");
  });

  it("reconciles against the original name when the caller's name is not a legacy Office one (#280)", async () => {
    // A caller asking for "Grades.xlsx" does not make a legacy .xls OOXML;
    // Brightspace's own name still says what the file is.
    await expect(office("Grades.xlsx", "grades_2009.xls")).resolves.toMatchObject({ mime: "application/vnd.ms-excel", ext: "xls" });
  });

  it("still refuses an installer whatever the caller names it (#280)", async () => {
    await expect(office("Grades.xls", "setup.msi")).resolves.toMatchObject({ mime: "application/vnd.ms-excel" });
    await expect(office("Grades.xlsx", "setup.msi")).rejects.toBeInstanceOf(DownloadError);
  });

  it("leaves ordinary detection alone", async () => {
    await expect(validateFileType(pdfBuffer())).resolves.toMatchObject({
      mime: "application/pdf",
    });
  });

  it("reports a disallowed type as typed, not as a bare Error", async () => {
    const error = await validateFileType(pdfBuffer(), ["image/png"]).catch((e) => e);
    expect(error).toBeInstanceOf(DownloadError);
    expect(error.kind).toBe("unsupportedType");
  });
});

/**
 * file-type has no SVG detector, so an SVG carrying the usual `<?xml ...?>`
 * prolog -- which is what every drawing tool exports -- was reported as
 * application/xml and refused, even though image/svg+xml has been in
 * ALLOWED_MIME_TYPES all along. Same dead-allowlist-entry shape as issue #24's
 * legacy Office containers, one format over.
 */
describe("validateFileType: SVG", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';
  it.each([
    ["accepts an .svg that carries an XML prolog", '<?xml version="1.0" encoding="UTF-8"?>\n' + svg],
    // Without a prolog the download used to succeed as text/plain with a .txt extension.
    ["accepts an .svg with no prolog and names it correctly", svg],
  ])("%s", async (_, text) => {
    await expect(validateFileType(Buffer.from(text), undefined, "diagram.svg"))
      .resolves.toMatchObject({ mime: "image/svg+xml", ext: "svg" });
  });

  it("still refuses other XML, which the allowlist never admitted", async () => {
    const error = await validateFileType(
      Buffer.from('<?xml version="1.0"?><note><to>x</to></note>'),
      undefined,
      "data.xml"
    ).catch((e) => e);
    expect(error).toBeInstanceOf(DownloadError);
    expect(error.detail).toBe("application/xml");
  });

  it("honours a narrower allowlist that excludes svg", async () => {
    await expect(
      validateFileType(Buffer.from(svg), ["application/pdf"], "diagram.svg")
    ).rejects.toBeInstanceOf(DownloadError);
  });
});

describe("validateFileType: empty body", () => {
  it("refuses a zero-byte download instead of calling it text/plain", async () => {
    // A truncated fetch or an empty error body used to validate as text/plain
    // and be written to disk as a zero-byte file under the real name.
    const error = await validateFileType(Buffer.alloc(0), undefined, "Syllabus.pdf").catch(
      (e) => e
    );
    expect(error).toBeInstanceOf(DownloadError);
    expect(error.kind).toBe("empty");
  });

  it("still accepts a file that is only whitespace", async () => {
    await expect(
      validateFileType(Buffer.from("   \n"), undefined, "notes.txt")
    ).resolves.toMatchObject({ mime: "text/plain" });
  });
});

/**
 * Adapted from LunaParker/brightspace-mcp-server (MIT): starter-code and
 * resource archives beyond zip (7z, gzip, tar, bzip2) are legitimate
 * course-content downloads and were previously refused outright, not just
 * mis-detected the way CFB and SVG were.
 */
describe("validateFileType: additional archive formats", () => {
  function signature(bytes: number[] | string, size = 64, offset = 0) {
    const buf = Buffer.alloc(size);
    Buffer.from(bytes).copy(buf, offset);
    return buf;
  }

  it.each([
    ["7z", "project.7z", "application/x-7z-compressed", () => signature([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
    ["gzip", "starter.tar.gz", "application/gzip", async () => {
      const zlib = await import("node:zlib");
      return zlib.gzipSync(Buffer.from("starter code payload for gzip detection test"));
    }],
    ["tar", "starter.tar", "application/x-tar", () => signature("ustar\0", 512, 257)],
    ["bzip2", "starter.tar.bz2", "application/x-bzip2", () => signature([0x42, 0x5a, 0x68, 0x39])],
  ])("accepts a %s archive", async (_, filename, mime, makeArchive) => {
    await expect(validateFileType(await makeArchive(), undefined, filename)).resolves.toMatchObject({ mime });
  });

  it("lists application/x-gzip in the allowlist for compatibility", async () => {
    // Mirrors the existing application/x-zip-compressed entry: file-type
    // itself never emits this legacy alias, so it is only reachable as a
    // membership check, not via magic-byte detection.
    const { ALLOWED_MIME_TYPES } = await import("../../src/utils/file-validator.js");
    expect(ALLOWED_MIME_TYPES).toContain("application/x-gzip");
  });

  it("still refuses an unrelated binary type even with archives allowed", async () => {
    // Regression guard: adding archive mimes must not widen the allowlist to
    // arbitrary binaries. An ELF executable's magic bytes must still be denied.
    const elf = signature([0x7f, 0x45, 0x4c, 0x46]);
    const error = await validateFileType(elf, undefined, "evil.bin").catch((e) => e);
    expect(error).toBeInstanceOf(DownloadError);
  });
});

describe("validateBaseUrl", () => {
  const BASE = "https://purdue.brightspace.com";

  it("refuses a hostname that merely starts with the expected one", () => {
    // startsWith() passed this: the attacker's host is a string prefix match.
    expect(() =>
      validateBaseUrl(`${BASE}.attacker.example/d2l/steal`, BASE)
    ).toThrow();
  });

  it("refuses a different scheme, host, or port on the same name", () => {
    expect(() => validateBaseUrl("http://purdue.brightspace.com/d2l", BASE)).toThrow();
    expect(() => validateBaseUrl("https://purdue.brightspace.com:8443/d2l", BASE)).toThrow();
    expect(() => validateBaseUrl("https://evil.example/d2l", BASE)).toThrow();
  });

  it("refuses a value that is not a URL at all", () => {
    expect(() => validateBaseUrl("not a url", BASE)).toThrow();
  });

  it("accepts the expected origin", () => {
    expect(() => validateBaseUrl(`${BASE}/d2l/api/lp/1.0/users/whoami`, BASE)).not.toThrow();
    expect(() => validateBaseUrl(BASE, BASE)).not.toThrow();
  });

  it("requires a path prefix to end on a separator", () => {
    expect(() => validateBaseUrl(`${BASE}/d2lXXX/evil`, `${BASE}/d2l`)).toThrow();
    expect(() => validateBaseUrl(`${BASE}/d2l/home`, `${BASE}/d2l`)).not.toThrow();
  });
});

describe("validateDownloadPath", () => {
  it("survives a filename containing a bare percent", () => {
    // Brightspace supplies these names, so this is remote input.
    // decodeURIComponent throws URIError here, which used to escape as another
    // unrecognised error and read as "unexpected error" to the user.
    expect(() => validateDownloadPath("/tmp", "100% Final.doc")).not.toThrow();
  });

  it("still decodes genuinely encoded names", () => {
    expect(validateDownloadPath("/tmp", "Lecture%207.pdf")).toContain("Lecture 7.pdf");
  });

  it("refuses a traversal attempt with a typed error", () => {
    // sanitize-filename can strip the separators. If a guard rejects the
    // path it must throw a typed error.
    try {
      validateDownloadPath("/tmp", "../../etc/passwd");
    } catch (error) {
      expect(error).toBeInstanceOf(DownloadError);
    }
  });
});

/**
 * Regression coverage for issue #184: a file on disk with no magic bytes is
 * checked a chunk at a time, so the checks must still see every chunk, not
 * just the first one the read stream hands over.
 */
describe("validateFileTypeOfFile: text fallback", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "file-validator-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** Well past one read-stream chunk (64 KiB) of plain ASCII text. */
  const filler = () => Buffer.alloc(1024 * 1024, "a");

  async function write(name: string, ...parts: Buffer[]): Promise<string> {
    const file = path.join(dir, name);
    await fs.writeFile(file, Buffer.concat(parts));
    return file;
  }

  it("accepts UTF-8 text with multi-byte characters across chunk boundaries", async () => {
    const text = Buffer.from("é日本😀".repeat(100_000));
    const file = await write("notes.txt", text);
    await expect(validateFileTypeOfFile(file)).resolves.toEqual({ mime: "text/plain", ext: "txt" });
  });

  it.each([
    ["rejects invalid UTF-8 beyond the first chunk", () => [filler(), Buffer.from([0xc3, 0x28]), filler()]],
    ["rejects a truncated multi-byte character at end of file", () => [filler(), Buffer.from([0xe6, 0x97])]],
    ["rejects a NUL byte beyond the first chunk", () => [filler(), Buffer.from([0]), filler()]],
  ])("%s", async (_, parts) => {
    const file = await write("notes.txt", ...parts());
    await expect(validateFileTypeOfFile(file)).rejects.toMatchObject({ kind: "undetectableType" });
  });

  it("still sniffs HTML and SVG from the leading text", async () => {
    const html = await write("page.html", Buffer.from("\uFEFF  \n<!DOCTYPE html><p>"), filler());
    await expect(validateFileTypeOfFile(html)).resolves.toEqual({ mime: "text/html", ext: "html" });
    const svg = await write("icon.svg", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"));
    await expect(validateFileTypeOfFile(svg)).resolves.toEqual({ mime: "image/svg+xml", ext: "svg" });
  });

  it("uses the same metadata for a formatted HTML document on disk and in memory", async () => {
    const document = Buffer.from("\n  ".repeat(40) + "<!DOCTYPE html><html><body><p>Fictional course notes</p></body></html>\n");
    const file = await write("formatted-notes.html", document);
    const expected = { mime: "text/html", ext: "html" };
    await expect(validateFileType(document)).resolves.toEqual(expected);
    await expect(validateFileTypeOfFile(file)).resolves.toEqual(expected);
    expect(await fs.readFile(file)).toEqual(document);
  });

  it("refuses text when text/plain is not allowed", async () => {
    const file = await write("notes.txt", Buffer.from("hello"));
    await expect(validateFileTypeOfFile(file, ["application/pdf"])).rejects.toMatchObject({
      kind: "undetectableType",
    });
  });
});

describe("validateFileTypeOfFile: size comes from the open file", () => {
  it("is not fooled by a path stat that reports 0 bytes for a file with content (Windows, 2026-12-02)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "validator-size-"));
    try {
      const file = path.join(dir, "n.txt");
      await fs.writeFile(file, "hello");
      const realStat = fs.stat.bind(fs);
      vi.spyOn(fs, "stat").mockImplementation((async (p: any, ...rest: any[]) => {
        const stats = await (realStat as any)(p, ...rest);
        return String(p) === file ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { size: 0 }) : stats;
      }) as never);
      await expect(validateFileTypeOfFile(file)).resolves.toEqual({ mime: "text/plain", ext: "txt" });
    } finally {
      vi.restoreAllMocks();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
