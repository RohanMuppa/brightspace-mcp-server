import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { JSONRPCMessage } from "@modelcontextprotocol/server";
import { publishRuntimeAddress, STATE_FILE } from "../../src/runtime-address.js";
import { relaySharedRuntime, type RelayOptions } from "../../src/runtime-relay.js";

/**
 * A runtime whose process is suspended, or whose event loop is blocked, still
 * has its port open: the system accepts the connection and nothing ever
 * answers. The relay waits without a limit for a long download, so it has to
 * tell the two apart, or every call of every chat hangs until the student
 * restarts the app.
 */

// Long enough that a slow CI machine's first request is not taken for silence.
const WATCH = { everyMs: 20, answerWithinMs: 600, misses: 2 };
const CALL: JSONRPCMessage = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
const ANSWER = { jsonrpc: "2.0", id: 1, result: { tools: [] } };

describe("a runtime that stops answering", { timeout: 30_000 }, () => {
  let dir: string;
  let errors: string[];
  const servers: Server[] = [];
  const closers: Array<() => Promise<void>> = [];

  beforeEach(() => {
    errors = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
    dir = join(mkdtempSync(join(tmpdir(), "bs-frozen-")), "runtime");
    mkdirSync(dir);
  });

  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    })));
    vi.restoreAllMocks();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  /** Publish a runtime that handles every request with `handle`. */
  async function publish(token: string, handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<void> {
    const server = createServer(handle);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await publishRuntimeAddress(join(dir, STATE_FILE), { pid: process.pid, url: `http://127.0.0.1:${port}/mcp`, token });
  }

  const answers = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(ANSWER));
  };

  async function chat(startRuntime: RelayOptions["startRuntime"]): Promise<{ send: (message: JSONRPCMessage) => Promise<void>; received: JSONRPCMessage[] }> {
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    const received: JSONRPCMessage[] = [];
    clientSide.onmessage = (message) => { received.push(message as JSONRPCMessage); };
    await relaySharedRuntime(relaySide, { dir, startRuntime, watch: WATCH });
    await clientSide.start();
    closers.push(() => clientSide.close());
    return { send: (message) => clientSide.send(message), received };
  }

  /** A runtime that serves its first check, then freezes once `onPost` has seen a call. */
  const freezesOn = (onPost: (res: ServerResponse) => void) => {
    let frozen = false;
    return (req: IncomingMessage, res: ServerResponse) => {
      if (frozen) return;
      if (req.method !== "POST") { res.writeHead(405).end(); return; }
      frozen = true;
      onPost(res);
    };
  };

  it("is replaced by a fresh one, which answers the call that was waiting", async () => {
    await publish("frozen", freezesOn(() => {}));
    const startRuntime = vi.fn(() => { void publish("fresh", answers); });
    const { send, received } = await chat(startRuntime);
    await send(CALL);
    await vi.waitFor(() => expect(received).toEqual([ANSWER]), { timeout: 10_000 });
    expect(startRuntime).toHaveBeenCalledTimes(1);
    expect(errors.some((line) => /did not answer \(it stopped answering\)/.test(line))).toBe(true);
  });

  it("is not sent a new chat's first call, which would outlast the app's patience", async () => {
    let posts = 0;
    await publish("frozen", (req) => { if (req.method === "POST") posts++; });
    const startRuntime = vi.fn(() => { void publish("fresh", answers); });
    const { send, received } = await chat(startRuntime);
    await send(CALL);
    await vi.waitFor(() => expect(received).toEqual([ANSWER]), { timeout: 10_000 });
    expect(posts).toBe(0);
    expect(startRuntime).toHaveBeenCalledTimes(1);
  });

  it("ends a call it froze halfway through answering, and the next call gets a fresh one", async () => {
    await publish("frozen", freezesOn((res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" }).write(": started\n\n");
    }));
    const startRuntime = vi.fn(() => { void publish("fresh", answers); });
    const { send, received } = await chat(startRuntime);
    await send(CALL);
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 10_000 });
    expect(received[0]).toMatchObject({ id: 1, error: { message: expect.stringContaining("it stopped answering. Call again") } });
    // The call may have done something already, so it is not sent a second time.
    expect(startRuntime).not.toHaveBeenCalled();

    await send(CALL);
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 10_000 });
    expect(received[1]).toEqual(ANSWER);
    expect(startRuntime).toHaveBeenCalledTimes(1);
  });

  it("is used after all when it answers again before a fresh one could take its place", async () => {
    let awake = false;
    await publish("slow", (req, res) => { if (awake) answers(req, res); });
    // What a runtime does when it finds the old one alive: it exits with 0.
    const { send, received } = await chat(async () => { awake = true; return { code: 0 }; });
    await send(CALL);
    await vi.waitFor(() => expect(received).toEqual([ANSWER]), { timeout: 10_000 });
  });

  it("is left alone while it answers the checks, however long the call takes", async () => {
    let checks = 0;
    await publish("busy", (req, res) => {
      if (req.method !== "POST") { checks++; res.writeHead(405).end(); return; }
      setTimeout(() => answers(req, res), 800);
    });
    const startRuntime = vi.fn();
    const { send, received } = await chat(startRuntime);
    await send(CALL);
    await vi.waitFor(() => expect(received).toEqual([ANSWER]), { timeout: 10_000 });
    expect(checks).toBeGreaterThan(WATCH.misses);
    expect(startRuntime).not.toHaveBeenCalled();
    const after = checks;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(checks - after).toBeLessThanOrEqual(1);
  });

  it("is not taken for frozen when it refuses new connections but still owes an answer", async () => {
    let owed: (() => void) | undefined;
    await publish("closing", (req, res) => {
      if (req.method === "POST") owed = () => answers(req, res);
      else answers(req, res);
    });
    const { send, received } = await chat(vi.fn());
    await send(CALL);
    await vi.waitFor(() => expect(owed).toBeDefined());
    servers[0].close();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(received).toEqual([]);
    owed!();
    await vi.waitFor(() => expect(received).toEqual([ANSWER]), { timeout: 10_000 });
  });
});
