import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import type { SyncOptions } from "../../src/sync/course-sync.js";
import { runtimeDirectory, serveSharedRuntime, type SharedRuntime } from "../../src/shared-runtime.js";
import { relaySharedRuntime } from "../../src/runtime-relay.js";
import { TaskStore, TASKS_EXTENSION } from "../../src/tools/tasks.js";
import { runtime as baseRuntime } from "../contract/fixtures.js";

/**
 * Tasks through the stdio relay: the relay must give tasks/get and
 * tasks/cancel the Mcp-Name header (the task id) that the runtime checks
 * against the body, or the runtime refuses them. Raw JSON-RPC, as a stdio
 * client sends it; the sync is a controllable fake.
 */

const synced = vi.hoisted(() => ({ fake: undefined as undefined | ((options: SyncOptions) => Promise<unknown>) }));
vi.mock("../../src/sync/course-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/sync/course-sync.js")>()),
  syncCourse: (_api: unknown, options: SyncOptions) => synced.fake!(options),
}));

describe("tasks through the relay", { timeout: 30_000 }, () => {
  const realFetch = globalThis.fetch;
  let sessionDir: string;
  let dest: string;
  let served: SharedRuntime[];
  let posted: Array<{ headers: Record<string, string>; body: { method?: string; params?: Record<string, unknown> } }>;
  let release: () => void;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    posted = [];
    served = [];
    vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") posted.push({ headers: { ...(init.headers as Record<string, string>) }, body: JSON.parse(String(init.body)) });
      return realFetch(input, init);
    }) as typeof fetch);
    sessionDir = mkdtempSync(join(tmpdir(), "bs-tasks-relay-"));
    dest = mkdtempSync(join(tmpdir(), "bs-tasks-relay-dest-"));
  });

  afterEach(async () => {
    release?.();
    await Promise.all(served.splice(0).map((shared) => shared.stop()));
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(sessionDir, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  });

  it("starts, polls and cancels a download for a 2026-07-28 stdio client", async () => {
    const config = { ...baseRuntime.config, sessionDir };
    const dir = runtimeDirectory(config, "test");
    const startRuntime = () => {
      void serveSharedRuntime({ ...baseRuntime, config, tasks: new TaskStore(), tokenManager: { getToken: async () => ({ accessToken: "t" }) } } as never, { dir, idleMs: 60_000 }).then((shared) => {
        if (shared) served.push(shared);
      });
    };
    let signal!: AbortSignal;
    synced.fake = async (options) => {
      signal = options.signal!;
      options.onProgress?.({ type: "downloaded", path: "a.pdf", done: 14, total: 37 });
      await new Promise<void>((resolve) => {
        release = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { courseId: 42, destination: dest, existing: "skip", dryRun: false, downloaded: [], skippedExisting: 0, failed: [], notAttempted: 0, stopped: "cancelled", nonFiles: { link: 0, media: 0, broken: 0, other: 0, unavailable: 0 } };
    };

    // What a stdio client writes: JSON-RPC, no headers.
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    const replies = new Map<number, any>();
    clientSide.onmessage = (message: JSONRPCMessage) => {
      if ("id" in message && typeof message.id === "number" && !("method" in message)) replies.set(message.id, message);
    };
    await relaySharedRuntime(relaySide, { dir, startRuntime });
    await clientSide.start();
    let id = 0;
    const ask = async (method: string, params: Record<string, unknown>) => {
      id += 1;
      await clientSide.send({
        jsonrpc: "2.0", id, method,
        params: {
          ...params,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "stdio-chat", version: "1" },
            [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [TASKS_EXTENSION]: {} } },
          },
        },
      } as JSONRPCMessage);
      await vi.waitFor(() => expect(replies.has(id)).toBe(true));
      return replies.get(id);
    };

    const started = await ask("tools/call", { name: "download_course_files", arguments: { courseId: 42, downloadPath: dest } });
    const task = started.result;
    expect(task).toMatchObject({ resultType: "task", status: "working" });

    const polled = await ask("tasks/get", { taskId: task.taskId });
    expect(polled.error).toBeUndefined();
    expect(polled.result).toMatchObject({ resultType: "complete", taskId: task.taskId, status: "working", statusMessage: "14 of 37 files" });

    const cancelled = await ask("tasks/cancel", { taskId: task.taskId });
    expect(cancelled.error).toBeUndefined();
    expect(cancelled.result).toMatchObject({ resultType: "complete" });
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    await vi.waitFor(async () => expect((await ask("tasks/get", { taskId: task.taskId })).result.status).toBe("cancelled"));

    // The relay named each task request after its task, read from the body.
    for (const method of ["tasks/get", "tasks/cancel"]) {
      const sent = posted.filter((p) => p.body.method === method);
      expect(sent.length).toBeGreaterThan(0);
      for (const p of sent) {
        expect(p.headers["mcp-method"]).toBe(method);
        expect(p.headers["mcp-name"]).toBe(task.taskId);
      }
    }
    expect((await ask("tasks/get", { taskId: "unknown-id" })).error).toMatchObject({ code: -32602 });

    // A client that did not declare the extension gets the runtime's -32021, not "could not reach the runtime".
    id += 1;
    await clientSide.send({
      jsonrpc: "2.0", id, method: "tasks/get",
      params: {
        taskId: task.taskId,
        _meta: { [PROTOCOL_VERSION_META_KEY]: "2026-07-28", [CLIENT_INFO_META_KEY]: { name: "x", version: "1" }, [CLIENT_CAPABILITIES_META_KEY]: {} },
      },
    } as JSONRPCMessage);
    await vi.waitFor(() => expect(replies.has(id)).toBe(true));
    expect(replies.get(id).error).toMatchObject({ code: -32021 });
  });
});
