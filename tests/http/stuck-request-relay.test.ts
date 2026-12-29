import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { createRuntime, type ServerRuntime } from "../../src/server.js";
import { runtimeDirectory, serveSharedRuntime, type SharedRuntime } from "../../src/shared-runtime.js";
import { relaySharedRuntime } from "../../src/runtime-relay.js";
import { baseConfig as config } from "./school.js";
import { fakeBrightspace, fileTopic, module_, pdf, type Fake } from "../sync/harness.js";

/**
 * A download stuck on a Brightspace read that never answers and never looks at
 * its abort signal. The client must still be able to cancel it and get its
 * chat back, and the relay's log and the runtime's log must each say that the
 * call was cancelled, so a student who reports "it hung" leaves something to read.
 */

describe("cancelling a stuck call over the relay", { timeout: 30_000 }, () => {
  let sessionDir: string;
  let dest: string;
  let other: string;
  let dir: string;
  let served: SharedRuntime[];
  let fake: Fake;
  let errors: string[];
  let stuck: boolean;
  const clients: Client[] = [];

  beforeEach(async () => {
    errors = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
    sessionDir = mkdtempSync(join(tmpdir(), "bs-stuck-"));
    dest = mkdtempSync(join(tmpdir(), "bs-stuck-dest-"));
    other = mkdtempSync(join(tmpdir(), "bs-stuck-other-"));
    dir = runtimeDirectory(config(sessionDir), "test");
    served = [];
    stuck = true;
    const toc = { Modules: [module_(1, "M", [fileTopic(10, "/content/enforced/42-C/A.pdf")])] };
    fake = await fakeBrightspace(toc, { 10: { body: pdf("a") } });
    const serve = fake.client.getRaw.getMockImplementation()!;
    fake.client.getRaw.mockImplementation((p: string, options?: { signal?: AbortSignal }) =>
      stuck ? new Promise(() => {}) : serve(p, options));
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
    await Promise.all(served.splice(0).map((runtime) => runtime.stop()));
    await fake.close();
    vi.restoreAllMocks();
    rmSync(sessionDir, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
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

  const call = (client: Client, downloadPath: string, signal?: AbortSignal) =>
    client.callTool({ name: "download_course_files", arguments: { courseId: 42, downloadPath } }, { signal });

  it("frees the client at once, logs the cancel on both sides, and leaves the runtime serving the next call", async () => {
    const client = await chat();
    const controller = new AbortController();
    const pending = call(client, dest, controller.signal);
    await vi.waitFor(() => expect(fake.client.getRaw).toHaveBeenCalled(), { timeout: 10_000 });
    const cancelledAt = Date.now();
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(Date.now() - cancelledAt).toBeLessThan(2_000);

    await vi.waitFor(() => {
      expect(errors.filter((line) => /\[INFO\] .*cancelled by the client/.test(line))).toHaveLength(1);
      expect(errors.filter((line) => /\[INFO\] .*ended before it was answered/.test(line))).toHaveLength(1);
    }, { timeout: 5_000 });
    const relayLine = errors.find((line) => /cancelled by the client/.test(line));
    const runtimeLine = errors.find((line) => /ended before it was answered/.test(line));
    expect(relayLine).toMatch(/\(tools\/call download_course_files\) cancelled by the client after \d+s$/);
    expect(runtimeLine).toMatch(/\(tools\/call download_course_files\) ended before it was answered after \d+s:/);
    expect(errors.filter((line) => /to the shared runtime failed/.test(line))).toEqual([]);

    // The stuck read ignores its signal, so it still holds its own folder; another folder is served.
    stuck = false;
    const again = await call(client, other);
    expect((again.content as Array<{ text: string }>)[0].text).toMatch(/1 downloaded/);
  });
});
