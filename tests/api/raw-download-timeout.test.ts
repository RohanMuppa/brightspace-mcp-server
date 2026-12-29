import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { streamClient } from "./stream-client.js";

/**
 * The request timeout guards against a server that stops answering, not
 * against a large file. A download whose body keeps arriving must be allowed
 * to finish however long it takes; one that stops arriving must still fail.
 */

const TIMEOUT_MS = 100;
const originalFetch = global.fetch;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A body that delivers `chunks` pieces `gapMs` apart, then optionally stalls. Like
 * fetch, it errors as soon as the request's signal aborts. */
function slowBody(signal: AbortSignal, chunks: number, gapMs: number, stallAfter = false) {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener("abort", () => controller.error(signal.reason));
    },
    async pull(controller) {
      if (sent === chunks) {
        if (stallAfter) return new Promise<void>(() => {});
        controller.close();
        return;
      }
      await sleep(gapMs);
      if (signal.aborted) return;
      sent++;
      controller.enqueue(new Uint8Array(1024).fill(sent));
    },
  });
}

const clientServing = (body: (signal: AbortSignal) => ReadableStream<Uint8Array>) =>
  streamClient(TIMEOUT_MS, { maxAttempts: 1 }, signal =>
    new Response(body(signal), { status: 200, headers: { "content-type": "application/pdf" } }),
  );

describe("getRaw body timeout", () => {
  // Real timers are late on a busy machine, and then a piece that should be in time is not.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    global.fetch = originalFetch;
  });

  it("finishes a body that keeps arriving for longer than the request timeout", async () => {
    const client = await clientServing(signal => slowBody(signal, 6, TIMEOUT_MS / 2));

    const response = await client.getRaw("/d2l/api/le/1.96/1/content/topics/2/file");
    const body = response.arrayBuffer();
    await vi.advanceTimersByTimeAsync(3 * TIMEOUT_MS);
    const bytes = new Uint8Array(await body);

    expect(bytes.length).toBe(6 * 1024);
    expect(bytes[bytes.length - 1]).toBe(6);
  });

  it("fails a body that stops arriving for longer than the request timeout", async () => {
    const client = await clientServing(signal => slowBody(signal, 1, 10, true));

    const response = await client.getRaw("/d2l/api/le/1.96/1/content/topics/2/file");

    const failed = expect(response.arrayBuffer()).rejects.toThrow("aborted due to timeout");
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT_MS);
    await failed;
  });
});
