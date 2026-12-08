import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { secureStreamDownload } from "../../src/utils/download-helpers.js";
import { DownloadError } from "../../src/utils/download-errors.js";

/**
 * fetch cancels a response body that nobody has started reading once its
 * Response object is garbage collected, and a cancelled body reads as a
 * clean, empty end. secureStreamDownload receives only the body, so any wait
 * before it takes hold of the body lets a collection turn a whole download
 * into an empty file. On a slow disk, such as Windows with a virus scanner,
 * the wait is long enough that this showed up as the flaky
 * "File is empty (0 bytes)" in download-incomplete.test.ts, which has no
 * Content-Length and so cannot tell an empty body from an empty file.
 *
 * Here the collection is forced inside that wait, so the outcome no longer
 * depends on when the engine happens to collect.
 */

v8.setFlagsFromString("--expose-gc");
const collect = vm.runInNewContext("gc") as () => void;

const wait = vi.hoisted(() => ({ during: undefined as undefined | (() => Promise<void>) }));
vi.mock("../../src/utils/sensitive-paths.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/utils/sensitive-paths.js")>();
  return {
    ...original,
    sensitiveDestination: async (...args: Parameters<typeof original.sensitiveDestination>) => {
      await wait.during?.();
      return original.sensitiveDestination(...args);
    },
  };
});

const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(2048)]);

let dir: string;
let server: http.Server;
let base: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "download-gc-"));
  server = http.createServer((req, res) => {
    if (req.url === "/short") {
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": String(PDF.length) });
      res.write(PDF.subarray(0, PDF.length / 2), () => res.socket?.destroy());
    } else {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      res.end(PDF);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  wait.during = undefined;
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(dir, { recursive: true, force: true });
});

/** The body of a response whose Response object nothing refers to any more. */
async function orphanedBody(route = "/chunked"): Promise<ReadableStream<Uint8Array>> {
  const response = await fetch(`${base}${route}`);
  return response.body!;
}

describe("secureStreamDownload: a collection while it starts", () => {
  it("still saves the whole body when the Response is garbage collected before the first byte is read", async () => {
    const body = await orphanedBody();
    wait.during = async () => {
      for (let pass = 0; pass < 5; pass++) {
        collect();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const result = await secureStreamDownload({ targetDir: dir, filename: "Notes.pdf", body, maxBytes: 10_000_000 });
    expect(result.size).toBe(PDF.length);
    expect(await fs.readFile(result.path)).toEqual(PDF);
  });

  it("reports a connection cut while it starts as an incomplete download, with nothing left over", async () => {
    const body = await orphanedBody("/short");
    wait.during = () => new Promise((resolve) => setTimeout(resolve, 100));
    const error = await secureStreamDownload({
      targetDir: dir, filename: "Notes.pdf", body, maxBytes: 10_000_000, expectedBytes: PDF.length,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(DownloadError);
    expect((error as DownloadError).kind).toBe("incomplete");
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
