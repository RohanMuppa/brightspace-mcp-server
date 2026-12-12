import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { oversizeBody, CHUNKS_AT_CAP } from "./oversize-body.js";

vi.mock("../../src/utils/update-checker.js", () => ({ getUpdateNotice: vi.fn(() => null) }));

const { getUpdateNotice } = await import("../../src/utils/update-checker.js");
const {
  registerDownloadFile,
  parseContentDispositionFilename,
} = await import("../../src/tools/download-file.js");

/**
 * download_file had no test of its own. Both of the things it gets from the
 * remote side — the Content-Disposition filename and the dropbox submission
 * list — are covered here, because both were wrong.
 */

const COURSE = 101;

/** A buffer file-type recognises as a PDF, so the allowlist lets it through. */
function pdfBuffer(): Buffer {
  return Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(512)]);
}

/** The smallest one-page PDF that really renders the given text (mirrors tests/utils/pdf-extractor.test.ts). */
function minimalPdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });

  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, "latin1");
}

/** A buffer file-type recognises as a JPEG purely from its header bytes. */
function jpegBuffer(): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(256)]);
}

/**
 * A buffer file-type recognises as a PNG. Unlike JPEG, file-type's PNG
 * detector reads past the signature for a real IHDR chunk (13 bytes, by
 * name) followed by a chunk it can name as IDAT before it trusts the magic
 * bytes alone — the rest of the file can be arbitrary padding to reach
 * `totalSize` since detection returns as soon as it sees the IDAT header.
 */
function pngBuffer(totalSize: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdrHeader = Buffer.alloc(8);
  ihdrHeader.writeUInt32BE(13, 0);
  ihdrHeader.write("IHDR", 4, "latin1");
  const ihdrDataAndCrc = Buffer.alloc(13 + 4); // contents unchecked by file-type

  const idatHeader = Buffer.alloc(8);
  idatHeader.writeUInt32BE(0, 0);
  idatHeader.write("IDAT", 4, "latin1");

  const head = Buffer.concat([signature, ihdrHeader, ihdrDataAndCrc, idatHeader]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, totalSize - head.length))]);
}

/**
 * Build a minimal real ZIP archive (stored entries, no compression) so
 * file-type's own zip scanner — not just our in-repo zip-extract.ts reader —
 * recognises it. Mirrors the helper in tests/utils/zip-extract.test.ts.
 */
function buildZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf-8");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8); // stored, no compression
    local.writeUInt32LE(0, 14); // crc, unchecked by either reader
    local.writeUInt32LE(entry.content.length, 18);
    local.writeUInt32LE(entry.content.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const localBlock = Buffer.concat([local, name, entry.content]);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(entry.content.length, 20);
    central.writeUInt32LE(entry.content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));

    locals.push(localBlock);
    offset += localBlock.length;
  }

  const centralBlock = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBlock.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBlock, eocd]);
}

/**
 * A DOCX file-type will actually identify as
 * application/vnd.openxmlformats-officedocument.wordprocessingml.document:
 * a [Content_Types].xml declaring word/document.xml's content type (the
 * ".main+xml" suffix is how file-type's own detector reads this, matching a
 * real DOCX) plus the document part itself.
 */
function fakeDocxBuffer(text: string): Buffer {
  const contentTypes = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      "</Types>",
    "utf-8"
  );
  const documentXml = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    "utf-8"
  );
  return buildZip([
    { name: "[Content_Types].xml", content: contentTypes },
    { name: "word/document.xml", content: documentXml },
  ]);
}

/** A plain ZIP with no Office parts — file-type reports it as application/zip. */
function plainZipBuffer(): Buffer {
  return buildZip([{ name: "readme.txt", content: Buffer.from("just a zip, nothing office about it") }]);
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

interface Setup {
  /** Content-Disposition header returned for a content-topic download. */
  disposition?: string;
  /** What GET .../mysubmissions/ answers with. */
  submissions?: unknown;
  /** What GET .../news/(newsId) answers with. */
  newsItem?: unknown;
  /** Content-Length header on the raw download. */
  contentLength?: number;
  body?: Buffer | ReadableStream<Uint8Array>;
  /** Pass null to simulate no stored session cookie for getPageRaw. */
  pageResponse?: null;
  /** Content-Type header getPageRaw answers with. */
  pageContentType?: string;
}

/**
 * A PDF of `megabytes` MB delivered in 1 MB chunks, so a test can push a file
 * past the old 50 MB cap without ever holding it in one buffer.
 */
function largePdfStream(megabytes: number): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent === megabytes) return controller.close();
      controller.enqueue(sent === 0 ? Buffer.concat([Buffer.from("%PDF-1.4\n"), chunk.subarray(9)]) : chunk);
      sent += 1;
    },
  });
}

function setup({ disposition, submissions, newsItem, contentLength, body = pdfBuffer(), pageResponse, pageContentType }: Setup) {
  const rawRequested: string[] = [];

  const pageRequested: string[] = [];
  const apiClient = {
    origin: "https://purdue.brightspace.com",
    le: (orgUnitId: number, p: string) => `/d2l/api/le/1.0/${orgUnitId}${p}`,
    getPageRaw: vi.fn(async (p: string) => {
      pageRequested.push(p);
      if (pageResponse === null) return null;
      return new Response(body instanceof Buffer ? toArrayBuffer(body) : body, {
        status: 200,
        headers: {
          ...(disposition ? { "Content-Disposition": disposition } : {}),
          ...(pageContentType ? { "Content-Type": pageContentType } : {}),
        },
      });
    }),
    get: vi.fn(async (p: string) => (p.includes("/news/") ? newsItem : submissions)),
    getRaw: vi.fn(async (p: string) => {
      rawRequested.push(p);
      return new Response(body instanceof Buffer ? toArrayBuffer(body) : body, {
        status: 200,
        headers: {
          ...(disposition ? { "Content-Disposition": disposition } : {}),
          ...(contentLength !== undefined ? { "Content-Length": String(contentLength) } : {}),
        },
      });
    }),
  };

  let handler: (args: unknown) => Promise<any>;
  const server = {
    registerTool: (_n: string, _m: unknown, fn: (args: unknown) => Promise<any>) => {
      handler = fn;
    },
  };

  registerDownloadFile(server as any, apiClient as any);
  return { call: (args: unknown) => handler!(args), rawRequested, pageRequested };
}

const parse = (result: any) => JSON.parse(result.content[0].text);
const textOf = (result: any) =>
  result.content.map((c: any) => c.text ?? "").join("\n");

let root: string;
let targetDir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "download-file-"));
  targetDir = path.join(root, "a", "b");
  await fs.mkdir(targetDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** Everything that landed anywhere under root, relative to root. */
async function walk(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await walk(path.join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out;
}

describe("parseContentDispositionFilename", () => {
  it("reads quoted, bare and RFC 5987 forms, preferring the extended one", () => {
    expect(parseContentDispositionFilename('attachment; filename="report.pdf"')).toBe(
      "report.pdf"
    );
    expect(parseContentDispositionFilename("attachment; filename=Lecture 7.pdf")).toBe(
      "Lecture 7.pdf"
    );
    expect(
      parseContentDispositionFilename("attachment; filename*=UTF-8''Lecture%207.pdf")
    ).toBe("Lecture 7.pdf");
    expect(
      parseContentDispositionFilename(
        "attachment; filename=\"a.pdf\"; filename*=UTF-8''b.pdf"
      )
    ).toBe("b.pdf");
    expect(parseContentDispositionFilename("inline")).toBeNull();
  });

  // Not a bug in the parser — the point is that it faithfully hands the
  // separators on, so whatever writes the file is the thing that has to be safe.
  it("passes a traversal-shaped name through verbatim", () => {
    expect(parseContentDispositionFilename('attachment; filename="../../pwned.pdf"')).toBe(
      "../../pwned.pdf"
    );
  });
});

describe("download_file: filenames from Brightspace stay inside the download directory", () => {
  it("does not write above the download directory for a traversing Content-Disposition", async () => {
    const { call } = setup({ disposition: 'attachment; filename="../../pwned.pdf"' });

    const result = await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir });

    // Nothing may exist outside a/b, whether the download succeeded under a
    // sanitized name or was refused outright.
    const written = await walk(root);
    expect(written).not.toContain("pwned.pdf");
    expect(written).not.toContain("a/pwned.pdf");

    if (!result.isError) {
      const reported = parse(result).filePath as string;
      expect(
        path.resolve(reported).startsWith(path.resolve(targetDir) + path.sep)
      ).toBe(true);
    }
  });

  it("does not write above the download directory for a traversing customFilename", async () => {
    const { call } = setup({ disposition: 'attachment; filename="notes.pdf"' });

    await call({
      courseId: COURSE,
      topicId: 7,
      downloadPath: targetDir,
      customFilename: "../../custom.pdf",
    });

    const written = await walk(root);
    expect(written).not.toContain("custom.pdf");
    expect(written).not.toContain("a/custom.pdf");
  });

  it("does not write into a subdirectory named by the remote filename", async () => {
    // path.join would happily aim at a/b/sub/nested.pdf, which does not exist,
    // and the raw ENOENT surfaced as "An unexpected error occurred".
    const { call } = setup({ disposition: 'attachment; filename="sub/nested.pdf"' });

    const result = await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir });

    expect(textOf(result)).not.toContain("An unexpected error occurred");
    if (!result.isError) {
      expect(path.dirname(parse(result).filePath)).toBe(targetDir);
    }
  });

  it("still saves an ordinary file under its own name and reports it", async () => {
    const { call } = setup({ disposition: 'attachment; filename="Lecture 7.pdf"' });

    const payload = parse(
      await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir })
    );

    expect(payload.success).toBe(true);
    expect(payload.filePath).toBe(path.join(targetDir, "Lecture 7.pdf"));
    expect(payload.originalFilename).toBe("Lecture 7.pdf");
    expect(payload.mimeType).toBe("application/pdf");
    expect(await fs.readFile(payload.filePath)).toHaveLength(521);
  });

  it("decodes a filename* name once, so a real %25 in the name survives (#436)", async () => {
    const { call } = setup({ disposition: "attachment; filename*=UTF-8''a%2525b.pdf" });

    const payload = parse(await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir }));

    expect(payload.filePath).toBe(path.join(targetDir, "a%25b.pdf"));
  });

  it("still keeps a decoded filename* name inside the download directory", async () => {
    const { call } = setup({ disposition: "attachment; filename*=UTF-8''..%2F..%2Fpwned.pdf" });

    const result = await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir });

    const written = await walk(root);
    expect(written).not.toContain("pwned.pdf");
    expect(written).not.toContain("a/pwned.pdf");
    if (!result.isError) expect(path.dirname(parse(result).filePath)).toBe(targetDir);
  });

  it("appends a counter rather than overwriting an existing file", async () => {
    await fs.writeFile(path.join(targetDir, "Lecture 7.pdf"), "already here");
    const { call } = setup({ disposition: 'attachment; filename="Lecture 7.pdf"' });

    const payload = parse(
      await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir })
    );

    expect(path.basename(payload.filePath)).toBe("Lecture 7(1).pdf");
    expect(await fs.readFile(path.join(targetDir, "Lecture 7.pdf"), "utf-8")).toBe(
      "already here"
    );
  });
});

/**
 * Issue #280: a released legacy Excel original was refused as
 * application/x-cfb because the type check only looked at customFilename.
 */
describe("download_file: legacy Office originals under a modern customFilename", () => {
  function cfbBuffer(): Buffer {
    const buf = Buffer.alloc(2048);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(buf, 0);
    return buf;
  }

  it("saves a legacy .xls under its true extension and says a compatible reader is needed", async () => {
    const { call } = setup({ disposition: 'attachment; filename="grades_2009.xls"', body: cfbBuffer() });

    const result = await call({
      courseId: COURSE,
      topicId: 7,
      downloadPath: targetDir,
      customFilename: "Grades.xlsx",
    });

    expect(result.isError).toBeFalsy();
    const payload = parse(result);
    expect(payload.filePath).toBe(path.join(targetDir, "Grades.xls"));
    expect(payload.mimeType).toBe("application/vnd.ms-excel");
    expect(payload.originalFilename).toBe("grades_2009.xls");
    expect(payload.note).toContain(".xls");
    expect(await walk(root)).toEqual(["a/b/Grades.xls"]);
  });

  it("keeps the caller's name when it already matches the legacy type", async () => {
    const { call } = setup({ disposition: 'attachment; filename="grades_2009.xls"', body: cfbBuffer() });

    const payload = parse(
      await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir, customFilename: "Grades.xls" })
    );

    expect(payload.filePath).toBe(path.join(targetDir, "Grades.xls"));
    expect(payload.note).toBeUndefined();
  });

  it("still refuses a CFB installer however the caller names it", async () => {
    const { call } = setup({ disposition: 'attachment; filename="setup.msi"', body: cfbBuffer() });

    const result = await call({
      courseId: COURSE,
      topicId: 7,
      downloadPath: targetDir,
      customFilename: "Grades.xlsx",
    });

    expect(result.isError).toBe(true);
    expect(await walk(root)).toEqual([]);
  });

  it("identifies the legacy type inline too", async () => {
    const { call } = setup({ disposition: 'attachment; filename="grades_2009.xls"', body: cfbBuffer() });

    const result = await call({ courseId: COURSE, topicId: 7, customFilename: "Grades.xlsx" });

    expect(result.isError).toBeFalsy();
    expect(parse(result).mimeType).toBe("application/vnd.ms-excel");
  });
});

describe("download_file: dropbox submissions", () => {
  const submission = (id: number, files: unknown[]) => ({ Id: id, Files: files });
  const file = (fileId: number, fileName: string, size = 1024) => ({
    FileId: fileId,
    FileName: fileName,
    Size: size,
  });

  it("finds a file in a later submission, not just the first", async () => {
    // A resubmitted assignment answers with one entry per submission. Reading
    // only submissions[0] reported "not found" for a file the API had just
    // returned, and would have downloaded it under the wrong submission id.
    const { call, rawRequested } = setup({
      submissions: [
        submission(900, [file(11, "draft.pdf")]),
        submission(901, [file(22, "final.pdf")]),
      ],
    });

    const result = await call({
      courseId: COURSE,
      folderId: 5,
      fileId: 22,
      downloadPath: targetDir,
    });

    expect(result.isError).toBeUndefined();
    expect(parse(result).originalFilename).toBe("final.pdf");
    expect(rawRequested[0]).toContain("/submissions/901/files/22");
    expect(rawRequested[0]).not.toContain("/download");
  });

  it("lists every submission's files when the id really is absent", async () => {
    const { call } = setup({
      submissions: [
        submission(900, [file(11, "draft.pdf")]),
        submission(901, [file(22, "final.pdf")]),
      ],
    });

    const result = await call({
      courseId: COURSE,
      folderId: 5,
      fileId: 99,
      downloadPath: targetDir,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("draft.pdf");
    expect(textOf(result)).toContain("final.pdf");
  });

  it("does not crash on a submission that carries no Files array", async () => {
    const { call } = setup({
      submissions: [submission(900, undefined as any), submission(901, [file(22, "final.pdf")])],
    });

    const result = await call({
      courseId: COURSE,
      folderId: 5,
      fileId: 22,
      downloadPath: targetDir,
    });

    expect(textOf(result)).not.toContain("An unexpected error occurred");
    expect(parse(result).originalFilename).toBe("final.pdf");
  });
});

describe("download_file: own submission in the EntityDropbox shape", () => {
  const file = (fileId: number, fileName: string, size = 1024) => ({ FileId: fileId, FileName: fileName, Size: size });
  const inner = (id: number, files: unknown[]) => ({
    Id: id,
    SubmittedBy: { Identifier: "7", DisplayName: "Student" },
    SubmissionDate: "2026-11-01T10:00:00.000Z",
    Comment: null,
    Files: files,
  });
  const entity = (subs: unknown[]) => ({ Entity: { EntityId: 7, EntityType: "User" }, Status: 1, Feedback: null, Submissions: subs });

  it("finds a file one level down and uses the inner submission id in the URL", async () => {
    const { call, rawRequested } = setup({ submissions: [entity([inner(777, [file(61716234, "report.pdf")])])] });
    const result = await call({ courseId: COURSE, folderId: 1619079, fileId: 61716234, downloadPath: targetDir });
    expect(result.isError).toBeUndefined();
    expect(parse(result).originalFilename).toBe("report.pdf");
    expect(rawRequested[0]).toContain("/dropbox/folders/1619079/submissions/777/files/61716234");
    expect(rawRequested[0]).not.toContain("/download");
  });

  it("finds a file in the second of two nested submissions", async () => {
    const { call, rawRequested } = setup({
      submissions: [entity([inner(700, [file(11, "draft.pdf")]), inner(701, [file(22, "final.pdf")])])],
    });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 22, downloadPath: targetDir });
    expect(parse(result).originalFilename).toBe("final.pdf");
    expect(rawRequested[0]).toContain("/submissions/701/files/22");
    expect(rawRequested[0]).not.toContain("/download");
  });

  it("says there are no files, not an empty list, when nested submissions carry none", async () => {
    const { call } = setup({ submissions: [entity([inner(700, [])])] });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 22, downloadPath: targetDir });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("no files");
    expect(textOf(result)).not.toContain("Available files:");
  });

  it("reads an entity with no submissions as no submissions", async () => {
    const { call } = setup({ submissions: [entity([])] });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 22, downloadPath: targetDir });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("No submissions found");
  });

  it("still reads the flat shape", async () => {
    const { call, rawRequested } = setup({ submissions: [inner(900, [file(22, "final.pdf")])] });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 22, downloadPath: targetDir });
    expect(parse(result).originalFilename).toBe("final.pdf");
    expect(rawRequested[0]).toContain("/submissions/900/files/22");
    expect(rawRequested[0]).not.toContain("/download");
  });

  it("reads a { Objects } wrapper too", async () => {
    const { call } = setup({ submissions: { Objects: [entity([inner(900, [file(22, "final.pdf")])])] } });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 22, downloadPath: targetDir });
    expect(parse(result).originalFilename).toBe("final.pdf");
  });
});

describe("download_file: announcement attachments", () => {
  const newsItem = (attachments: unknown[]) => ({ Id: 55, Title: "Field notes", Attachments: attachments });
  const file = (fileId: number, fileName: string, size = 1024) => ({
    FileId: fileId,
    FileName: fileName,
    Size: size,
  });

  it("saves the attachment under the download directory from the news attachment endpoint", async () => {
    const { call, rawRequested } = setup({
      newsItem: newsItem([file(77, "prompts.pdf")]),
      disposition: 'attachment; filename="prompts.pdf"',
    });

    const payload = parse(
      await call({ courseId: COURSE, newsId: 55, fileId: 77, downloadPath: targetDir })
    );

    expect(payload.filePath).toBe(path.join(targetDir, "prompts.pdf"));
    expect(rawRequested).toEqual(["/d2l/api/le/1.0/101/news/55/attachments/77"]);
  });

  it("does not write above the download directory for a traversing Content-Disposition", async () => {
    const { call } = setup({
      newsItem: newsItem([file(77, "prompts.pdf")]),
      disposition: 'attachment; filename="../../pwned.pdf"',
    });

    await call({ courseId: COURSE, newsId: 55, fileId: 77, downloadPath: targetDir });

    const written = await walk(root);
    expect(written.filter((f) => !f.startsWith("a/b/"))).toEqual([]);
  });

  it("refuses an attachment whose listed size is over the limit without downloading it", async () => {
    const { call, rawRequested } = setup({
      newsItem: newsItem([file(77, "huge.pdf", 3 * 1024 * 1024 * 1024)]),
    });

    const result = await call({ courseId: COURSE, newsId: 55, fileId: 77, downloadPath: targetDir });

    expect(textOf(result)).toContain("File too large");
    expect(rawRequested).toEqual([]);
  });

  it("refuses a download whose Content-Length is over the limit", async () => {
    const { call } = setup({
      newsItem: newsItem([file(77, "prompts.pdf")]),
      contentLength: 3 * 1024 * 1024 * 1024,
    });

    const result = await call({ courseId: COURSE, newsId: 55, fileId: 77, downloadPath: targetDir });

    expect(textOf(result)).toContain("File too large");
    expect(await walk(root)).toEqual([]);
  });

  it("names the announcement's files when the fileId is not one of them", async () => {
    const { call } = setup({
      newsItem: newsItem([file(77, "prompts.pdf"), file(78, "rubric.docx")]),
    });

    const result = await call({ courseId: COURSE, newsId: 55, fileId: 99, downloadPath: targetDir });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(
      "File ID 99 not found on this announcement. Available files: prompts.pdf (ID: 77), rubric.docx (ID: 78)"
    );
  });

  it("asks for fileId when newsId is given alone", async () => {
    const { call } = setup({ newsItem: newsItem([file(77, "prompts.pdf")]) });

    const result = await call({ courseId: COURSE, newsId: 55, downloadPath: targetDir });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("newsId and fileId");
  });
});

/**
 * #150: disk mode refused a 150 MB lecture deck because every download was
 * buffered in memory under a 50 MB cap. Disk downloads now stream to the
 * file; only inline mode, which really does hold the bytes, keeps 50 MB.
 */
describe("download_file: files over 50 MB", () => {
  it("saves a content file larger than 50 MB to disk at its full size", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="Lecture 12.pdf"',
      contentLength: 60 * 1024 * 1024,
      body: largePdfStream(60),
    });

    const payload = parse(await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir }));

    expect((await fs.stat(path.join(targetDir, "Lecture 12.pdf"))).size).toBe(60 * 1024 * 1024);
    expect(payload).toMatchObject({ success: true, fileSize: 60 * 1024 * 1024, mimeType: "application/pdf" });
  });

  it("downloads a submission file whose listed size is over 50 MB", async () => {
    const { call } = setup({
      submissions: [{ Id: 900, Files: [{ FileId: 22, FileName: "recording.pdf", Size: 150 * 1024 * 1024 }] }],
    });

    const result = await call({ courseId: COURSE, folderId: 5, fileId: 22, downloadPath: targetDir });

    expect(parse(result).filePath).toBe(path.join(targetDir, "recording.pdf"));
  });

  it("leaves no partial file behind when the type check refuses a streamed download", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="setup.pdf"',
      body: Buffer.concat([Buffer.from("MZ"), Buffer.alloc(4096, 0xff)]),
    });

    await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir });

    expect(await walk(root)).toEqual([]);
  });

  it("still refuses a file over 50 MB inline, pointing at downloadPath", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="Lecture 12.pdf"',
      contentLength: 150 * 1024 * 1024,
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("downloadPath");
  });

  it.each([
    ["no Content-Length", undefined],
    ["Content-Length: 1", 1],
  ])("stops reading an inline body past 50 MB with %s", async (_label, contentLength) => {
    const { stream, state } = oversizeBody();
    const { call } = setup({
      disposition: 'attachment; filename="Lecture 12.pdf"',
      contentLength,
      body: stream,
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("File too large");
    expect(textOf(result)).toContain("downloadPath");
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThanOrEqual(CHUNKS_AT_CAP + 2);
    expect(state.pulled).toBeLessThan(state.totalChunks);
  });
});

/**
 * Inline mode: Claude Desktop's MCP server runs on the host filesystem, but
 * its own analysis/sandbox tools run elsewhere and cannot see a file the
 * server writes to disk. Omitting downloadPath routes the file through the
 * tool response itself instead.
 */
describe("download_file: inline mode (downloadPath omitted)", () => {
  it("includes a mode: \"disk\" field alongside the existing disk-mode response shape", async () => {
    const { call } = setup({ disposition: 'attachment; filename="Lecture 7.pdf"' });

    const payload = parse(
      await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir })
    );

    // Everything the pre-existing contract promised is still there...
    expect(payload.success).toBe(true);
    expect(payload.filePath).toBe(path.join(targetDir, "Lecture 7.pdf"));
    expect(payload.originalFilename).toBe("Lecture 7.pdf");
    expect(payload.mimeType).toBe("application/pdf");
    // ...plus the new, additive field.
    expect(payload.mode).toBe("disk");
  });

  it("returns extracted text for a PDF when downloadPath is omitted", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="Lecture 7.pdf"',
      body: minimalPdf("Homework 3 is due Friday"),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBeUndefined();
    expect(result.content.every((c: any) => c.type === "text")).toBe(true);
    const metadata = parse(result);
    expect(metadata.mode).toBe("inline");
    expect(metadata.mimeType).toBe("application/pdf");
    expect(metadata.representation).toBe("extracted_text");
    expect(textOf(result)).toContain("Homework 3 is due Friday");
  });

  it("returns an ImageContent block for an image when downloadPath is omitted", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="diagram.jpg"',
      body: jpegBuffer(),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBeUndefined();
    const metadata = parse(result);
    expect(metadata.mode).toBe("inline");
    expect(metadata.representation).toBe("image");
    const imageBlock = result.content.find((c: any) => c.type === "image");
    expect(imageBlock).toBeDefined();
    expect(imageBlock.mimeType).toBe("image/jpeg");
    expect(imageBlock.data).toBe(jpegBuffer().toString("base64"));
    // Never an EmbeddedResource — Claude Desktop routes those into a document
    // pipeline that rejects some real-world PDFs and would break the response.
    expect(result.content.every((c: any) => c.type === "text" || c.type === "image")).toBe(true);
  });

  it("refuses a file over the inline size cap with a clear error, suggesting disk mode", async () => {
    const oversize = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(11 * 1024 * 1024)]);
    const { call } = setup({
      disposition: 'attachment; filename="huge.pdf"',
      body: oversize,
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("too large for inline delivery");
    expect(textOf(result)).toContain("downloadPath");
  });

  it.each(["tool.exe", "lab.ipynb"])("still enforces the allowlist inline for %s", async (name) => {
    // An executable's magic bytes (MZ header) — not on ALLOWED_MIME_TYPES.
    const exe = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(256)]);
    const { call } = setup({
      disposition: `attachment; filename="${name}"`,
      body: exe,
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("not on the allowed download list");
  });

  it("works for submission files too, not just content topics", async () => {
    const { call } = setup({
      submissions: [{ Id: 900, Files: [{ FileId: 22, FileName: "final.pdf", Size: 1024 }] }],
      body: minimalPdf("Final answer: 42"),
    });

    const result = await call({ courseId: COURSE, folderId: 5, fileId: 22 });

    expect(result.isError).toBeUndefined();
    expect(parse(result).mode).toBe("inline");
    expect(textOf(result)).toContain("Final answer: 42");
  });

  it("serializes the inline metadata block as compact JSON, not pretty-printed", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="Lecture 7.pdf"',
      body: minimalPdf("Office hours are Tuesdays"),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    const metadataText = result.content[0].text;
    expect(metadataText).not.toContain("\n");
    expect(metadataText).not.toContain("  ");
    expect(JSON.parse(metadataText).mode).toBe("inline");
  });

  it("appends the update notice in inline mode just like disk mode", async () => {
    vi.mocked(getUpdateNotice).mockReturnValueOnce("Update available: v2.0.0 to v2.1.0.");

    const { call } = setup({
      disposition: 'attachment; filename="Lecture 7.pdf"',
      body: minimalPdf("Office hours are Tuesdays"),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(textOf(result)).toContain("Update available: v2.0.0 to v2.1.0.");
  });

  it("falls back to binary_description_only for an image over the inline image cap, even though it fits the overall inline cap", async () => {
    // 4 MB clears INLINE_MAX_SIZE's 10 MB ceiling but should trip the
    // tighter image-only cap: base64 would otherwise push a 6-10 MB image
    // past the model API's ~5 MB image limit and fail the whole response.
    const { call } = setup({
      disposition: 'attachment; filename="diagram.png"',
      body: pngBuffer(4 * 1024 * 1024),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBeUndefined();
    const metadata = parse(result);
    expect(metadata.representation).toBe("binary_description_only");
    expect(metadata.note).toContain("downloadPath");
    expect(result.content.some((c: any) => c.type === "image")).toBe(false);
  });

  it("still inlines a PNG under the image cap as an ImageContent block", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="small.png"',
      body: pngBuffer(1024),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(parse(result).representation).toBe("image");
    const imageBlock = result.content.find((c: any) => c.type === "image");
    expect(imageBlock?.mimeType).toBe("image/png");
  });

  it("extracts text from a DOCX when downloadPath is omitted", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="syllabus.docx"',
      body: fakeDocxBuffer("Office hours are Tuesdays at 2pm"),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBeUndefined();
    const metadata = parse(result);
    expect(metadata.mode).toBe("inline");
    expect(metadata.mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    expect(metadata.representation).toBe("extracted_text");
    expect(textOf(result)).toContain("Office hours are Tuesdays at 2pm");
  });

  it("reads notebook source in order even when renamed, and saves the complete original on disk", async () => {
    const body = Buffer.from(JSON.stringify({
      cells: [
        { cell_type: "markdown", source: ["# Lab\n", "Find the mean."] },
        {
          cell_type: "code",
          source: ["if data:\n", "    print(mean(data))"],
          outputs: [
            { output_type: "display_data", data: { "image/png": "PLOT", "text/html": "HTML" } },
            { output_type: "stream", text: "OLD_RESULT" },
          ],
        },
        { cell_type: "raw", source: "Explain your answer." },
      ],
      metadata: { internal: "PRIVATE_METADATA" },
      nbformat: 4,
    }));
    const { call } = setup({ disposition: 'attachment; filename="Lab.IPYNB"', body });
    const result = await call({ courseId: COURSE, topicId: 7, customFilename: "Lab.txt" });

    expect(parse(result)).toMatchObject({ representation: "extracted_text", truncated: false, size: body.length });
    expect(result.content[1].text).toContain([
      "[Cell 1 (markdown)]\n# Lab\nFind the mean.",
      "[Cell 2 (code)]\nif data:\n    print(mean(data))",
      "[Cell 3 (raw)]\nExplain your answer.",
    ].join("\n\n"));
    expect(textOf(result)).not.toMatch(/PLOT|HTML|OLD_RESULT|PRIVATE_METADATA|cell_type/);
    expect(await walk(root)).toEqual([]);

    const saved = parse(await call({ courseId: COURSE, topicId: 7, downloadPath: targetDir }));
    expect(await fs.readFile(saved.filePath)).toEqual(body);
  });

  it("reports unreadable notebooks without returning raw JSON", async () => {
    const { call } = setup({ disposition: 'attachment; filename="Lab.ipynb"', body: Buffer.from('{"cells": [') });
    const result = await call({ courseId: COURSE, topicId: 7 });
    expect(parse(result)).toMatchObject({
      representation: "notebook_text_extraction_failed",
      note: expect.stringContaining("downloadPath"),
    });
    expect(result.content).toHaveLength(1);
  });

  it("caps notebook text after extraction", async () => {
    const body = Buffer.from(JSON.stringify({ cells: [{ cell_type: "code", source: "x".repeat(400_001) + "END" }] }));
    const { call } = setup({ disposition: 'attachment; filename="Lab.ipynb"', body });
    const result = await call({ courseId: COURSE, topicId: 7 });
    expect(parse(result)).toMatchObject({ representation: "extracted_text", truncated: true });
    expect(result.content[1].text).toContain("truncated at 400000 characters");
    expect(result.content[1].text).not.toContain("END");
  });

  it("leaves ordinary JSON with a cells array verbatim", async () => {
    const json = '{"cells":[{"cell_type":"code","source":"example"}]}';
    const { call } = setup({ disposition: 'attachment; filename="data.json"', body: Buffer.from(json) });
    const result = await call({ courseId: COURSE, topicId: 7 });
    expect(parse(result).representation).toBe("text");
    expect(result.content[1].text).toContain(json);
  });

  it("returns plain text verbatim for a text/plain file", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="notes.txt"',
      body: Buffer.from("Office hours moved to Friday this week.", "utf-8"),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBeUndefined();
    const metadata = parse(result);
    expect(metadata.mode).toBe("inline");
    expect(metadata.mimeType).toBe("text/plain");
    expect(metadata.representation).toBe("text");
    expect(metadata.truncated).toBe(false);
    expect(textOf(result)).toContain("Office hours moved to Friday this week.");
  });

  it("truncates extracted text at 400,000 characters and says so", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="notes.txt"',
      body: Buffer.from("a".repeat(400_050), "utf-8"),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    const metadata = parse(result);
    expect(metadata.truncated).toBe(true);
    expect(textOf(result)).toContain("[...truncated at 400000 characters");
    expect(textOf(result)).toContain("downloadPath");
  });

  it("reports binary_description_only and points to downloadPath for a type with no inline representation", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="archive.zip"',
      body: plainZipBuffer(),
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBeUndefined();
    const metadata = parse(result);
    expect(metadata.mode).toBe("inline");
    expect(metadata.mimeType).toBe("application/zip");
    expect(metadata.representation).toBe("binary_description_only");
    expect(metadata.note).toContain("downloadPath");
    // Only the one metadata block — no attempt to inline the raw bytes.
    expect(result.content).toHaveLength(1);
  });

  it("reports pdf_text_extraction_failed for a PDF with no readable text layer", async () => {
    const { call } = setup({
      disposition: 'attachment; filename="scan.pdf"',
      body: pdfBuffer(), // a bare %PDF-1.4 header with no real page content
    });

    const result = await call({ courseId: COURSE, topicId: 7 });

    expect(result.isError).toBeUndefined();
    const metadata = parse(result);
    expect(metadata.mode).toBe("inline");
    expect(metadata.representation).toBe("pdf_text_extraction_failed");
    expect(metadata.note).toContain("downloadPath");
  });
});

describe("download_file: instructor assignment attachments", () => {
  const folders = (name = "instructions.pdf") => [{ Id: 5, IsHidden: false, Attachments: [{ FileId: 11, FileName: name, Size: 1024 }] }];
  it.each(["instructions.pdf", "instructions.docx"])("saves %s without a student submission", async (name) => {
    const body = name.endsWith("docx") ? fakeDocxBuffer("Handout") : minimalPdf("Handout");
    const { call, rawRequested } = setup({ submissions: folders(name), body });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 11, source: "assignmentAttachment", downloadPath: targetDir });
    expect(parse(result).mode).toBe("disk");
    expect(await fs.readFile(parse(result).filePath)).toEqual(body);
    expect(rawRequested).toEqual([`/d2l/api/le/1.0/${COURSE}/dropbox/folders/5/attachments/11`]);
  });
  it("streams a large instructor handout using the upstream disk limit", async () => {
    const listed = folders();
    listed[0].Attachments[0].Size = 151 * 1024 * 1024;
    const { call } = setup({ submissions: listed, body: largePdfStream(151) });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 11, source: "assignmentAttachment", downloadPath: targetDir });
    expect(parse(result).fileSize).toBe(151 * 1024 * 1024);
    expect((await fs.stat(parse(result).filePath)).size).toBe(151 * 1024 * 1024);
  });
  it("keeps the upstream inline cap for instructor handouts", async () => {
    const listed = folders();
    listed[0].Attachments[0].Size = 151 * 1024 * 1024;
    const { call, rawRequested } = setup({ submissions: listed });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 11, source: "assignmentAttachment" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("downloadPath");
    expect(rawRequested).toEqual([]);
  });
  it("returns instructor DOCX text inline", async () => {
    const { call } = setup({ submissions: { Objects: folders("instructions.docx") }, body: fakeDocxBuffer("Assignment instructions") });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 11, source: "assignmentAttachment" });
    expect(parse(result).mode).toBe("inline");
    expect(textOf(result)).toContain("Assignment instructions");
  });
  it.each([99, 11])("refuses unknown or hidden attachment %s without fetching bytes", async (fileId) => {
    const listed = folders();
    if (fileId === 11) listed[0].IsHidden = true;
    const { call, rawRequested } = setup({ submissions: listed });
    const result = await call({ courseId: COURSE, folderId: 5, fileId, source: "assignmentAttachment" });
    expect(result.isError).toBe(true);
    expect(rawRequested).toEqual([]);
  });
  it("rejects conflicting source identifiers", async () => {
    const { call, rawRequested } = setup({ submissions: folders() });
    const result = await call({ courseId: COURSE, folderId: 5, fileId: 11, topicId: 7, source: "assignmentAttachment" });
    expect(result.isError).toBe(true);
    expect(rawRequested).toEqual([]);
  });
});

describe("download_file: course file links (coursePath)", () => {
  const QUICKLINK = (id: number, file: string) =>
    `/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${id}&type=coursefile&fileId=${encodeURIComponent(file)}`;

  it("fetches a course file by its path through the cookie-authenticated quickLink and saves it", async () => {
    const { call, pageRequested, rawRequested } = setup({});

    const result = await call({ courseId: COURSE, coursePath: "Notes/Lecture01.pdf", downloadPath: targetDir });

    expect(pageRequested).toEqual([QUICKLINK(COURSE, "Notes/Lecture01.pdf")]);
    expect(rawRequested).toEqual([]);
    expect(await walk(root)).toEqual(["a/b/Lecture01.pdf"]);
    expect(parse(result).mode).toBe("disk");
  });

  it("accepts the quickLink URL a module description carries and resolves the same file", async () => {
    const { call, pageRequested } = setup({});
    const link = `/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${COURSE}&type=coursefile&fileId=Notes%2fLecture01.pdf`;

    await call({ courseId: COURSE, coursePath: link, downloadPath: targetDir });

    expect(pageRequested).toEqual([QUICKLINK(COURSE, "Notes/Lecture01.pdf")]);
  });

  it("honours customFilename", async () => {
    const { call } = setup({});

    await call({ courseId: COURSE, coursePath: "Notes/x.pdf", downloadPath: targetDir, customFilename: "Lecture 1 - Intro.pdf" });

    expect(await walk(root)).toEqual(["a/b/Lecture 1 - Intro.pdf"]);
  });

  it("returns the file inline when downloadPath is omitted", async () => {
    const { call } = setup({ body: minimalPdf("Hello logic") });

    const result = await call({ courseId: COURSE, coursePath: "Notes/x.pdf" });

    expect(textOf(result)).toContain("Hello logic");
  });

  it.each(["../secret.pdf", "Notes/../../secret.pdf", "/etc/passwd", "https://evil.example/a.pdf", "Notes\\..\\a.pdf"])(
    "refuses the path %s without sending a request",
    async coursePath => {
      const { call, pageRequested } = setup({});

      const result = await call({ courseId: COURSE, coursePath, downloadPath: targetDir });

      expect(result.isError).toBe(true);
      expect(pageRequested).toEqual([]);
    },
  );

  it("explains that the session cookie is missing instead of reporting a bare failure", async () => {
    const { call } = setup({ pageResponse: null });

    const result = await call({ courseId: COURSE, coursePath: "Notes/x.pdf", downloadPath: targetDir });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/sign in|re-authenticate/i);
  });

  it("tells a bearer-token-only user how to supply a session cookie", async () => {
    const { call } = setup({ pageResponse: null });

    const result = await call({ courseId: COURSE, coursePath: "Notes/x.pdf", downloadPath: targetDir });

    expect(textOf(result)).toContain("D2L_SESSION_COOKIE");
  });

  it("treats a plain path whose file name mentions quickLink.d2l as a path, not a URL", async () => {
    const { call, pageRequested } = setup({});

    await call({ courseId: COURSE, coursePath: "Notes/quickLink.d2l-guide.pdf", downloadPath: targetDir });

    expect(pageRequested).toEqual([QUICKLINK(COURSE, "Notes/quickLink.d2l-guide.pdf")]);
  });

  it("accepts an absolute quickLink URL on this Brightspace", async () => {
    const { call, pageRequested } = setup({});
    const link = `https://purdue.brightspace.com/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${COURSE}&type=coursefile&fileId=Notes%2fa.pdf`;

    await call({ courseId: COURSE, coursePath: link, downloadPath: targetDir });

    expect(pageRequested).toEqual([QUICKLINK(COURSE, "Notes/a.pdf")]);
  });

  it("refuses an absolute quickLink URL on another Brightspace", async () => {
    const { call, pageRequested } = setup({});
    const link = "https://other.brightspace.com/d2l/common/dialogs/quickLink/quickLink.d2l?type=coursefile&fileId=Notes%2fa.pdf";

    const result = await call({ courseId: COURSE, coursePath: link, downloadPath: targetDir });

    expect(result.isError).toBe(true);
    expect(pageRequested).toEqual([]);
  });

  it.each([
    ["disk", {}],
    ["inline", { downloadPath: undefined as string | undefined }],
  ])("refuses to hand back a Brightspace web page as the file (%s)", async (_mode, extra) => {
    const { call } = setup({
      body: Buffer.from("<!DOCTYPE html><html><body>File not found</body></html>"),
      pageContentType: "text/html; charset=utf-8",
    });

    const result = await call({ courseId: COURSE, coursePath: "Notes/Lecture01.pdf", downloadPath: targetDir, ...extra });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/web page instead of the course file/);
    expect(await walk(root)).toEqual([]);
  });

  it("still downloads a course file that really is HTML", async () => {
    const { call } = setup({
      body: Buffer.from("<!DOCTYPE html><html><body>Lab handout</body></html>"),
      pageContentType: "text/html",
    });

    const result = await call({ courseId: COURSE, coursePath: "Labs/handout.html", downloadPath: targetDir });

    expect(parse(result).mode).toBe("disk");
  });

  it.each([
    ["/content/enforced/101-CS25000-FA26/Question-HW5-Fall26.docx", "Question-HW5-Fall26.docx"],
    ["/content/enforced/101-CS25000-FA26/Homework/HW%205%20(final).docx?d2lSessionVal=abc&ou=101", "Homework/HW 5 (final).docx"],
    ["https://purdue.brightspace.com/content/enforced/101-CS25000-FA26/Notes/a.pdf", "Notes/a.pdf"],
    // An old imported course links files with backslashes; Brightspace serves them as folders.
    ["/content/enforced/101-T2M/csfiles\\home_dir\\externalFiles\\CoE logo(1).jpg", "csfiles/home_dir/externalFiles/CoE logo(1).jpg"],
  ])("accepts the /content/enforced href get_assignments returns (%s)", async (href, filePath) => {
    const { call, pageRequested } = setup({});

    const result = await call({ courseId: COURSE, coursePath: href, downloadPath: targetDir });

    expect(result.isError).toBeFalsy();
    expect(pageRequested).toEqual([QUICKLINK(COURSE, filePath)]);
  });

  it.each([
    ["another course's folder", "/content/enforced/202-OTHER/a.pdf"],
    ["another Brightspace", "https://other.brightspace.com/content/enforced/101-X/a.pdf"],
    ["the course folder alone", "/content/enforced/101-X/"],
    ["a '..' escape", "/content/enforced/101-X/../202-Y/a.pdf"],
    ["an encoded '..' escape", "/content/enforced/101-X/%2e%2e/202-Y/a.pdf"],
    ["an encoded slash", "/content/enforced/101-X/a%2f..%2f..%2fb.pdf"],
    ["malformed encoding", "/content/enforced/101-X/a%zz.pdf"],
    ["a backslash '..' escape", "/content/enforced/101-X/..\\202-Y\\a.pdf"],
  ])("refuses a /content/enforced href naming %s without sending a request", async (_why, href) => {
    const { call, pageRequested } = setup({});

    const result = await call({ courseId: COURSE, coursePath: href, downloadPath: targetDir });

    expect(result.isError).toBe(true);
    expect(pageRequested).toEqual([]);
  });

  it("cannot be combined with topicId", async () => {
    const { call, pageRequested } = setup({});

    const result = await call({ courseId: COURSE, coursePath: "Notes/x.pdf", topicId: 5, downloadPath: targetDir });

    expect(result.isError).toBe(true);
    expect(pageRequested).toEqual([]);
  });
});

describe("download_file: disk destinations must already exist (#333)", () => {
  function registration() {
    let meta: any;
    const server = {
      registerTool: (_n: string, m: unknown) => {
        meta = m;
      },
    };
    registerDownloadFile(server as any, {} as any);
    return meta;
  }

  it("says in the downloadPath description that the directory must already exist", () => {
    const description = registration().inputSchema.shape.downloadPath.description as string;
    expect(description).toMatch(/existing directory/i);
    expect(description).toMatch(/not created/i);
  });

  it("says in the tool description that disk mode needs an existing directory", () => {
    expect(registration().description).toMatch(/directory must already exist/i);
  });

  it("tells the caller to create a missing directory and retry, without creating it or fetching", async () => {
    const { call, rawRequested } = setup({ disposition: 'attachment; filename="notes.pdf"' });
    const missing = path.join(targetDir, "missing");

    const result = await call({ courseId: COURSE, topicId: 7, downloadPath: missing });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`Download directory does not exist: ${missing}`);
    expect(textOf(result)).toMatch(/create (it|the directory).*retry/i);
    await expect(fs.stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    expect(rawRequested).toEqual([]);
  });
});
