import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { createRuntime, type ServerRuntime } from "../../src/server.js";
import { runtimeDirectory, serveSharedRuntime, type SharedRuntime } from "../../src/shared-runtime.js";
import { relaySharedRuntime } from "../../src/runtime-relay.js";
import { baseConfig as config } from "./school.js";
import { fakeBrightspace, fileTopic, module_, pdf, type Fake } from "../sync/harness.js";

/**
 * Node's own fetch gives up on a request when the server sends no response
 * headers, or no body bytes, for 300 seconds. A whole-course download holds
 * one relay POST open with nothing to say for as long as it runs, so the relay
 * cut off every call that ran past five minutes. The test shrinks that default
 * to 400 ms and runs a call for 1.6 s, four times the limit: the relay must
 * not be the thing that ends it.
 */

const FETCH_LIMIT_MS = 400;
const CALL_MS = 1_600;

describe("a long call over the relay", { timeout: 30_000 }, () => {
  let sessionDir: string;
  let dest: string;
  let dir: string;
  let served: SharedRuntime[];
  let fake: Fake;
  let errors: string[];
  let originalDispatcher: Dispatcher;
  const clients: Client[] = [];

  beforeEach(async () => {
    errors = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
    originalDispatcher = getGlobalDispatcher();
    setGlobalDispatcher(new Agent({ headersTimeout: FETCH_LIMIT_MS, bodyTimeout: FETCH_LIMIT_MS }));
    sessionDir = mkdtempSync(join(tmpdir(), "bs-long-"));
    dest = mkdtempSync(join(tmpdir(), "bs-long-dest-"));
    dir = runtimeDirectory(config(sessionDir), "test");
    served = [];
    const toc = { Modules: [module_(1, "M", [fileTopic(10, "/content/enforced/42-C/A.pdf")])] };
    fake = await fakeBrightspace(toc, { 10: { body: pdf("a") } });
    const serve = fake.client.getRaw.getMockImplementation()!;
    fake.client.getRaw.mockImplementation(async (p: string, options?: { signal?: AbortSignal }) => {
      await new Promise((resolve) => setTimeout(resolve, CALL_MS));
      return serve(p, options);
    });
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
    await Promise.all(served.splice(0).map((runtime) => runtime.stop()));
    await fake.close();
    setGlobalDispatcher(originalDispatcher);
    vi.restoreAllMocks();
    rmSync(sessionDir, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  });

  function startRuntime(): void {
    const runtime: ServerRuntime = createRuntime(config(sessionDir), "test");
    runtime.apiClient = fake.client;
    void serveSharedRuntime(runtime, { dir, idleMs: 60_000 }).then((shared) => {
      if (shared) served.push(shared);
    });
  }

  async function chat(): Promise<Client> {
    const client = new Client({ name: "chat", version: "1" });
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, { dir, startRuntime });
    await client.connect(clientSide);
    clients.push(client);
    return client;
  }

  it("is answered, once, when it outlasts Node's fetch limits", async () => {
    const client = await chat();
    const result = await client.callTool({ name: "download_course_files", arguments: { courseId: 42, downloadPath: dest } });
    expect((result.content as Array<{ text: string }>)[0].text).toMatch(/1 downloaded/);
    expect(fake.client.getRaw).toHaveBeenCalledTimes(1);
    expect(errors.filter((line) => /did not answer|Relaying to the shared runtime failed/.test(line))).toEqual([]);
  });
});
