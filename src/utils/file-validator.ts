/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import sanitizeFilename from "sanitize-filename";
import { DownloadError } from "./download-errors.js";

/**
 * file-type reports every OLE2 Compound File Binary container as
 * application/x-cfb. It does not read the CFB directory, so it cannot tell a
 * .doc from a .xls from an .msi. The three legacy Office entries in
 * ALLOWED_MIME_TYPES were therefore unreachable and every legacy Office
 * download failed with a generic error.
 *
 * Allowing application/x-cfb outright is not the fix: .msi installers are the
 * same container, and letting one through under a .doc name is exactly what a
 * magic-byte allowlist exists to prevent. Reconcile against the declared
 * extension instead, which admits the formats the allowlist already intended
 * and still refuses everything else.
 *
 * The declared extension is the caller's customFilename when there is one, and
 * that name is only a label: asking for "Grades.xlsx" does not make a legacy
 * .xls OOXML (#280). So Brightspace's own name for the file is consulted too,
 * and either one naming a legacy Office format admits it.
 */
// file-type v21 is ESM-only and costs ~50ms; defer the import to first use
// since validateFileType is already async.
let fileTypePromise: Promise<typeof import("file-type")> | undefined;
function getFileType() {
  if (!fileTypePromise) {
    fileTypePromise = import("file-type");
  }
  return fileTypePromise;
}

const CFB_MIME = "application/x-cfb";
const CFB_EXTENSION_MIMES: Record<string, string> = {
  ".doc": "application/msword",
  ".dot": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".xlt": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pot": "application/vnd.ms-powerpoint",
  ".pps": "application/vnd.ms-powerpoint",
};

/**
 * The same dead-allowlist-entry problem as CFB, one format over.
 *
 * file-type has no SVG detector: an SVG carrying the usual `<?xml ...?>`
 * prolog is reported as application/xml, which is not in the allowlist, so
 * every ordinary .svg download failed and the image/svg+xml entry below was
 * unreachable. Reconcile against the declared extension exactly as CFB does --
 * that admits only the format the allowlist already intended and still refuses
 * every other flavour of XML.
 */
const XML_MIME = "application/xml";
const XML_EXTENSION_MIMES: Record<string, string> = {
  ".svg": "image/svg+xml",
};

/**
 * Maximum file size for downloads (50 MB).
 * Prevents memory exhaustion from malicious large file requests.
 */
export const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB

/**
 * Maximum bytes of a file a disk-mode download will save. Disk downloads
 * stream straight to the file, so memory no longer bounds them the way
 * MAX_FILE_SIZE bounds buffered downloads; this only stops a runaway body
 * filling the disk. Lecture decks, recordings and submitted decks routinely
 * pass 50 MB.
 */
export const DISK_MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024; // 2 GB

/**
 * Allowlist of MIME types safe for download.
 * Prevents execution of potentially malicious file types (executables, scripts).
 */
export const ALLOWED_MIME_TYPES: string[] = [
  // Documents
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // .docx
  "application/vnd.openxmlformats-officedocument.presentationml.presentation", // .pptx
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", // .xlsx
  "application/msword", // .doc
  "application/vnd.ms-powerpoint", // .ppt
  "application/vnd.ms-excel", // .xls
  // Images
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  // Text
  "text/plain",
  "text/csv",
  "text/html",
  // Data
  "application/json",
  // Archives
  "application/zip",
  "application/x-zip-compressed",
  "application/x-7z-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-bzip2",
  // Media
  "video/mp4",
  "audio/mpeg",
  "audio/wav",
];

/**
 * Validate and sanitize download path to prevent path traversal attacks.
 *
 * @param baseDir - Base directory where downloads are allowed
 * @param filename - User-provided filename (potentially malicious)
 * @param decode - false when `filename` is already decoded (a Content-Disposition filename*= name)
 * @returns Validated absolute path within baseDir
 * @throws Error if path traversal detected
 */
export function validateDownloadPath(
  baseDir: string,
  filename: string,
  decode = true
): string {
  // A filename carrying a bare '%' (say "100% Final.doc") makes
  // decodeURIComponent throw URIError. Brightspace supplies these names, so
  // that is remote input, and the raw name is the right fallback.
  let decoded = filename;
  if (decode) {
    try {
      decoded = decodeURIComponent(filename);
    } catch {
      // Keep the raw name.
    }
  }

  // Sanitize filename (removes path separators, null bytes, etc.)
  const sanitized = sanitizeFilename(decoded);

  if (!sanitized || sanitized.length === 0) {
    throw new DownloadError("badFilename", "Invalid filename after sanitization");
  }

  // Resolve full path
  const fullPath = path.resolve(baseDir, sanitized);
  const resolvedBase = path.resolve(baseDir);

  // Verify resolved path is within base directory
  if (
    !fullPath.startsWith(resolvedBase + path.sep) &&
    fullPath !== resolvedBase
  ) {
    throw new DownloadError("pathTraversal", "Path traversal detected");
  }

  return fullPath;
}

/**
 * Validate file type using magic bytes (not extensions).
 * Prevents MIME type spoofing via filename manipulation.
 *
 * @param buffer - File contents to validate
 * @param allowedTypes - MIME types to allow (defaults to ALLOWED_MIME_TYPES)
 * @returns Detected MIME type and extension
 * @throws Error if file type not allowed
 */
export async function validateFileType(
  buffer: Buffer,
  allowedTypes: string[] = ALLOWED_MIME_TYPES,
  filename?: string,
  originalFilename?: string
): Promise<{ mime: string; ext: string }> {
  // An empty body is not a text file. It reaches here when a fetch was
  // truncated or the server answered with nothing, and the UTF-8 fallback
  // below would otherwise wave it through as text/plain and write a zero-byte
  // file to disk under whatever name the download was given.
  if (buffer.length === 0) {
    throw new DownloadError("empty", "File is empty (0 bytes)");
  }

  // Try magic byte detection first
  const { fileTypeFromBuffer } = await getFileType();
  const detected = await fileTypeFromBuffer(buffer);

  if (detected) return allowDetectedType(detected, allowedTypes, [filename, originalFilename]);
  return allowTextType(buffer, allowedTypes);
}

/**
 * validateFileType for a file already on disk, so a download streamed there
 * is never read back into memory whole. Magic bytes are read from the file
 * itself; a file with none, the text fallback's case, is streamed through the
 * same UTF-8 and NUL checks a chunk at a time, so plain text, CSV and JSON
 * are held to the disk download limit rather than to MAX_FILE_SIZE.
 */
export async function validateFileTypeOfFile(
  filePath: string,
  allowedTypes: string[] = ALLOWED_MIME_TYPES,
  filename?: string,
  originalFilename?: string
): Promise<{ mime: string; ext: string }> {
  // Ask the open file, not the path: on Windows a path stat can report 0 bytes for a file that was
  // just written and closed (the directory entry's size lags, e.g. while a scanner holds it).
  const handle = await fs.open(filePath, "r");
  let size: number;
  try {
    ({ size } = await handle.stat());
  } finally {
    await handle.close();
  }
  if (size === 0) {
    throw new DownloadError("empty", "File is empty (0 bytes)");
  }

  const { fileTypeFromFile } = await getFileType();
  const detected = await fileTypeFromFile(filePath);

  if (detected) return allowDetectedType(detected, allowedTypes, [filename, originalFilename]);
  return allowTextTypeOfFile(filePath, allowedTypes);
}

/**
 * The allowlist decision for a type file-type recognised from magic bytes.
 * `names` are the file's candidate names, most authoritative first; only their
 * extensions are read, and only to disambiguate a CFB or XML container.
 */
function allowDetectedType(
  detected: { mime: string; ext: string },
  allowedTypes: string[],
  names: Array<string | undefined>
): { mime: string; ext: string } {
  if (detected.mime === XML_MIME) {
    const resolved = reconcileByExtension(XML_EXTENSION_MIMES, names, allowedTypes);
    if (resolved) return resolved;
    // Anything else falls through to the allowlist check, which refuses
    // application/xml the way it always has.
  }
  if (detected.mime === CFB_MIME) {
    const resolved = reconcileByExtension(CFB_EXTENSION_MIMES, names, allowedTypes);
    if (resolved) return resolved;
    const ext = names[0] ? path.extname(names[0]).toLowerCase() : "";
    throw new DownloadError(
      "unsupportedType",
      `Compound File Binary with extension '${ext || "none"}' is not an allowed Office format`,
      CFB_MIME
    );
  }
  if (!allowedTypes.includes(detected.mime)) {
    throw new DownloadError(
      "unsupportedType",
      `File type '${detected.mime}' not allowed`,
      detected.mime
    );
  }
  return { mime: detected.mime, ext: detected.ext };
}

/** The first of `names` whose extension maps, through `table`, to an allowed type. */
function reconcileByExtension(
  table: Record<string, string>,
  names: Array<string | undefined>,
  allowedTypes: string[]
): { mime: string; ext: string } | undefined {
  for (const name of names) {
    const ext = name ? path.extname(name).toLowerCase() : "";
    const resolved = table[ext];
    if (resolved && allowedTypes.includes(resolved)) {
      return { mime: resolved, ext: ext.slice(1) };
    }
  }
  return undefined;
}

/**
 * The name to save a validated file under. Normally `filename` unchanged; but
 * a legacy Office file whose requested name does not carry a matching
 * extension (a .xls asked for as "Grades.xlsx", #280) gets its true extension,
 * so nothing opens it expecting a format it is not.
 */
export function nameForType(filename: string, type: { mime: string; ext: string }): string {
  const isLegacyOffice = Object.values(CFB_EXTENSION_MIMES).includes(type.mime);
  const ext = path.extname(filename);
  if (!isLegacyOffice || CFB_EXTENSION_MIMES[ext.toLowerCase()] === type.mime) return filename;
  return `${filename.slice(0, filename.length - ext.length)}.${type.ext}`;
}

/**
 * Fallback for text-based files with no magic-byte signature: accept if the
 * buffer decodes as UTF-8 (rejecting binaries and NUL bytes), then sniff HTML.
 */
function allowTextType(
  buffer: Buffer,
  allowedTypes: string[]
): { mime: string; ext: string } {
  if (!buffer.includes(0)) {
    let decoded: string | null = null;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      // Invalid UTF-8 — treat as binary.
    }

    if (decoded !== null) return allowTextHead(decoded, allowedTypes);
  }

  throw undetectableText();
}

/**
 * allowTextType for a file on disk, read a chunk at a time so memory stays
 * bounded however large the file is. The decoder runs in streaming mode, so a
 * multi-byte character split across chunks is still decoded, and only enough
 * of the leading text to sniff HTML and SVG is kept.
 */
async function allowTextTypeOfFile(
  filePath: string,
  allowedTypes: string[]
): Promise<{ mime: string; ext: string }> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let head = "";
  try {
    for await (const chunk of createReadStream(filePath)) {
      const bytes = chunk as Buffer;
      if (bytes.includes(0)) throw undetectableText();
      const text = decoder.decode(bytes, { stream: true });
      if (head.length < TEXT_HEAD_CHARS) {
        // Leading whitespace is dropped by the sniff anyway; trimming it here
        // keeps a file of nothing but whitespace from growing `head` unbounded.
        head = (head + text.slice(0, TEXT_HEAD_CHARS)).trimStart();
      }
    }
    head += decoder.decode();
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    if (error instanceof TypeError) throw undetectableText(); // Invalid UTF-8.
    throw error;
  }
  return allowTextHead(head, allowedTypes);
}

/** Enough leading characters to recognise every prefix allowTextHead tests. */
const TEXT_HEAD_CHARS = 64;

/** Name decoded text by its leading characters and apply the allowlist. */
function allowTextHead(
  decoded: string,
  allowedTypes: string[]
): { mime: string; ext: string } {
  const noBom = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  const head = noBom.trimStart().toLowerCase();
  let mime = "text/plain";
  let ext = "txt";
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) {
    mime = "text/html";
    ext = "html";
  } else if (head.startsWith("<svg") || head.startsWith("<!doctype svg")) {
    // An SVG without the XML prolog reaches the fallback instead of being
    // detected. Naming it text/plain told the caller the wrong type for a
    // file the allowlist has an entry for.
    mime = "image/svg+xml";
    ext = "svg";
  }

  if (allowedTypes.includes(mime)) {
    return { mime, ext };
  }
  throw undetectableText();
}

function undetectableText(): DownloadError {
  return new DownloadError(
    "undetectableType",
    "Could not determine file type or type not allowed"
  );
}

/**
 * Validate content ID is a positive integer.
 * Prevents injection via string-based IDs.
 *
 * @param id - User-provided content ID
 * @returns Validated numeric ID
 * @throws Error if ID is not a positive integer
 */
export function validateContentId(id: unknown): number {
  if (typeof id !== "number") {
    throw new Error("Content ID must be a number");
  }
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error("Content ID must be a positive integer");
  }
  return id;
}

/**
 * Validate a URL belongs to the expected D2L origin.
 * Prevents SSRF attacks via user-controlled URLs.
 *
 * A plain string prefix test is not enough: "https://purdue.brightspace.com"
 * is a prefix of "https://purdue.brightspace.com.attacker.example/steal", so
 * an attacker registering a hostname that starts with the school's own passes
 * it. Compare parsed origins instead, and require any expected path prefix to
 * end on a "/" so /d2lXXX cannot satisfy a prefix of /d2l.
 *
 * @param url - URL to validate
 * @param expectedBaseUrl - Expected D2L base URL (e.g., "https://purdue.brightspace.com")
 * @throws Error if URL doesn't match expected base
 */
export function validateBaseUrl(url: string, expectedBaseUrl: string): void {
  const reject = (): never => {
    throw new Error(
      `URL must start with ${expectedBaseUrl}, got: ${url.substring(0, 50)}...`
    );
  };

  let target: URL;
  let expected: URL;
  try {
    target = new URL(url);
    expected = new URL(expectedBaseUrl);
  } catch {
    return reject();
  }

  // Opaque origins serialize to "null", so two unrelated file: or data: URLs
  // would compare equal. Only a real, comparable origin counts.
  if (target.origin === "null" || target.origin !== expected.origin) {
    return reject();
  }

  const basePath = expected.pathname.replace(/\/+$/, "");
  if (
    basePath &&
    target.pathname !== basePath &&
    !target.pathname.startsWith(`${basePath}/`)
  ) {
    return reject();
  }
}
