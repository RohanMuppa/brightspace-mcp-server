/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

import { inflateRawSync } from "node:zlib";
import { decodeEntities } from "./html-attributes.js";

/**
 * A dependency-free reader for named entries in a ZIP. DOCX, XLSX, and PPTX
 * are all ZIP archives. A live course had DOCX and XLSX assignment attachments.
 *
 * The central directory is the index, and it is what this walks. Scanning the
 * file for local header magic is the obvious shortcut and it is wrong: those
 * four bytes can appear inside compressed content, and then the reader is
 * parsing a header that does not exist.
 *
 * Nothing here throws. A truncated download, an unsupported compression
 * method, a ZIP64 archive, or an entry that inflates past the size budget all
 * return null, because the caller's fallback is simply to report the file
 * without its text.
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_FILE_SIGNATURE = 0x02014b50;
const EOCD_MIN_SIZE = 22;
const EOCD_MAX_COMMENT = 0xffff;
const ZIP64_MARKER = 0xffffffff;

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

/**
 * Most bytes one document may inflate to, across every entry read from it.
 * DEFLATE reaches ~1000:1, so a 50 MB download could otherwise inflate to
 * tens of gigabytes and take the server down (issue #380). Real Office XML
 * sits far below this.
 */
export const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

interface CentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/** Find the End of Central Directory record by scanning backwards. */
function findEocd(buffer: Buffer): number | null {
  const earliest = Math.max(0, buffer.length - EOCD_MIN_SIZE - EOCD_MAX_COMMENT);
  for (let i = buffer.length - EOCD_MIN_SIZE; i >= earliest; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) return i;
  }
  return null;
}

function readCentralDirectory(buffer: Buffer): CentralEntry[] | null {
  const eocd = findEocd(buffer);
  if (eocd === null) return null;

  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (offset === ZIP64_MARKER) return null; // ZIP64 is out of scope.

  const entries: CentralEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buffer.length) return null;
    if (buffer.readUInt32LE(offset) !== CENTRAL_FILE_SIGNATURE) return null;

    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const nameStart = offset + 46;
    if (nameStart + nameLength > buffer.length) return null;

    entries.push({
      name: buffer.subarray(nameStart, nameStart + nameLength).toString("utf-8"),
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    offset = nameStart + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * An entry's bytes, or null when it would exceed `limit`. The declared size
 * is checked first, but a header can lie, so inflation is capped as well.
 */
function readEntryData(buffer: Buffer, entry: CentralEntry, limit: number): Buffer | null {
  if (entry.uncompressedSize > limit) return null;
  const header = entry.localHeaderOffset;
  if (header + 30 > buffer.length) return null;

  // The local header repeats the name and extra lengths, and its extra field
  // can differ in length from the central one, so read them from here.
  const nameLength = buffer.readUInt16LE(header + 26);
  const extraLength = buffer.readUInt16LE(header + 28);
  const start = header + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > buffer.length) return null;

  const raw = buffer.subarray(start, end);
  if (entry.method === METHOD_STORED) return raw.length > limit ? null : Buffer.from(raw);
  if (entry.method !== METHOD_DEFLATE) return null;

  try {
    // Throws a RangeError past maxOutputLength.
    return inflateRawSync(raw, { maxOutputLength: Math.max(1, limit) });
  } catch {
    return null;
  }
}

/** One entry from a ZIP archive by exact name, or null. Never throws. */
export function extractZipEntry(
  buffer: Buffer,
  entryName: string,
  limit: number = MAX_INFLATED_BYTES
): Buffer | null {
  try {
    const entries = readCentralDirectory(buffer);
    if (!entries) return null;
    const entry = entries.find((e) => e.name === entryName);
    if (!entry) return null;
    return readEntryData(buffer, entry, limit);
  } catch {
    return null;
  }
}

/** Every entry name in the archive, or null when it does not parse. */
export function listZipEntries(buffer: Buffer): string[] | null {
  try {
    return readCentralDirectory(buffer)?.map((e) => e.name) ?? null;
  } catch {
    return null;
  }
}

const XML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
};

/**
 * Strip XML markup down to the words a reader cares about. Paragraph and
 * cell boundaries become spaces so words from adjacent runs do not fuse.
 */
function xmlToText(xml: string): string {
  return xml
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (m) => XML_ENTITIES[m] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

function wordPreview(xml: string, maxChars: number): string {
  // Allow some room for Word formatting before falling back to the full text.
  const probeChars = Math.max(2048, maxChars * 5);
  if (xml.length > probeChars) {
    // A ">" cannot occur inside a stripped tag or a decoded entity. Cut there
    // so the same replacements produce a complete prefix of the full text.
    const end = xml.lastIndexOf(">", probeChars);
    if (end >= 0) {
      const prefix = xmlToText(xml.slice(0, end + 1));
      if (prefix.length > maxChars) return prefix.slice(0, maxChars + 1);
    }
  }
  return xmlToText(xml);
}

// One shared string can occur in many cells. Keep one character beyond the
// largest inline response so callers can still detect truncation.
const MAX_XLSX_CHARS = 400_001;

/** These worksheet elements never nest inside another of the same kind. */
function* xlsxElements(xml: string, tag: "si" | "row" | "c") {
  const open = new RegExp(`<((?:\\w+:)?${tag})(?=[\\s/>])([^<>]*)>`, "g");
  let match;
  while ((match = open.exec(xml))) {
    const [, name, attributes] = match;
    if (attributes.endsWith("/")) {
      yield { attributes, body: "" };
      continue;
    }
    const close = `</${name}>`;
    const end = xml.indexOf(close, open.lastIndex);
    if (end < 0) return;
    yield { attributes, body: xml.slice(open.lastIndex, end) };
    open.lastIndex = end + close.length;
  }
}

function xlsxString(xml: string): string {
  let value = "";
  for (const run of xml.matchAll(/<(?:\w+:)?t(?:\s[^<>]*)?>([^<]*)<\/(?:\w+:)?t>/g)) {
    value += run[1];
  }
  return decodeXlsxText(value);
}

function decodeXlsxText(value: string): string {
  return decodeEntities(value.replace(/&apos;/g, "'")).replace(/\s+/g, " ").trim();
}

function xlsxValue(xml: string, type: string, shared: string[]): string {
  if (type === "inlineStr") return xlsxString(xml);
  const value = /<(?:\w+:)?v>([^<]*)<\/(?:\w+:)?v>/.exec(xml)?.[1].trim() ?? "";
  if (type === "s") return /^\d+$/.test(value) ? shared[Number(value)] ?? "" : "";
  return decodeXlsxText(value);
}

function xlsxText(
  sheets: CentralEntry[], strings: string, read: (entry: CentralEntry) => string, previewChars: number
): string {
  if (!sheets.length) return xmlToText(strings);
  const shared = Array.from(xlsxElements(strings, "si"), (item) => xlsxString(item.body));

  // A preview needs one extra character to report truncation. An inline
  // download keeps the original workbook cap and its existing count.
  const limit = Math.min(MAX_XLSX_CHARS, previewChars + 1);
  let text = "";
  for (const sheet of sheets) {
    let header = `${text ? "\n\n" : ""}Sheet ${partNumber(sheet)}`;
    for (const row of xlsxElements(read(sheet), "row")) {
      let separator = "\n";
      for (const cell of xlsxElements(row.body, "c")) {
        const type = /\st\s*=\s*["'](\w+)["']/.exec(cell.attributes)?.[1] ?? "";
        const value = xlsxValue(cell.body, type, shared);
        if (!value) continue;
        const ref = /\sr\s*=\s*["']([A-Z]+\d+)["']/.exec(cell.attributes)?.[1];
        const field = header + separator + (ref ? ref + "=" : "") + value;
        text += field.slice(0, limit - text.length);
        if (text.length === limit) return text;
        header = "";
        separator = "\t";
      }
    }
  }
  return text;
}

/**
 * Readable text from a DOCX, XLSX, or PPTX buffer, or null when the archive
 * is not an Office document or carries nothing readable.
 */
export function officeDocumentText(buffer: Buffer, previewChars = Infinity): string | null {
  const entries = readCentralDirectory(buffer);
  if (!entries) return null;

  // One budget for the whole document, so a PPTX can't spread a zip bomb
  // across many slides that each fit on their own. An entry that fails to
  // read (oversize included) ends the walk: retrying the rest would re-inflate
  // up to the budget once per entry.
  let budget = MAX_INFLATED_BYTES;
  const read = (entry: CentralEntry): string => {
    if (budget <= 0) return "";
    const data = readEntryData(buffer, entry, budget);
    if (!data) {
      budget = 0;
      return "";
    }
    budget -= data.length;
    return data.toString("utf-8");
  };

  let text = "";

  const document = entries.find((e) => e.name === "word/document.xml");
  const strings = entries.find((e) => e.name === "xl/sharedStrings.xml");
  const sheets = entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name));
  if (document) {
    text = wordPreview(read(document), previewChars);
  } else if (strings || sheets.length) {
    sheets.sort((a, b) => partNumber(a) - partNumber(b));
    text = xlsxText(sheets, strings ? read(strings) : "", read, previewChars);
  } else {
    const slides = entries.filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name));
    slides.sort((a, b) => partNumber(a) - partNumber(b));
    for (const slide of slides) {
      const body = xmlToText(read(slide));
      if (!body) continue;
      text += (text ? "\n\n" : "") + body;
      // A preview needs one character past the limit to distinguish an exact fit.
      // An inline download needs the exact omitted count, so it reads every slide.
      if (text.length > previewChars) break;
    }
  }

  return text.length > 0 ? text : null;
}

function partNumber(entry: CentralEntry): number {
  return Number(/(\d+)\.xml$/.exec(entry.name)?.[1]);
}
