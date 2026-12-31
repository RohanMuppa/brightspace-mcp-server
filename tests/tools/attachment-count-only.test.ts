import { describe, expect, it, vi } from "vitest";
import { readBodyCapped } from "../../src/utils/download-helpers.js";
import { DownloadError } from "../../src/utils/download-errors.js";
import { registerGetAssignmentFiles } from "../../src/tools/get-assignment-files.js";
import { registerGetAnnouncementFiles } from "../../src/tools/get-announcement-files.js";
import { le, parse, toolHandler } from "./tool-fixtures.js";

describe("count-only attachment reads", () => {
  it("retains the buffer contract for readable content and counts bytes without a buffer when requested", async () => {
    const body = () => new Response(new Uint8Array([1, 2, 3]));
    expect(await readBodyCapped(body(), 3)).toStrictEqual(Buffer.from([1, 2, 3]));
    expect(await readBodyCapped(body(), 3, undefined, true)).toBe(3);
    expect(await readBodyCapped(new Response(null, { status: 204 }), 3, undefined, true)).toBe(0);
  });

  it("cancels a count-only body at the same cap and preserves a read failure", async () => {
    let cancelled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(2)); },
      cancel() { cancelled++; },
    });
    const error = await readBodyCapped(new Response(stream), 3, undefined, true).catch(value => value);
    expect(error).toBeInstanceOf(DownloadError);
    expect(error).toMatchObject({ kind: "tooLarge", message: "File exceeds 3 bytes" });
    expect(cancelled).toBe(1);
    const failure = new Error("Fictional read failure");
    const broken = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(failure); } });
    await expect(readBodyCapped(new Response(broken), 3, undefined, true)).rejects.toBe(failure);
  });

  async function checkSurface(surface: "assignment" | "announcement") {
    for (const [fileName, kind] of [["diagram.png", "image"], ["archive.zip", "other"]] as const) {
      const attachment = { FileId: 11, FileName: fileName, Size: 1 };
      const listing = surface === "assignment"
        ? [{ Id: 1, Name: "Fixture assignment", IsHidden: false, GroupTypeId: null, Attachments: [attachment] }]
        : [{ Id: 1, Title: "Fixture announcement", IsPublished: true, Attachments: [attachment] }];
      const get = vi.fn(async () => listing);
      const getRaw = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Length": "1" } }));
      const client = { le, get, getRaw };
      const call = surface === "assignment"
        ? toolHandler(registerGetAssignmentFiles, client)
        : toolHandler(registerGetAnnouncementFiles, client);
      const args = surface === "assignment"
        ? { courseId: 101, folderId: 1, fileId: 11 }
        : { courseId: 101, newsId: 1, fileId: 11 };
      const reply = await call(args);
      expect(reply.isError).toBeUndefined();
      expect(parse(reply).file).toStrictEqual({
        fileId: 11, fileName, size: 1, kind, bytes: 3, text: null, truncated: false,
        note: `Cannot extract text from a ${kind} file. Use download_file to save it.`,
        ...(surface === "assignment" ? { downloadArgs: { ...args, source: "assignmentAttachment" } } : {}),
      });
      expect(get.mock.calls).toHaveLength(1);
      const path = surface === "assignment" ? "/dropbox/folders/1/attachments/11" : "/news/1/attachments/11";
      expect(getRaw.mock.calls).toStrictEqual([[le(101, path)]]);
    }
  }

  it("reports actual bytes for non-extractable assignment attachments", async () => { await checkSurface("assignment"); });
  it("reports actual bytes for non-extractable announcement attachments", async () => { await checkSurface("announcement"); });
});
