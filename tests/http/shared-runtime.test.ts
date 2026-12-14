import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { createRuntime, type ServerRuntime } from "../../src/server.js";
import { D2LApiClient } from "../../src/api/client.js";
import { currentMfaAnnouncer } from "../../src/tools/mfa-relay.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import { readRuntimeAddress, runtimeDirectory, serveSharedRuntime, type SharedRuntime } from "../../src/shared-runtime.js";
import { relaySharedRuntime, startupFailure, type RuntimeExit } from "../../src/runtime-relay.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * The default stdio command relays every chat to one shared runtime, started
 * on the first request and stopped when idle. Here each "chat" is a real SDK
 * client wired to its own relay, and "starting the runtime" runs it in this
 * process instead of spawning one. Brightspace is a stubbed fetch.
 */

const BASE_URL = "https://fake-brightspace.test";

const baseConfig = (sessionDir: string): AppConfig => ({
  baseUrl: BASE_URL,
  sessionDir,
  tokenTtl: 3600,
  headless: true,
  envAccessToken: "fake-upstream-token",
  courseFilter: { activeOnly: true },
});

const enrollment = (id: number) => ({
  OrgUnit: { Id: id, Name: `Course ${id}`, Code: `C${id}` },
  Access: { ClasslistRoleName: "Student", IsActive: true, CanAccess: true, StartDate: null, EndDate: null, LastAccessed: null },
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("runtimeDirectory", () => {
  const config = baseConfig("/home/me/.d2l-session");

  it("is the same for the same settings and version, inside the session directory", () => {
    const dir = runtimeDirectory(config, "1.0.0");
    expect(runtimeDirectory({ ...config }, "1.0.0")).toBe(dir);
    expect(dir.startsWith(join("/home/me/.d2l-session", "shared-runtime"))).toBe(true);
  });

  it("differs when the version or any setting differs, so a chat never reuses a runtime built for other settings", () => {
    const dir = runtimeDirectory(config, "1.0.0");
    expect(runtimeDirectory(config, "1.0.1")).not.toBe(dir);
    expect(runtimeDirectory({ ...config, baseUrl: "https://other.test" }, "1.0.0")).not.toBe(dir);
    expect(runtimeDirectory({ ...config, envAccessToken: "another-token" }, "1.0.0")).not.toBe(dir);
    expect(runtimeDirectory({ ...config, telemetry: false, telemetryPrompt: true }, "1.0.0"))
      .not.toBe(runtimeDirectory({ ...config, telemetry: false, telemetryPrompt: false }, "1.0.0"));
    expect(runtimeDirectory({ ...config, telemetry: true }, "1.0.0"))
      .not.toBe(runtimeDirectory({ ...config, telemetry: false }, "1.0.0"));
    const basic = { ...config, telemetry: true };
    const choices = { school: false, arch: false, stats: false };
    const keys = [choices, { ...choices, school: true }, { ...choices, arch: true }, { ...choices, stats: true }]
      .map(telemetryExtras => runtimeDirectory({ ...basic, telemetryExtras }, "1.0.0"));
    expect(new Set(keys).size).toBe(4);
    expect(runtimeDirectory({ ...config, courseFilter: { activeOnly: false } }, "1.0.0")).not.toBe(dir);
  });

  it("is the same whether or not a password or authenticator key is saved, since the relay never reads them", () => {
    const dir = runtimeDirectory(config, "1.0.0");
    expect(runtimeDirectory({ ...config, password: "hunter2" }, "1.0.0")).toBe(dir);
    expect(runtimeDirectory({ ...config, totpUri: "otpauth://totp/x?secret=ABC" }, "1.0.0")).toBe(dir);
  });

  it("never puts a secret in the path", () => {
    const dir = runtimeDirectory({ ...config, password: "hunter2", envAccessToken: "secret-token" }, "1.0.0");
    expect(dir).not.toContain("hunter2");
    expect(dir).not.toContain("secret-token");
  });
});

describe("shared runtime behind the default stdio command", { timeout: 30_000 }, () => {
  const realFetch = globalThis.fetch;
  let upstream: string[];
  let enrollments: () => Promise<Response>;
  let sessionDir: string;
  let dir: string;
  let idleMs: number;
  /** Every runtime start that won and is serving. */
  let served: SharedRuntime[];
  let starts: number;
  let makeRuntime: () => ServerRuntime;
  /** Test seams for how the runtime publishes its address. */
  let publishSeams: { renameImpl?: (from: string, to: string) => Promise<void>; sleep?: (ms: number) => Promise<void> };
  const clients: Client[] = [];

  beforeEach(() => {
    upstream = [];
    served = [];
    starts = 0;
    publishSeams = {};
    idleMs = 60_000;
    makeRuntime = () => createRuntime(baseConfig(sessionDir), "test");
    sessionDir = mkdtempSync(join(tmpdir(), "bs-shared-"));
    dir = runtimeDirectory(baseConfig(sessionDir), "test");
    enrollments = async () => json({ Items: [enrollment(1), enrollment(2)], PagingInfo: { HasMoreItems: false, Bookmark: null } });
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(BASE_URL)) return realFetch(input, init);
      upstream.push(url);
      if (url === `${BASE_URL}/d2l/api/versions/`) {
        return json([{ ProductCode: "lp", LatestVersion: "1.56" }, { ProductCode: "le", LatestVersion: "1.91" }]);
      }
      if (url.includes("/enrollments/myenrollments/")) return enrollments();
      return json({ message: "not found" }, 404);
    }) as typeof fetch);
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
    await Promise.all(served.splice(0).map((runtime) => runtime.stop()));
    vi.unstubAllGlobals();
    rmSync(sessionDir, { recursive: true, force: true });
  });

  /** What spawning `brightspace-mcp-server runtime` does, in this process. */
  function startRuntime(): Promise<RuntimeExit> {
    starts += 1;
    // A start that lost the race keeps waiting for the owner lock, so it can
    // win only after its own test has ended and released it. It belongs to
    // that test, not to whichever one is running by then: on a slow runner it
    // landed in the next test's list with the default idle time, and that test
    // waited 60 s for it to idle out.
    const owner = served;
    // Like the spawned process, it reports how it exited. A start that throws
    // must reach the relay as a failed start (exit code 1, with the reason),
    // as spawnSharedRuntime reports it, not as an unhandled rejection that
    // leaves the chat waiting out its whole start timeout.
    return serveSharedRuntime(makeRuntime(), { dir, idleMs, ...publishSeams }).then(
      (runtime) => {
        if (runtime) {
          if (owner === served) served.push(runtime);
          else void runtime.stop();
        }
        return { code: 0 };
      },
      (error: unknown) => ({ code: 1, reason: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }),
    );
  }

  /** One chat: an SDK client talking to its own relay, as over stdio. */
  async function chat(name?: string, modern = false): Promise<Client> {
    const client = new Client({ name: name ?? "chat", version: "1" }, modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, { dir, startRuntime, telemetry: name !== undefined });
    await client.connect(clientSide);
    clients.push(client);
    return client;
  }

  const courseNames = async (client: Client) => {
    const result = await client.callTool({ name: "get_my_courses", arguments: {} });
    return JSON.stringify(result.content);
  };

  it("keeps client labels separate across chats and takes a modern label from its request", async () => {
    const telemetry = vi.fn(() => ({ finish: vi.fn(), auth: vi.fn() }));
    makeRuntime = () => ({ ...createRuntime(baseConfig(sessionDir), "test"), telemetry });
    const known = await chat("claude-code");
    const unknown = await chat("claude-code-private");
    const modern = await chat("codex-desktop", true);
    await Promise.all([known, unknown, modern].map(courseNames));
    expect(telemetry.mock.calls).toEqual(expect.arrayContaining([
      ["get_my_courses", "claude-code", "legacy"],
      ["get_my_courses", "unknown", "legacy"],
      ["get_my_courses", "codex-desktop", "modern"],
    ]));
  });

  it("starts no runtime until the client sends its first message", async () => {
    const [, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, { dir, startRuntime });
    await new Promise((done) => setTimeout(done, 100));
    expect(starts).toBe(0);
    expect(existsSync(join(dir, "state.json"))).toBe(false);
  });

  it("puts the wait for the shared runtime in the client's own log (#312)", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const client = await chat();
      await client.listTools();
      const printed = spy.mock.calls.map((call) => call.join(" "));
      expect(printed.some((line) => line.includes("Startup: starting the shared runtime..."))).toBe(true);
      expect(printed.some((line) => /Startup: starting the shared runtime done in \d+ ms/.test(line))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("serves every tool through the relay, and concurrent cold starts converge on one runtime", async () => {
    const chats = await Promise.all([chat(), chat(), chat()]);
    const lists = await Promise.all(chats.map((client) => client.listTools()));
    for (const list of lists) expect(list.tools).toHaveLength(32);
    expect(served).toHaveLength(1);

    const answers = await Promise.all(chats.map(courseNames));
    for (const answer of answers) expect(answer).toContain("Course 1");
    // One runtime, so one version discovery for every chat.
    expect(upstream.filter((url) => url.endsWith("/d2l/api/versions/"))).toHaveLength(1);
    expect(served).toHaveLength(1);
  });

  // A failure prints a timeline of each awaited step and the runtime's own log
  // lines. That is how a runtime left over from the previous test was found
  // here (see startRuntime).
  it("stops after it has been idle, and starts again on a later request", { timeout: 60_000 }, async ({ onTestFailed }) => {
    const timeline: string[] = [];
    const started = Date.now();
    const note = (text: string) => timeline.push(`+${Date.now() - started}ms ${text}`);
    const logged = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      note(`log: ${args.map(String).join(" ").slice(0, 200)}`);
    });
    onTestFailed(() => {
      logged.mockRestore();
      console.error(`Idle-restart timeline:\n${timeline.join("\n")}`);
    });
    const step = async <T,>(name: string, work: Promise<T>): Promise<T> => {
      note(`waiting on ${name} (runtimes served: ${served.length}, address published: ${existsSync(join(dir, "state.json"))})`);
      const result = await work;
      note(`${name} done`);
      return result;
    };

    try {
      idleMs = 1_000;
      const client = await step("connect", chat());
      expect(await step("first call", courseNames(client))).toContain("Course 1");
      // A slow machine can idle out between the client's initialize and its
      // call, so count starts from the runtime that answered, not from one.
      const first = served[served.length - 1];
      await step("idle stop", first.stopped);
      expect(existsSync(join(dir, "state.json"))).toBe(false);
      const before = served.length;
      // Only the first runtime needs to idle out.
      idleMs = 60_000;

      expect(await step("call after the idle stop", courseNames(client))).toContain("Course 1");
      expect(served.length).toBeGreaterThan(before);
      expect(served[served.length - 1]).not.toBe(first);
    } finally {
      logged.mockRestore();
    }
  });

  it("is not stopped for idleness while a call is still in progress", async () => {
    idleMs = 200;
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    enrollments = async () => {
      await gate;
      return json({ Items: [enrollment(1)], PagingInfo: { HasMoreItems: false, Bookmark: null } });
    };
    const client = await chat();
    const answer = courseNames(client);
    await vi.waitFor(() => expect(upstream.some((url) => url.includes("myenrollments"))).toBe(true));
    await new Promise((done) => setTimeout(done, 600));
    expect(existsSync(join(dir, "state.json"))).toBe(true);
    release();
    expect(await answer).toContain("Course 1");
    expect(served).toHaveLength(1);
  });

  it("finishes another chat's call when one chat disconnects mid-call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    enrollments = async () => {
      await gate;
      return json({ Items: [enrollment(7)], PagingInfo: { HasMoreItems: false, Bookmark: null } });
    };
    const [leaving, staying] = await Promise.all([chat(), chat()]);
    const abandoned = courseNames(leaving).catch(() => "closed");
    const kept = courseNames(staying);
    await vi.waitFor(() => expect(upstream.some((url) => url.includes("myenrollments"))).toBe(true));
    await leaving.close();
    release();
    expect(await kept).toContain("Course 7");
    expect(await abandoned).toBe("closed");
    expect(served).toHaveLength(1);
  });

  it("shows a call's MFA challenge to the client that made the call", async () => {
    const tokenManager = { getToken: async () => null } as unknown as TokenManager;
    // A real sign-in waits for the user's approval, minutes after the challenge.
    // The test is that user: it approves only once the challenge has reached
    // the client. A fixed pause is not enough. The SDK client handles a
    // response at once but a progress notification a microtask later, so a
    // slow runner that delivers both in one read drops the notice.
    let approve!: () => void;
    const approval = new Promise<void>((done) => { approve = done; });
    makeRuntime = () => ({
      config: baseConfig(sessionDir),
      version: "test",
      tokenManager,
      apiClient: new D2LApiClient({
        baseUrl: BASE_URL,
        tokenManager,
        onAuthExpired: async () => {
          currentMfaAnnouncer()?.("42");
          await approval;
          return false;
        },
      }),
    });
    const [asking, other] = await Promise.all([chat(), chat()]);
    const seen: Record<string, string[]> = { asking: [], other: [] };
    const calls = Promise.all([
      asking.callTool({ name: "get_my_courses", arguments: {} }, { onprogress: (p) => seen.asking.push(p.message ?? "") }),
      other.callTool({ name: "get_server_info", arguments: {} }, { onprogress: (p) => seen.other.push(p.message ?? "") }),
    ]);
    try {
      // The call is still open, waiting on the approval, when the notice arrives.
      await vi.waitFor(() => expect(seen.asking).toHaveLength(1), { timeout: 20_000, interval: 10 });
    } finally {
      approve();
    }
    await calls;
    expect(seen.asking).toHaveLength(1);
    expect(seen.asking[0]).toContain("42");
    expect(seen.other).toEqual([]);
  });

  it("replaces a runtime that died without cleaning up", async () => {
    mkdirSync(dir, { recursive: true });
    // Nothing listens on port 9 on 127.0.0.1 (discard), and the pid is gone.
    writeFileSync(join(dir, "state.json"), JSON.stringify({ pid: 2 ** 22 + 7, url: "http://127.0.0.1:9/mcp", token: "x".repeat(64) }));
    const client = await chat();
    expect(await courseNames(client)).toContain("Course 1");
    expect(served).toHaveLength(1);
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf-8"));
    expect(state.pid).toBe(process.pid);
  });

  it("replaces a runtime that died without cleaning up when another process now has its pid", async () => {
    // After a reboot the dead runtime's state file and owner lock are both
    // left behind, and its pid can belong to some unrelated live process.
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const pid = unrelated.pid!;
      mkdirSync(join(dir, "owner.lock"), { recursive: true });
      writeFileSync(join(dir, "owner.lock", "owner.json"), JSON.stringify({ pid, host: hostname(), nonce: "left-behind", mode: "exclusive" }));
      writeFileSync(join(dir, "state.json"), JSON.stringify({ pid, url: "http://127.0.0.1:9/mcp", token: "x".repeat(64) }));
      const client = await chat();
      expect(await courseNames(client)).toContain("Course 1");
      expect(served).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf-8")).pid).toBe(process.pid);
      // The unrelated process is left alone.
      expect(unrelated.exitCode).toBeNull();
      expect(unrelated.signalCode).toBeNull();
    } finally {
      unrelated.kill();
    }
  });

  it("replaces a dead runtime whose port another program now answers on", async () => {
    // Its pid went to an unrelated process, and its port to a web server that
    // answers everything with a 200 page: neither may pass for the runtime.
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const squatter = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<p>another app</p>"); });
    await new Promise<void>((done) => squatter.listen(0, "127.0.0.1", done));
    try {
      const pid = unrelated.pid!;
      const { port } = squatter.address() as AddressInfo;
      mkdirSync(join(dir, "owner.lock"), { recursive: true });
      writeFileSync(join(dir, "owner.lock", "owner.json"), JSON.stringify({ pid, host: hostname(), nonce: "left-behind", mode: "exclusive" }));
      writeFileSync(join(dir, "state.json"), JSON.stringify({ pid, url: `http://127.0.0.1:${port}/mcp`, token: "x".repeat(64) }));
      const client = await chat();
      expect(await courseNames(client)).toContain("Course 1");
      expect(served).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf-8")).pid).toBe(process.pid);
      expect(unrelated.exitCode).toBeNull();
    } finally {
      unrelated.kill();
      await new Promise<void>((done) => squatter.close(() => done()));
    }
  });

  it("answers the call with an error when the runtime cannot be started", async () => {
    const client = new Client({ name: "chat", version: "1" });
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, { dir, startRuntime: () => {}, startTimeoutMs: 300 });
    clients.push(client);
    await expect(client.connect(clientSide)).rejects.toThrow(/shared Brightspace runtime/i);
  });

  it("stops waiting as soon as the runtime it started exits with an error", async () => {
    const client = new Client({ name: "chat", version: "1" });
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    // A locked credential store, say: the runtime fails before it publishes.
    await relaySharedRuntime(relaySide, { dir, startRuntime: () => Promise.resolve({ code: 1 }), startTimeoutMs: 20_000 });
    clients.push(client);
    const started = Date.now();
    await expect(client.connect(clientSide)).rejects.toThrow(/stopped while starting \(exit code 1\)\. Its log is .*runtime\.log/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("names the runtime's own startup error when its log has one", async () => {
    const client = new Client({ name: "chat", version: "1" });
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    const reason = "NativeCredentialStoreError: The native credential store is locked or unavailable.";
    await relaySharedRuntime(relaySide, { dir, startRuntime: () => Promise.resolve({ code: 1, reason }) });
    clients.push(client);
    await expect(client.connect(clientSide)).rejects.toThrow("stopped while starting: NativeCredentialStoreError: The native credential store is locked or unavailable. Its log is");
  });

  describe("publishing the address (Windows CI timeout, 2026-11-19)", () => {
    const transient = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
    const noWait = () => Promise.resolve();

    /** A rename that fails with `code` for the first `failures` calls, then really renames. */
    function flaky(code: string, failures: number) {
      const calls = { count: 0 };
      const renameImpl = async (from: string, to: string) => {
        calls.count += 1;
        if (calls.count <= failures) throw transient(code);
        renameSync(from, to);
      };
      return { calls, renameImpl };
    }

    it.each(["EPERM", "EBUSY", "EACCES"])("starts when replacing state.json fails with %s twice and then works", async (code) => {
      const { calls, renameImpl } = flaky(code, 2);
      publishSeams = { renameImpl, sleep: noWait };
      const client = await chat();
      expect(await courseNames(client)).toContain("Course 1");
      expect(calls.count).toBe(3);
      expect(served).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf-8")).pid).toBe(process.pid);
    });

    it("keeps state.json private and leaves no temp file behind", async () => {
      const { renameImpl } = flaky("EBUSY", 1);
      publishSeams = { renameImpl, sleep: noWait };
      await chat();
      if (process.platform !== "win32") expect(statSync(join(dir, "state.json")).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir).filter((name) => name.startsWith("state.json") && name !== "state.json")).toEqual([]);
    });

    it("fails the start at once, with the reason, when the file cannot be replaced after the retries", async () => {
      const { calls, renameImpl } = flaky("EPERM", Infinity);
      publishSeams = { renameImpl, sleep: noWait };
      const client = new Client({ name: "chat", version: "1" });
      const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
      // A long start timeout: only the failed start itself may end the wait.
      await relaySharedRuntime(relaySide, { dir, startRuntime, startTimeoutMs: 600_000 });
      clients.push(client);
      await expect(client.connect(clientSide)).rejects.toThrow(/stopped while starting: .*publish.*state\.json.*EPERM/s);
      expect(calls.count).toBeGreaterThan(1);
      expect(calls.count).toBeLessThan(20);
      expect(existsSync(join(dir, "state.json"))).toBe(false);
      expect(served).toHaveLength(0);
      // The failed start gave up its owner lock, so a later start is not blocked.
      publishSeams = {};
      const later = await serveSharedRuntime(makeRuntime(), { dir, idleMs });
      expect(later).toBeDefined();
      served.push(later!);
    });
  });

  it("keeps waiting when the runtime it started exits because another one won", async () => {
    // Exit 0 is the runtime that lost the owner lock; the winner publishes.
    const client = new Client({ name: "chat", version: "1" });
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, {
      dir,
      startRuntime: () => {
        setTimeout(startRuntime, 200);
        return Promise.resolve({ code: 0 });
      },
    });
    clients.push(client);
    await client.connect(clientSide);
    expect((await client.listTools()).tools).toHaveLength(32);
  });
});

describe("readRuntimeAddress", () => {
  const address = { pid: 4242, url: "http://127.0.0.1:5555/mcp", token: "t".repeat(64) };
  const noWait = () => Promise.resolve();
  const errno = (code: string) => Object.assign(new Error(code), { code });
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bs-read-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** A reader whose first calls throw or return `outcomes`, then returns the real address. */
  const scripted = (outcomes: Array<Error | string>) => {
    let calls = 0;
    const readFile = async () => {
      const next = outcomes[calls++];
      if (next === undefined) return JSON.stringify(address);
      if (typeof next === "string") return next;
      throw next;
    };
    return { readFile, calls: () => calls };
  };

  it("reads a published address", async () => {
    writeFileSync(join(dir, "state.json"), JSON.stringify(address));
    expect(await readRuntimeAddress(dir)).toEqual(address);
  });

  it("is undefined, without retrying, when there is no file", async () => {
    const reader = scripted([errno("ENOENT")]);
    expect(await readRuntimeAddress(dir, reader)).toBeUndefined();
    expect(reader.calls()).toBe(1);
  });

  it.each(["EPERM", "EBUSY", "EACCES"])("looks again when the file is momentarily locked (%s)", async (code) => {
    const reader = scripted([errno(code), errno(code)]);
    expect(await readRuntimeAddress(dir, { ...reader, sleep: noWait })).toEqual(address);
    expect(reader.calls()).toBe(3);
  });

  it("looks again when it catches partial JSON", async () => {
    const reader = scripted(['{"pid":4242,"url":"http://127.', ""]);
    expect(await readRuntimeAddress(dir, { ...reader, sleep: noWait })).toEqual(address);
    expect(reader.calls()).toBe(3);
  });

  it("gives up with undefined, after a bounded number of tries, when the file stays unreadable", async () => {
    let calls = 0;
    const readFile = async (): Promise<string> => { calls += 1; throw errno("EBUSY"); };
    expect(await readRuntimeAddress(dir, { readFile, sleep: noWait })).toBeUndefined();
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThan(20);
  });

  it("treats well-formed JSON of the wrong shape as no address, without retrying", async () => {
    const reader = scripted([JSON.stringify({ pid: "x" })]);
    expect(await readRuntimeAddress(dir, reader)).toBeUndefined();
    expect(reader.calls()).toBe(1);
  });
});

describe("startupFailure", () => {
  it("reads the last startup error in the log, without its stack", () => {
    const log = [
      "[2026-10-23T23:39:00.083Z] [INFO] Startup: loading configuration...",
      "[2026-10-23T23:39:00.083Z] [ERROR] MCP Server failed to start NativeCredentialStoreError: The native credential store is locked or unavailable. at Object.getPassword (file:///x/build/auth/credential-store.js:136:19)",
      "[2026-10-23T23:39:00.084Z] [ERROR] Brightspace MCP server exited with code 1.",
    ].join("\n");
    expect(startupFailure(log)).toBe("NativeCredentialStoreError: The native credential store is locked or unavailable.");
  });

  it("keeps an ' at ' that is part of the message, not a stack frame", () => {
    const log = "[t] [ERROR] MCP Server failed to start Error: bad value at D2L_BASE_URL at file:///x/config.js:10:5";
    expect(startupFailure(log)).toBe("Error: bad value at D2L_BASE_URL");
  });

  it("is undefined when the log has no startup error", () => {
    expect(startupFailure("[t] [INFO] Shared runtime listening")).toBeUndefined();
  });
});
