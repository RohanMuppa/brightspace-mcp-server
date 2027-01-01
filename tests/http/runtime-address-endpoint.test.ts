import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/server";
import * as addressModule from "../../src/runtime-address.js";
import * as lockModule from "../../src/auth/auth-lock.js";
import type { RuntimeAddress } from "../../src/runtime-address.js";
import { relaySharedRuntime } from "../../src/runtime-relay.js";
import { answers, serveSharedRuntime } from "../../src/shared-runtime.js";

vi.mock("../../src/runtime-address.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/runtime-address.js")>(),
  readRuntimeAddress: vi.fn(),
}));
vi.mock("../../src/auth/auth-lock.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/auth/auth-lock.js")>(),
  acquireProcessLock: vi.fn(),
}));

const good: RuntimeAddress = { pid: 4242, url: "http://127.0.0.1:5555/mcp", token: "fictional-runtime-a" };
const bad: RuntimeAddress = { pid: 4343, url: "not a published runtime endpoint", token: "fictional-runtime-b" };
const readAddress = vi.mocked(addressModule.readRuntimeAddress);
const acquireLock = vi.mocked(lockModule.acquireProcessLock);
const request: JSONRPCMessage = { jsonrpc: "2.0", id: 42, method: "tools/list" };
const response: JSONRPCMessage = { jsonrpc: "2.0", id: 42, result: { tools: [] } };

describe("published local runtime endpoints", () => {
  beforeEach(() => { readAddress.mockReset(); acquireLock.mockReset(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    ["unreadable", bad.url],
    ["nonloopback host", "http://runtime.invalid:5555/mcp"],
    ["noncanonical host spelling", "http://localhost:5555/mcp"],
    ["zero port", "http://127.0.0.1:0/mcp"],
    ["out of range port", "http://127.0.0.1:65536/mcp"],
    ["different path", "http://127.0.0.1:5555/other"],
    ["unexpected query", "http://127.0.0.1:5555/mcp?fixture=1"],
    ["trailing newline", good.url + "\n"],
  ] as const)("does not probe a %s endpoint", async (_name, url) => {
    const fetchStub = vi.fn(async () => new Response(null, { status: 405 }));
    vi.stubGlobal("fetch", fetchStub);
    const alive = await answers({ ...bad, url });
    expect(JSON.stringify([alive, fetchStub.mock.calls.length])).toBe("[false,0]");
  });

  it.each([
    [1, "http://127.0.0.1:1/mcp"],
    [5555, good.url],
    [65535, "http://127.0.0.1:65535/mcp"],
  ] as const)("retains the exact published loopback probe for port %s", async (_port, url) => {
    const fetchStub = vi.fn(async (_input: string, _init: RequestInit) => new Response(null, { status: 405 }));
    vi.stubGlobal("fetch", fetchStub);
    expect(await answers({ ...good, url })).toBe(true);
    expect(fetchStub).toHaveBeenCalledOnce();
    const [input, init] = fetchStub.mock.calls[0];
    expect(input).toBe(url);
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + good.token);
    expect(init.method).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps the raw published PID and token for cleanup even with an unreadable URL", async () => {
    const raw = await vi.importActual<typeof import("../../src/runtime-address.js")>("../../src/runtime-address.js");
    const readFile = vi.fn(async () => JSON.stringify(bad));
    const sleep = vi.fn(async () => {});
    expect(await raw.readRuntimeAddress("fictional-directory", { readFile, sleep })).toEqual(bad);
    expect(readFile).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  async function reclaimDecision(address: RuntimeAddress | undefined) {
    readAddress.mockResolvedValueOnce(address);
    const fetchStub = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchStub);
    const stop = new Error("Stop at the fictional lock boundary");
    let decision: boolean[] | undefined;
    acquireLock.mockImplementation(async (_file, options) => {
      expect(options?.mode).toBe("exclusive");
      expect(options?.abandoned).toBeTypeOf("function");
      decision = [options!.abandoned!(address?.pid ?? good.pid), options!.abandoned!(9999)];
      throw stop;
    });
    await expect(serveSharedRuntime({} as never, { dir: "fictional-directory", idleMs: 1000 })).rejects.toBe(stop);
    expect(acquireLock).toHaveBeenCalledOnce();
    return JSON.stringify([fetchStub.mock.calls.length, decision]);
  }

  it("does not infer a live PID is abandoned from an unreadable endpoint", async () => {
    expect(await reclaimDecision(bad)).toBe("[0,[false,false]]");
  });

  it("retains the stale owner override for a canonical endpoint that did not answer as a runtime", async () => {
    expect(await reclaimDecision(good)).toBe("[1,[true,false]]");
  });

  it("retains the default no-address owner check without a stale PID override", async () => {
    expect(await reclaimDecision(undefined)).toBe("[0,[false,false]]");
  });

  it("does not acquire an owner lock when the canonical published runtime answers", async () => {
    readAddress.mockResolvedValueOnce(good);
    const fetchStub = vi.fn(async () => new Response(null, { status: 405 }));
    vi.stubGlobal("fetch", fetchStub);
    expect(await serveSharedRuntime({} as never, { dir: "fictional-directory", idleMs: 1000 })).toBeUndefined();
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(acquireLock).not.toHaveBeenCalled();
  });

  async function relay(sequence: Array<RuntimeAddress | undefined>) {
    let reads = 0, starts = 0;
    const trace: string[] = [];
    readAddress.mockImplementation(async () => {
      if (reads >= sequence.length) throw new Error("Unexpected synthetic publication lookup");
      return sequence[reads++];
    });
    const fetchStub = vi.fn(async (input: string, init: RequestInit) => {
      const endpoint = input === good.url ? good : input === bad.url ? bad : undefined;
      expect(endpoint).toBeDefined();
      const label = endpoint === good ? "canonical" : "unreadable";
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + endpoint!.token);
      if (init.method === "POST") {
        trace.push("post:" + label);
        expect(init.body).toBe(JSON.stringify(request));
        expect(new Headers(init.headers).get("Accept")).toBe("application/json, text/event-stream");
        return new Response(JSON.stringify(response), { headers: { "Content-Type": "application/json" } });
      }
      trace.push("probe:" + label);
      expect(init.method).toBeUndefined();
      return new Response(null, { status: 405 });
    });
    vi.stubGlobal("fetch", fetchStub);
    let received!: (message: JSONRPCMessage) => void;
    const reply = new Promise<JSONRPCMessage>((resolve) => { received = resolve; });
    const transport = {
      start: async () => {},
      close: async () => {},
      send: vi.fn(async (message: JSONRPCMessage) => { received(message); }),
    } as unknown as Transport;
    await relaySharedRuntime(transport, {
      dir: "fictional-directory",
      startRuntime: () => { starts += 1; trace.push("start"); },
      startTimeoutMs: 1000,
      watch: { everyMs: 60_000, answerWithinMs: 500, misses: 1 },
    });
    try {
      transport.onmessage?.(request);
      expect(await reply).toEqual(response);
      expect(transport.send).toHaveBeenCalledOnce();
      return JSON.stringify({ reads, starts, trace });
    } finally {
      transport.onclose?.();
      // Allow the completed forward to settle and disarm its synthetic watch.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  it("does not probe or relay to an unreadable initial publication", async () => {
    expect(await relay([bad, good])).toBe('{"reads":2,"starts":1,"trace":["start","post:canonical"]}');
  });

  it("waits for a canonical endpoint when a new publication is unreadable", async () => {
    expect(await relay([undefined, bad, good])).toBe('{"reads":3,"starts":1,"trace":["start","post:canonical"]}');
  });

  it("retains the normal probe and POST to a canonical initial publication", async () => {
    expect(await relay([good])).toBe('{"reads":1,"starts":0,"trace":["probe:canonical","post:canonical"]}');
  });
});
