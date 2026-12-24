import { buildZip, minimalPdf } from "../file-fixtures.js";
import { cfbBuffer, fileResponse, largePdfStream, pdfBuffer } from "../download-fixtures.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { toolHandler, le, parse, textOf } from "./tool-fixtures.js";
import { resultErrorKind } from "../../src/utils/error-kind.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { oversizeBody } from "./oversize-body.js";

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
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  const ihdr = Buffer.alloc(8 + 13 + 4); // Header, data, CRC
  ihdr.writeUInt32BE(13);
  ihdr.write("IHDR", 4);
  const idat = Buffer.alloc(8);
  idat.write("IDAT", 4);
  return Buffer.concat([signature, ihdr, idat], Math.max(totalSize, signature.length + ihdr.length + idat.length));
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

function setup({ disposition, submissions, newsItem, contentLength, body = pdfBuffer(), pageResponse, pageContentType }: Setup) {
  const headers: Record<string, string> = disposition ? { "Content-Disposition": disposition } : {};
  const rawRequested: string[] = [];
  const pageRequested: string[] = [];
  const apiClient = {
    origin: "https://purdue.brightspace.com",
    le,
    getPageRaw: vi.fn(async (p: string) => {
      pageRequested.push(p);
      if (pageResponse === null) return null;
      return fileResponse(body, pageContentType ? { ...headers, "Content-Type": pageContentType } : headers);
    }),
    get: vi.fn(async (p: string) => (p.includes("/news/") ? newsItem : submissions)),
    getRaw: vi.fn(async (p: string) => {
      rawRequested.push(p);
      return fileResponse(body, contentLength === undefined ? headers : { ...headers, "Content-Length": String(contentLength) });
    }),
  };

  return { call: toolHandler(registerDownloadFile, apiClient), rawRequested, pageRequested };
}

const lecture = 'attachment; filename="Lecture 7.pdf"';
const topic = { courseId: COURSE, topicId: 7 };
const file = (FileId: number, FileName: string, Size = 1024) => ({ FileId, FileName, Size });

function inline(name: string, body: Buffer, overrides: object = {}) {
  const disposition = `attachment; filename="${name}"`;
  return setup({ disposition, body }).call({ ...topic, ...overrides });
}

function saveTopic(options: Setup, overrides: object = {}) {
  return setup(options).call({ ...topic, downloadPath: targetDir, ...overrides });
}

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
    for (const [header, expected] of [
      ['attachment; filename="report.pdf"', "report.pdf"],
      ["attachment; filename=Lecture 7.pdf", "Lecture 7.pdf"],
      ["attachment; filename*=UTF-8''Lecture%207.pdf", "Lecture 7.pdf"],
      [`attachment; filename="a.pdf"; filename*=UTF-8''b.pdf`, "b.pdf"],
    ]) {
      expect(parseContentDispositionFilename(header)).toBe(expected);
    }
    expect(parseContentDispositionFilename("inline")).toBeNull();
  });

  // Not a bug in the parser — the point is that it faithfully hands the
  // separators on, so whatever writes the file is the thing that has to be safe.
  it("passes a traversal-shaped name through verbatim", () => {
    expect(parseContentDispositionFilename('attachment; filename="../../pwned.pdf"')).toBe("../../pwned.pdf");
  });
});

describe("download_file: filenames from Brightspace stay inside the download directory", () => {
  it("does not write above the download directory for a traversing Content-Disposition", async () => {
    const result = await saveTopic({ disposition: 'attachment; filename="../../pwned.pdf"' });

    // Nothing may exist outside a/b, whether the download succeeded under a
    // sanitized name or was refused outright.
    const written = await walk(root);
    expect(written).not.toContain("pwned.pdf");
    expect(written).not.toContain("a/pwned.pdf");

    if (!result.isError) {
      const reported = parse(result).filePath as string;
      expect(path.resolve(reported).startsWith(path.resolve(targetDir) + path.sep)).toBe(true);
    }
  });

  it("does not write above the download directory for a traversing customFilename", async () => {
    await saveTopic({ disposition: 'attachment; filename="notes.pdf"' }, { customFilename: "../../custom.pdf" });

    const written = await walk(root);
    expect(written).not.toContain("custom.pdf");
    expect(written).not.toContain("a/custom.pdf");
  });

  it("does not write into a subdirectory named by the remote filename", async () => {
    // path.join would happily aim at a/b/sub/nested.pdf, which does not exist,
    // and the raw ENOENT surfaced as "An unexpected error occurred".
    const result = await saveTopic({ disposition: 'attachment; filename="sub/nested.pdf"' });

    expect(textOf(result)).not.toContain("An unexpected error occurred");
    if (!result.isError) {
      expect(path.dirname(parse(result).filePath)).toBe(targetDir);
    }
  });

  it("still saves an ordinary file under its own name and reports it", async () => {
    const payload = parse(await saveTopic({ disposition: lecture }));

    expect(payload.success).toBe(true);
    expect(payload.filePath).toBe(path.join(targetDir, "Lecture 7.pdf"));
    expect(payload.originalFilename).toBe("Lecture 7.pdf");
    expect(payload.mimeType).toBe("application/pdf");
    expect(await fs.readFile(payload.filePath)).toHaveLength(521);
  });

  it("decodes a filename* name once, so a real %25 in the name survives (#436)", async () => {
    const payload = parse(await saveTopic({ disposition: "attachment; filename*=UTF-8''a%2525b.pdf" }));

    expect(payload.filePath).toBe(path.join(targetDir, "a%25b.pdf"));
  });

  it("still keeps a decoded filename* name inside the download directory", async () => {
    const result = await saveTopic({ disposition: "attachment; filename*=UTF-8''..%2F..%2Fpwned.pdf" });

    const written = await walk(root);
    expect(written).not.toContain("pwned.pdf");
    expect(written).not.toContain("a/pwned.pdf");
    if (!result.isError) expect(path.dirname(parse(result).filePath)).toBe(targetDir);
  });

  it("appends a counter rather than overwriting an existing file", async () => {
    await fs.writeFile(path.join(targetDir, "Lecture 7.pdf"), "already here");
    const payload = parse(await saveTopic({ disposition: lecture }));

    expect(path.basename(payload.filePath)).toBe("Lecture 7(1).pdf");
    expect(await fs.readFile(path.join(targetDir, "Lecture 7.pdf"), "utf-8")).toBe("already here");
  });
});

/**
 * Issue #280: a released legacy Excel original was refused as
 * application/x-cfb because the type check only looked at customFilename.
 */
describe("download_file: legacy Office originals under a modern customFilename", () => {
  const saveLegacy = (name: string, customFilename: string) =>
    saveTopic({ disposition: `attachment; filename="${name}"`, body: cfbBuffer() }, { customFilename });

  it("saves a legacy .xls under its true extension and says a compatible reader is needed", async () => {
    const result = await saveLegacy("grades_2009.xls", "Grades.xlsx");

    expect(result.isError).toBeFalsy();
    const payload = parse(result);
    expect(payload.filePath).toBe(path.join(targetDir, "Grades.xls"));
    expect(payload.mimeType).toBe("application/vnd.ms-excel");
    expect(payload.originalFilename).toBe("grades_2009.xls");
    expect(payload.note).toContain(".xls");
    expect(await walk(root)).toEqual(["a/b/Grades.xls"]);
  });

  it("keeps the caller's name when it already matches the legacy type", async () => {
    const payload = parse(await saveLegacy("grades_2009.xls", "Grades.xls"));

    expect(payload.filePath).toBe(path.join(targetDir, "Grades.xls"));
    expect(payload.note).toBeUndefined();
  });

  it("still refuses a CFB installer however the caller names it", async () => {
    const result = await saveLegacy("setup.msi", "Grades.xlsx");

    expect(result.isError).toBe(true);
    expect(await walk(root)).toEqual([]);
  });

  it("identifies the legacy type inline too", async () => {
    const { call } = setup({ disposition: 'attachment; filename="grades_2009.xls"', body: cfbBuffer() });

    const result = await call({ ...topic, customFilename: "Grades.xlsx" });

    expect(result.isError).toBeFalsy();
    expect(parse(result).mimeType).toBe("application/vnd.ms-excel");
  });
});

async function saveSubmission(submissions: unknown, fileId = 22, folderId = 5) {
  const { call, rawRequested } = setup({ submissions });
  const result = await call({ courseId: COURSE, folderId, fileId, downloadPath: targetDir });
  return { result, rawRequested };
}

describe("download_file: dropbox submissions", () => {
  const submission = (Id: number, Files?: unknown[]) => ({ Id, Files });
  const attempts = () => [submission(900, [file(11, "draft.pdf")]), submission(901, [file(22, "final.pdf")])];

  it("finds a file in a later submission, not just the first", async () => {
    // A resubmitted assignment answers with one entry per submission. Reading
    // only submissions[0] reported "not found" for a file the API had just
    // returned, and would have downloaded it under the wrong submission id.
    const { result, rawRequested } = await saveSubmission(attempts());

    expect(result.isError).toBeUndefined();
    expect(parse(result).originalFilename).toBe("final.pdf");
    expect(rawRequested[0]).toContain("/submissions/901/files/22");
    expect(rawRequested[0]).not.toContain("/download");
  });

  it("lists every submission's files when the id really is absent", async () => {
    const { result } = await saveSubmission(attempts(), 99);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("draft.pdf");
    expect(textOf(result)).toContain("final.pdf");
  });

  it("does not crash on a submission that carries no Files array", async () => {
    const { result } = await saveSubmission([submission(900), submission(901, [file(22, "final.pdf")])]);

    expect(textOf(result)).not.toContain("An unexpected error occurred");
    expect(parse(result).originalFilename).toBe("final.pdf");
  });
});

describe("download_file: own submission in the EntityDropbox shape", () => {
  const inner = (Id: number, Files: unknown[]) => ({
    Id, Files, SubmittedBy: { Identifier: "7", DisplayName: "Student" },
    SubmissionDate: "2026-11-01T10:00:00.000Z", Comment: null,
  });
  const entity = (subs: unknown[]) => ({ Entity: { EntityId: 7, EntityType: "User" }, Status: 1, Feedback: null, Submissions: subs });

  it("finds a file one level down and uses the inner submission id in the URL", async () => {
    const { result, rawRequested } = await saveSubmission([entity([inner(777, [file(61716234, "report.pdf")])])], 61716234, 1619079);
    expect(result.isError).toBeUndefined();
    expect(parse(result).originalFilename).toBe("report.pdf");
    expect(rawRequested[0]).toContain("/dropbox/folders/1619079/submissions/777/files/61716234");
    expect(rawRequested[0]).not.toContain("/download");
  });

  it("finds a file in the second of two nested submissions", async () => {
    const { result, rawRequested } = await saveSubmission([entity([inner(700, [file(11, "draft.pdf")]), inner(701, [file(22, "final.pdf")])])]);
    expect(parse(result).originalFilename).toBe("final.pdf");
    expect(rawRequested[0]).toContain("/submissions/701/files/22");
    expect(rawRequested[0]).not.toContain("/download");
  });

  it("says there are no files, not an empty list, when nested submissions carry none", async () => {
    const { result } = await saveSubmission([entity([inner(700, [])])]);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("no files");
    expect(textOf(result)).not.toContain("Available files:");
  });

  it("reads an entity with no submissions as no submissions", async () => {
    const { result } = await saveSubmission([entity([])]);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("No submissions found");
  });

  it("still reads the flat shape", async () => {
    const { result, rawRequested } = await saveSubmission([inner(900, [file(22, "final.pdf")])]);
    expect(parse(result).originalFilename).toBe("final.pdf");
    expect(rawRequested[0]).toContain("/submissions/900/files/22");
    expect(rawRequested[0]).not.toContain("/download");
  });

  it("reads a { Objects } wrapper too", async () => {
    const { result } = await saveSubmission({ Objects: [entity([inner(900, [file(22, "final.pdf")])])] });
    expect(parse(result).originalFilename).toBe("final.pdf");
  });
});

describe("download_file: announcement attachments", () => {
  const prompts = () => file(77, "prompts.pdf");
  const overLimit = 3 * 1024 * 1024 * 1024;

  async function saveNews(attachments: unknown[], options: Setup = {}, args: object = { fileId: 77 }) {
    const newsItem = { Id: 55, Title: "Field notes", Attachments: attachments };
    const { call, rawRequested } = setup({ newsItem, ...options });
    const result = await call({ courseId: COURSE, newsId: 55, ...args, downloadPath: targetDir });
    return { result, rawRequested };
  }

  it("saves the attachment under the download directory from the news attachment endpoint", async () => {
    const { result, rawRequested } = await saveNews([prompts()], { disposition: 'attachment; filename="prompts.pdf"' });
    const payload = parse(result);
    expect(payload.filePath).toBe(path.join(targetDir, "prompts.pdf"));
    expect(rawRequested).toEqual(["/d2l/api/le/1.0/101/news/55/attachments/77"]);
  });

  it("does not write above the download directory for a traversing Content-Disposition", async () => {
    await saveNews([prompts()], { disposition: 'attachment; filename="../../pwned.pdf"' });
    const written = await walk(root);
    expect(written.filter((f) => !f.startsWith("a/b/"))).toEqual([]);
  });

  it("refuses an attachment whose listed size is over the limit without downloading it", async () => {
    const { result, rawRequested } = await saveNews([file(77, "huge.pdf", overLimit)]);
    expect(textOf(result)).toContain("File too large");
    expect(textOf(result)).toContain("browser");
    expect(rawRequested).toEqual([]);
  });

  it("refuses a download whose Content-Length is over the limit", async () => {
    const { result } = await saveNews([prompts()], { contentLength: overLimit });
    expect(textOf(result)).toContain("File too large");
    expect(await walk(root)).toEqual([]);
  });

  it("names the announcement's files when the fileId is not one of them", async () => {
    const { result } = await saveNews([prompts(), file(78, "rubric.docx")], {}, { fileId: 99 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(
      "File ID 99 not found on this announcement. Available files: prompts.pdf (ID: 77), rubric.docx (ID: 78)"
    );
  });

  it("asks for fileId when newsId is given alone", async () => {
    const { result } = await saveNews([prompts()], {}, {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("newsId and fileId");
  });
});

/**
 * #150: disk mode refused a 150 MB lecture deck because every download was
 * buffered in memory under a 50 MB cap. Disk downloads now stream to the
 * file without buffering the whole response.
 */
describe("download_file: files over 50 MB", () => {
  it("saves a content file larger than 50 MB to disk at its full size", async () => {
    const payload = parse(await saveTopic({
      disposition: 'attachment; filename="Lecture 12.pdf"', contentLength: 60 * 1024 * 1024, body: largePdfStream(60),
    }));

    expect((await fs.stat(path.join(targetDir, "Lecture 12.pdf"))).size).toBe(60 * 1024 * 1024);
    expect(payload).toMatchObject({ success: true, fileSize: 60 * 1024 * 1024, mimeType: "application/pdf" });
  });

  it("downloads a submission file whose listed size is over 50 MB", async () => {
    const { result } = await saveSubmission([{ Id: 900, Files: [{ FileId: 22, FileName: "recording.pdf", Size: 150 * 1024 * 1024 }] }]);

    expect(parse(result).filePath).toBe(path.join(targetDir, "recording.pdf"));
  });

  it("leaves no partial file behind when the type check refuses a streamed download", async () => {
    const body = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(4096, 0xff)]);
    await saveTopic({ disposition: 'attachment; filename="setup.pdf"', body });

    expect(await walk(root)).toEqual([]);
  });

  it("does not suggest disk for a file too large for both modes", async () => {
    const { call } = setup({ contentLength: 2 ** 31 + 1 });
    const result = await call({ courseId: COURSE, topicId: 7 });
    expect(textOf(result)).toContain("browser");
    expect(textOf(result)).not.toContain("downloadPath");
  });

  it("cancels a known oversized inline response before reading it", async () => {
    const { stream, state } = oversizeBody();
    const { call } = setup({ contentLength: 10 * 1024 * 1024 + 1, body: stream });
    const result = await call({ courseId: COURSE, topicId: 7 });
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThanOrEqual(1);
    expect(textOf(result)).toContain("10 MB");
    expect(textOf(result)).toContain("downloadPath");
  });

  it("still refuses a file over 50 MB inline, pointing at downloadPath", async () => {
    const { call } = setup({ disposition: 'attachment; filename="Lecture 12.pdf"', contentLength: 150 * 1024 * 1024 });

    const result = await call({ ...topic });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("downloadPath");
  });

  it.each([
    ["no Content-Length", undefined],
    ["Content-Length: 1", 1],
  ])("stops reading an inline body past 10 MB with %s", async (_label, contentLength) => {
    const { stream, state } = oversizeBody();
    const { call } = setup({ disposition: 'attachment; filename="Lecture 12.pdf"', contentLength, body: stream });

    const result = await call({ ...topic });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("File too large");
    expect(textOf(result)).toContain("downloadPath");
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThanOrEqual(10 + 2);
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
    const payload = parse(await saveTopic({ disposition: lecture }));

    // Everything the pre-existing contract promised is still there...
    expect(payload.success).toBe(true);
    expect(payload.filePath).toBe(path.join(targetDir, "Lecture 7.pdf"));
    expect(payload.originalFilename).toBe("Lecture 7.pdf");
    expect(payload.mimeType).toBe("application/pdf");
    // ...plus the new, additive field.
    expect(payload.mode).toBe("disk");
  });

  it("returns extracted text for a PDF when downloadPath is omitted", async () => {
    const result = await inline("Lecture 7.pdf", minimalPdf("Homework 3 is due Friday"));

    expect(result.isError).toBeUndefined();
    expect(result.content.every((c: any) => c.type === "text")).toBe(true);
    const metadata = parse(result);
    expect(metadata.mode).toBe("inline");
    expect(metadata.mimeType).toBe("application/pdf");
    expect(metadata.representation).toBe("extracted_text");
    expect(textOf(result)).toContain("Homework 3 is due Friday");
  });

  it("returns an ImageContent block for an image when downloadPath is omitted", async () => {
    const result = await inline("diagram.jpg", jpegBuffer());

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
    const oversize = pdfBuffer(11 * 1024 * 1024);
    const result = await inline("huge.pdf", oversize);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("too large for inline delivery");
    expect(textOf(result)).toContain("downloadPath");
  });

  it.each(["tool.exe", "lab.ipynb"])("still enforces the allowlist inline for %s", async (name) => {
    // An executable's magic bytes (MZ header) — not on ALLOWED_MIME_TYPES.
    const exe = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(256)]);
    const result = await inline(name, exe);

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
    const result = await inline("Lecture 7.pdf", minimalPdf("Office hours are Tuesdays"));

    const metadataText = result.content[0].text;
    expect(metadataText).not.toContain("\n");
    expect(metadataText).not.toContain("  ");
    expect(JSON.parse(metadataText).mode).toBe("inline");
  });

  it("appends the update notice in inline mode just like disk mode", async () => {
    vi.mocked(getUpdateNotice).mockReturnValueOnce("Update available: v2.0.0 to v2.1.0.");

    const result = await inline("Lecture 7.pdf", minimalPdf("Office hours are Tuesdays"));

    expect(textOf(result)).toContain("Update available: v2.0.0 to v2.1.0.");
  });

  it("falls back to binary_description_only for an image over the inline image cap, even though it fits the overall inline cap", async () => {
    // 4 MB clears INLINE_MAX_SIZE's 10 MB ceiling but should trip the
    // tighter image-only cap: base64 would otherwise push a 6-10 MB image
    // past the model API's ~5 MB image limit and fail the whole response.
    const result = await inline("diagram.png", pngBuffer(4 * 1024 * 1024));

    expect(result.isError).toBeUndefined();
    const metadata = parse(result);
    expect(metadata.representation).toBe("binary_description_only");
    expect(metadata.note).toContain("downloadPath");
    expect(result.content.some((c: any) => c.type === "image")).toBe(false);
  });

  it("still inlines a PNG under the image cap as an ImageContent block", async () => {
    const result = await inline("small.png", pngBuffer(1024));

    expect(parse(result).representation).toBe("image");
    const imageBlock = result.content.find((c: any) => c.type === "image");
    expect(imageBlock?.mimeType).toBe("image/png");
  });

  it("extracts text from a DOCX when downloadPath is omitted", async () => {
    const result = await inline("syllabus.docx", fakeDocxBuffer("Office hours are Tuesdays at 2pm"));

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
    const result = await call({ ...topic, customFilename: "Lab.txt" });

    expect(parse(result)).toMatchObject({ representation: "extracted_text", truncated: false, size: body.length });
    expect(result.content[1].text).toContain([
      "[Cell 1 (markdown)]\n# Lab\nFind the mean.",
      "[Cell 2 (code)]\nif data:\n    print(mean(data))",
      "[Cell 3 (raw)]\nExplain your answer.",
    ].join("\n\n"));
    expect(textOf(result)).not.toMatch(/PLOT|HTML|OLD_RESULT|PRIVATE_METADATA|cell_type/);
    expect(await walk(root)).toEqual([]);

    const saved = parse(await call({ ...topic, downloadPath: targetDir }));
    expect(await fs.readFile(saved.filePath)).toEqual(body);
  });

  it("reports unreadable notebooks without returning raw JSON", async () => {
    const result = await inline("Lab.ipynb", Buffer.from('{"cells": ['));
    expect(parse(result)).toMatchObject({
      representation: "notebook_text_extraction_failed",
      note: expect.stringContaining("downloadPath"),
    });
    expect(result.content).toHaveLength(1);
  });

  it("caps notebook text after extraction", async () => {
    const body = Buffer.from(JSON.stringify({ cells: [{ cell_type: "code", source: "x".repeat(400_001) + "END" }] }));
    const result = await inline("Lab.ipynb", body);
    expect(parse(result)).toMatchObject({ representation: "extracted_text", truncated: true });
    expect(result.content[1].text).toContain("truncated at 400000 characters");
    expect(result.content[1].text).not.toContain("END");
  });

  it("leaves ordinary JSON with a cells array verbatim", async () => {
    const json = '{"cells":[{"cell_type":"code","source":"example"}]}';
    const result = await inline("data.json", Buffer.from(json));
    expect(parse(result).representation).toBe("text");
    expect(result.content[1].text).toContain(json);
  });

  it("returns plain text verbatim for a text/plain file", async () => {
    const result = await inline("notes.txt", Buffer.from("Office hours moved to Friday this week."));

    expect(result.isError).toBeUndefined();
    const metadata = parse(result);
    expect(metadata.mode).toBe("inline");
    expect(metadata.mimeType).toBe("text/plain");
    expect(metadata.representation).toBe("text");
    expect(metadata.truncated).toBe(false);
    expect(textOf(result)).toContain("Office hours moved to Friday this week.");
  });

  it("truncates extracted text at 400,000 characters and says so", async () => {
    const result = await inline("notes.txt", Buffer.from("a".repeat(400_050)));

    const metadata = parse(result);
    expect(metadata.truncated).toBe(true);
    expect(textOf(result)).toContain("[...truncated at 400000 characters");
    expect(textOf(result)).toContain("downloadPath");
  });

  it("reports binary_description_only and points to downloadPath for a type with no inline representation", async () => {
    const result = await inline("archive.zip", plainZipBuffer());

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
    const result = await inline("scan.pdf", pdfBuffer()); // a bare %PDF-1.4 header with no real page content

    expect(result.isError).toBeUndefined();
    const metadata = parse(result);
    expect(metadata.mode).toBe("inline");
    expect(metadata.representation).toBe("pdf_text_extraction_failed");
    expect(metadata.note).toContain("downloadPath");
  });
});

describe("download_file: instructor assignment attachments", () => {
  const folders = (name = "instructions.pdf", size = 1024) => [
    { Id: 5, IsHidden: false, Attachments: [file(11, name, size)] },
  ];
  const attachment = { courseId: COURSE, folderId: 5, fileId: 11, source: "assignmentAttachment" };

  it.each(["instructions.pdf", "instructions.docx"])("saves %s without a student submission", async (name) => {
    const body = name.endsWith("docx") ? fakeDocxBuffer("Handout") : minimalPdf("Handout");
    const { call, rawRequested } = setup({ submissions: folders(name), body });
    const result = await call({ ...attachment, downloadPath: targetDir });
    expect(parse(result).mode).toBe("disk");
    expect(await fs.readFile(parse(result).filePath)).toEqual(body);
    expect(rawRequested).toEqual([`/d2l/api/le/1.0/${COURSE}/dropbox/folders/5/attachments/11`]);
  });
  it("streams a large instructor handout using the upstream disk limit", async () => {
    const listed = folders("instructions.pdf", 151 * 1024 * 1024);
    const { call } = setup({ submissions: listed, body: largePdfStream(151) });
    const result = await call({ ...attachment, downloadPath: targetDir });
    expect(parse(result).fileSize).toBe(151 * 1024 * 1024);
    expect((await fs.stat(parse(result).filePath)).size).toBe(151 * 1024 * 1024);
  });
  it("keeps the upstream inline cap for instructor handouts", async () => {
    const listed = folders("instructions.pdf", 151 * 1024 * 1024);
    const { call, rawRequested } = setup({ submissions: listed });
    const result = await call({ ...attachment });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("downloadPath");
    expect(rawRequested).toEqual([]);
  });
  it("returns instructor DOCX text inline", async () => {
    const { call } = setup({ submissions: { Objects: folders("instructions.docx") }, body: fakeDocxBuffer("Assignment instructions") });
    const result = await call({ ...attachment });
    expect(parse(result).mode).toBe("inline");
    expect(textOf(result)).toContain("Assignment instructions");
  });
  it.each([99, 11])("refuses unknown or hidden attachment %s without fetching bytes", async (fileId) => {
    const listed = folders();
    if (fileId === 11) listed[0].IsHidden = true;
    const { call, rawRequested } = setup({ submissions: listed });
    const result = await call({ ...attachment, fileId });
    expect(result.isError).toBe(true);
    expect(rawRequested).toEqual([]);
  });
  it("rejects conflicting source identifiers", async () => {
    const { call, rawRequested } = setup({ submissions: folders() });
    const result = await call({ ...attachment, topicId: 7 });
    expect(result.isError).toBe(true);
    expect(rawRequested).toEqual([]);
  });
});

describe("download_file: course file links (coursePath)", () => {
  const QUICKLINK = (id: number, file: string) =>
    `/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${id}&type=coursefile&fileId=${encodeURIComponent(file)}`;

  async function savePath(coursePath: string, options: Setup = {}, args: object = {}) {
    const { call, pageRequested, rawRequested } = setup(options);
    const result = await call({ courseId: COURSE, coursePath, downloadPath: targetDir, ...args });
    return { result, pageRequested, rawRequested };
  }

  async function expectRejected(coursePath: string, args: object = {}) {
    const { result, pageRequested } = await savePath(coursePath, {}, args);
    expect(result.isError).toBe(true);
    expect(pageRequested).toEqual([]);
  }

  it("fetches a course file by its path through the cookie-authenticated quickLink and saves it", async () => {
    const { result, pageRequested, rawRequested } = await savePath("Notes/Lecture01.pdf");

    expect(pageRequested).toEqual([QUICKLINK(COURSE, "Notes/Lecture01.pdf")]);
    expect(rawRequested).toEqual([]);
    expect(await walk(root)).toEqual(["a/b/Lecture01.pdf"]);
    expect(parse(result).mode).toBe("disk");
  });

  it("accepts the quickLink URL a module description carries and resolves the same file", async () => {
    const link = `/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${COURSE}&type=coursefile&fileId=Notes%2fLecture01.pdf`;

    const { pageRequested } = await savePath(link);

    expect(pageRequested).toEqual([QUICKLINK(COURSE, "Notes/Lecture01.pdf")]);
  });

  it("honours customFilename", async () => {
    await savePath("Notes/x.pdf", {}, { customFilename: "Lecture 1 - Intro.pdf" });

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
      await expectRejected(coursePath);
    },
  );

  it("explains that the session cookie is missing instead of reporting a bare failure", async () => {
    const { result } = await savePath("Notes/x.pdf", { pageResponse: null });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/sign in|re-authenticate/i);
  });

  it("tells a bearer-token-only user how to supply a session cookie", async () => {
    const { result } = await savePath("Notes/x.pdf", { pageResponse: null });

    expect(textOf(result)).toContain("D2L_SESSION_COOKIE");
  });

  it("treats a plain path whose file name mentions quickLink.d2l as a path, not a URL", async () => {
    const { pageRequested } = await savePath("Notes/quickLink.d2l-guide.pdf");

    expect(pageRequested).toEqual([QUICKLINK(COURSE, "Notes/quickLink.d2l-guide.pdf")]);
  });

  it("accepts an absolute quickLink URL on this Brightspace", async () => {
    const link = `https://purdue.brightspace.com/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${COURSE}&type=coursefile&fileId=Notes%2fa.pdf`;

    const { pageRequested } = await savePath(link);

    expect(pageRequested).toEqual([QUICKLINK(COURSE, "Notes/a.pdf")]);
  });

  it("refuses an absolute quickLink URL on another Brightspace", async () => {
    const link = "https://other.brightspace.com/d2l/common/dialogs/quickLink/quickLink.d2l?type=coursefile&fileId=Notes%2fa.pdf";

    await expectRejected(link);
  });

  it.each([
    ["disk", {}],
    ["inline", { downloadPath: undefined as string | undefined }],
  ])("refuses to hand back a Brightspace web page as the file (%s)", async (_mode, extra) => {
    const { result } = await savePath("Notes/Lecture01.pdf", {
      body: Buffer.from("<!DOCTYPE html><html><body>File not found</body></html>"),
      pageContentType: "text/html; charset=utf-8",
    }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/web page instead of the course file/);
    expect(await walk(root)).toEqual([]);
  });

  it("still downloads a course file that really is HTML", async () => {
    const { result } = await savePath("Labs/handout.html", {
      body: Buffer.from("<!DOCTYPE html><html><body>Lab handout</body></html>"),
      pageContentType: "text/html",
    });

    expect(parse(result).mode).toBe("disk");
  });

  it.each([
    ["/content/enforced/101-CS25000-FA26/Question-HW5-Fall26.docx", "Question-HW5-Fall26.docx"],
    ["/content/enforced/101-CS25000-FA26/Homework/HW%205%20(final).docx?d2lSessionVal=abc&ou=101", "Homework/HW 5 (final).docx"],
    ["https://purdue.brightspace.com/content/enforced/101-CS25000-FA26/Notes/a.pdf", "Notes/a.pdf"],
    // An old imported course links files with backslashes; Brightspace serves them as folders.
    ["/content/enforced/101-T2M/csfiles\\home_dir\\externalFiles\\CoE logo(1).jpg", "csfiles/home_dir/externalFiles/CoE logo(1).jpg"],
  ])("accepts the /content/enforced href get_assignments returns (%s)", async (href, filePath) => {
    const { result, pageRequested } = await savePath(href);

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
    await expectRejected(href);
  });

  it("cannot be combined with topicId", async () => {
    await expectRejected("Notes/x.pdf", { topicId: 5 });
  });
});

describe("download_file: explicit no-content responses", () => {
  it("reports a genuinely empty response without mistaking unknown or contradictory metadata for empty", async () => {
    const emptyText = "Could not save the file. The file is empty (0 bytes) on Brightspace, so nothing was saved.";
    const unknownText = "Could not save the file. The file's format could not be identified, so it was not saved. This usually means Brightspace returned an error page instead of the file.";
    const error = (text: string, kind: string) => ({
      wire: { content: [{ type: "text", text }], isError: true }, kind,
    });
    const empty = error(emptyText, "rejectedFile");
    const unknown = error(unknownText, "unsupportedFormat");
    async function read(status: number, length?: string, encoding?: string, body: Uint8Array<ArrayBuffer> | null = null, disk = true) {
      const headers: Record<string, string> = { "Content-Disposition": lecture };
      if (length !== undefined) headers["Content-Length"] = length;
      if (encoding !== undefined) headers["Content-Encoding"] = encoding;
      const response = new Response(body, { status, headers });
      if (body === null) expect(response.body).toBeNull();
      else expect(response.body).not.toBeNull();
      const api = { origin: "https://brightspace.example.edu", le, get: vi.fn(), getRaw: vi.fn(async () => response) };
      const wire = await toolHandler(registerDownloadFile, api)({ ...topic, ...(disk ? { downloadPath: targetDir } : {}) });
      expect(api.getRaw.mock.calls).toEqual([[le(COURSE, "/content/topics/7/file"), undefined]]);
      expect(api.get).not.toHaveBeenCalled();
      expect(await walk(root)).toEqual([]);
      return { wire, kind: resultErrorKind(wire) };
    }
    const states: string[] = [];
    for (const status of [204, 205]) {
      for (const length of [undefined, "0"]) {
        const observed = JSON.stringify(await read(status, length));
        states.push(observed === JSON.stringify(empty) ? "empty" : observed === JSON.stringify(unknown) ? "unknown" : "unexpected");
      }
    }
    // No-payload status, not a bare missing stream or contradictory byte/encoding metadata.
    expect(await read(200)).toEqual(unknown);
    expect(await read(204, "1")).toEqual(unknown);
    expect(await read(205, "unknown")).toEqual(unknown);
    expect(await read(204, "0", "gzip")).toEqual(unknown);
    expect(await read(204, String(2 * 1024 ** 3 + 1))).toEqual(error(
      "File too large to save to disk (maximum 2 GB). Open it in Brightspace in a browser instead.", "rejectedFile"));
    // Inline no-content and an actual zero-byte stream still follow the existing empty validator.
    expect(await read(204, undefined, undefined, null, false)).toEqual(empty);
    expect(await read(200, "0", undefined, new Uint8Array(0))).toEqual(empty);

    const api = { le, get: vi.fn(), getRaw: vi.fn(async () => new Response(null, { status: 204 })) };
    const missing = path.join(targetDir, "missing");
    const result = await toolHandler(registerDownloadFile, api)({ ...topic, downloadPath: missing });
    expect({ wire: result, kind: resultErrorKind(result) }).toEqual(error(
      "Download directory does not exist: " + missing + ". Create it, then retry, or choose an existing directory.", "destination"));
    expect(api.get).not.toHaveBeenCalled();
    expect(api.getRaw).not.toHaveBeenCalled();
    expect(await walk(root)).toEqual([]);
    expect(states.join("|")).toBe("empty|empty|empty|empty");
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

    const result = await call({ ...topic, downloadPath: missing });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`Download directory does not exist: ${missing}`);
    expect(textOf(result)).toMatch(/create (it|the directory).*retry/i);
    await expect(fs.stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    expect(rawRequested).toEqual([]);
  });
});
