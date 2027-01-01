import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateFileType, validateFileTypeOfFile } from "../../src/utils/file-validator.js";
import { fileResponse, pdfBuffer } from "../download-fixtures.js";
import { le, toolHandler } from "../tools/tool-fixtures.js";

vi.mock("../../src/utils/update-checker.js", () => ({ getUpdateNotice: vi.fn(() => null) }));
const { registerDownloadFile } = await import("../../src/tools/download-file.js");

afterEach(() => { vi.unstubAllGlobals(); });

const leading = "\uFEFF\uFEFF" + " \t\n\u00A0".repeat(160);
const tail = "σΣİK😀 SENTENCE ".repeat(4096);
const longText = (head: string) => leading + head.padEnd(63, "A") + "😀" + tail;
const undetectable = { kind: "undetectableType", message: "Could not determine file type or type not allowed" };

it("keeps buffered and disk text classification for each prefix, long whitespace and Unicode tails", async () => {
  const cases = [
    ["<!DoCtYpE HtMl>", { mime: "text/html", ext: "html" }],
    ["<HtMl>", { mime: "text/html", ext: "html" }],
    ["<SvG>", { mime: "image/svg+xml", ext: "svg" }],
    ["<!DoCtYpE sVg>", { mime: "image/svg+xml", ext: "svg" }],
    ["FIXTURE NOTES <html>", { mime: "text/plain", ext: "txt" }],
    ["<HTM", { mime: "text/plain", ext: "txt" }],
  ] as const;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "file-validator-head-"));
  try {
    for (const [index, [head, expected]] of cases.entries()) {
      const body = Buffer.from(longText(head));
      const before = Buffer.from(body);
      const file = path.join(dir, `fixture-${index}.txt`);
      await fs.writeFile(file, body);
      await expect(validateFileType(body, [expected.mime])).resolves.toStrictEqual(expected);
      await expect(validateFileTypeOfFile(file, [expected.mime])).resolves.toStrictEqual(expected);
      expect(body).toEqual(before);
      expect(await fs.readFile(file)).toEqual(before);
    }
    const blank = Buffer.from("\uFEFF" + " \t\n".repeat(128));
    await expect(validateFileType(blank)).resolves.toStrictEqual({ mime: "text/plain", ext: "txt" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("continues full UTF-8 and NUL validation after the sniff prefix and enforces the type allowlist", async () => {
  const valid = Buffer.from(longText("<HtMl>"));
  await expect(validateFileType(valid, ["text/plain"])).rejects.toMatchObject(undetectable);
  for (const ending of [[0], [0xc3, 0x28], [0xe6, 0x97]]) {
    await expect(validateFileType(Buffer.concat([valid, Buffer.from(ending)]))).rejects.toMatchObject(undetectable);
  }
  await expect(validateFileType(Buffer.alloc(0))).rejects.toMatchObject({ kind: "empty", message: "File is empty (0 bytes)" });
  await expect(validateFileType(pdfBuffer(), ["application/pdf"])).resolves.toStrictEqual({ mime: "application/pdf", ext: "pdf" });
  await expect(validateFileType(pdfBuffer(), ["text/plain"])).rejects.toMatchObject({ kind: "unsupportedType", detail: "application/pdf" });
});

it("retains exact registered inline text bytes, metadata, truncation and one raw request", async () => {
  const globalFetch = vi.fn(async () => { throw new Error("Unexpected real fixture request"); });
  vi.stubGlobal("fetch", globalFetch);
  const rawPath = "/d2l/api/le/1.0/101/content/topics/7/file";
  for (const [raw, mimeType] of [
    [leading + "<HtMl>Fixture body Σ😀</HtMl>", "text/html"],
    ["FIXTURE NOTES " + "UPPER AND Mixed Text ".repeat(21_000) + " Σ😀", "text/plain"],
  ] as const) {
    const buffer = Buffer.from(raw);
    const getRaw = vi.fn(async (requested: string) => {
      expect(requested).toBe(rawPath);
      return fileResponse(buffer, { "Content-Disposition": 'attachment; filename="fixture.txt"', "Content-Length": String(buffer.length) });
    });
    const get = vi.fn(async () => { throw new Error("Unexpected metadata request"); });
    const getPageRaw = vi.fn(async () => { throw new Error("Unexpected page request"); });
    const call = toolHandler(registerDownloadFile, { origin: "https://fixture.invalid", le, getRaw, get, getPageRaw });
    const result = await call({ courseId: 101, topicId: 7 });
    const truncated = raw.length > 400_000;
    const body = truncated
      ? raw.slice(0, 400_000) + `\n\n[...truncated at 400000 characters; ${raw.length - 400_000} more characters exist in the source file. Re-run with an absolute downloadPath to save the full file to disk instead...]`
      : raw;
    expect(result).toStrictEqual({ content: [
      { type: "text", text: JSON.stringify({ mode: "inline", filename: "fixture.txt", originalFilename: "fixture.txt", mimeType, size: buffer.length, representation: "text", truncated }) },
      { type: "text", text: "--- File contents (fixture.txt) ---\n" + body },
    ] });
    expect(getRaw.mock.calls).toStrictEqual([[rawPath, undefined]]);
    expect(get).not.toHaveBeenCalled();
    expect(getPageRaw).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
  }
});
