import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";

import { D2LApiClient } from "../../src/api/client.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { runtimeDirectory, serveSharedRuntime, type SharedRuntime } from "../../src/shared-runtime.js";
import { relaySharedRuntime } from "../../src/runtime-relay.js";
import { currentApprovalPrompt } from "../../src/tools/mfa-relay.js";
import { signInWithApprovalPrompt } from "../../src/tools/mfa-prompt.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * A chat on 2026-07-28 through the stdio relay to the shared runtime. The relay
 * forwards each request as the client sent it (a modern client may never send
 * an initialize), says what the client can show from that request's own
 * `_meta`, and the runtime serves it. A fake sign-in stands in for the browser.
 */
const header = "x-brightspace-client-elicitation";
const config = (sessionDir: string): AppConfig => ({
  baseUrl: "https://fake-brightspace.test",
  sessionDir,
  tokenTtl: 3600,
  headless: true,
  courseFilter: { activeOnly: true },
});

describe("2026-07-28 through the relay", { timeout: 30_000 }, () => {
  const realFetch = globalThis.fetch;
  let sessionDir: string;
  let dir: string;
  let served: SharedRuntime[];
  let outcomes: string[];
  let release: Array<() => void>;
  /** Every POST the relay sent the runtime: its headers and its body as text. */
  let posted: Array<{ headers: Record<string, string>; body: string }>;
  const clients: Client[] = [];

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (!target.startsWith("https://fake-brightspace.test")) {
        if (init?.method === "POST") posted.push({ headers: { ...(init.headers as Record<string, string>) }, body: String(init.body) });
        return realFetch(input, init);
      }
      return new Response(JSON.stringify([{ ProductCode: "lp", LatestVersion: "1.56" }, { ProductCode: "le", LatestVersion: "1.91" }]), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch);
    sessionDir = mkdtempSync(join(tmpdir(), "bs-modern-relay-"));
    dir = runtimeDirectory(config(sessionDir), "test");
    served = [];
    outcomes = [];
    release = [];
    posted = [];
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
    await Promise.all(served.splice(0).map((runtime) => runtime.stop()));
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(sessionDir, { recursive: true, force: true });
  });

  function startRuntime(): void {
    const tokenManager = { getToken: async () => null } as unknown as TokenManager;
    const apiClient = new D2LApiClient({
      baseUrl: config(sessionDir).baseUrl,
      tokenManager,
      onAuthExpired: async () => {
        const prompt = currentApprovalPrompt();
        const resumed = prompt?.roundTrip?.resume;
        try {
          await signInWithApprovalPrompt(
            () => Promise.reject(new AuthProcessError("mfaPending", "enter 57", "57")),
            currentApprovalPrompt(),
            () => new Promise<boolean>((resolve) => release.push(() => resolve(true))),
            // Each call is the retry of one already told this number: only a retry is prompted.
            () => new AuthProcessError("mfaPending", "enter 57", "57"),
          );
          outcomes.push("signed in");
        } catch {
          outcomes.push(resumed || !prompt ? "answered with the number" : "stopped to ask");
        }
        return false;
      },
    });
    void serveSharedRuntime({ config: config(sessionDir), version: "test", tokenManager, apiClient }, { dir, idleMs: 60_000 }).then((shared) => {
      if (shared) served.push(shared);
    });
  }

  async function modernChat(capabilities: Record<string, unknown>, action?: "accept" | "decline") {
    const client = new Client({ name: "chat", version: "1" }, { capabilities, versionNegotiation: { mode: { pin: "2026-07-28" } } });
    const asked: string[] = [];
    if (action) {
      client.setRequestHandler("elicitation/create", async (request) => {
        asked.push(request.params.message);
        return { action };
      });
    }
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, { dir, startRuntime });
    await client.connect(clientSide);
    clients.push(client);
    return { client, asked };
  }

  const call = (client: Client) => client.callTool({ name: "get_my_courses", arguments: {} });

  it("serves a client that never sends an initialize: discover, the listing and a call", async () => {
    const { client } = await modernChat({});
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect((await client.listTools()).tools).toHaveLength(32);
    const info = await client.callTool({ name: "get_server_info", arguments: {} });
    expect(JSON.stringify(info.content)).toContain("version");
    expect(posted.map((p) => (JSON.parse(p.body) as { method?: string }).method)).not.toContain("initialize");
  });

  it("forwards a modern request's body exactly as the client sent it", async () => {
    const { client } = await modernChat({ elicitation: { form: {} } });
    await client.listTools();
    const sent = posted.map((p) => JSON.parse(p.body) as { method: string; params?: { _meta?: Record<string, unknown> } });
    const list = sent.find((message) => message.method === "tools/list")!;
    expect(Object.keys(list.params!._meta!).sort()).toEqual([CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY].sort());
    expect(list.params!._meta![CLIENT_CAPABILITIES_META_KEY]).toEqual({ elicitation: { form: {} } });
  });

  it("adds the headers 2026-07-28's HTTP binding asks for, read from the body and nothing else", async () => {
    const { client } = await modernChat({});
    await client.listTools();
    await client.callTool({ name: "get_server_info", arguments: {} });
    const headersOf = (method: string) => posted.find((p) => (JSON.parse(p.body) as { method?: string }).method === method)!.headers;
    expect(headersOf("tools/list")).toMatchObject({ "mcp-method": "tools/list", "mcp-protocol-version": "2026-07-28" });
    expect(headersOf("tools/list")["mcp-name"]).toBeUndefined();
    expect(headersOf("tools/call")).toMatchObject({ "mcp-method": "tools/call", "mcp-name": "get_server_info" });
  });

  it("says what a modern request's client can show from that request, not from an earlier initialize", async () => {
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, { dir, startRuntime });
    const received: JSONRPCMessage[] = [];
    clientSide.onmessage = (message) => received.push(message);
    await clientSide.start();
    const meta = (capabilities: Record<string, unknown>) => ({
      [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      [CLIENT_INFO_META_KEY]: { name: "raw", version: "1" },
      [CLIENT_CAPABILITIES_META_KEY]: capabilities,
    });
    // An initialize that declares elicitation, then modern requests that do and do not.
    await clientSide.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { elicitation: {} }, clientInfo: { name: "raw", version: "1" } } });
    await clientSide.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta({}) } });
    await clientSide.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: meta({ elicitation: { url: {} } }) } });
    await clientSide.send({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { _meta: meta({ elicitation: {} }) } });
    await vi.waitFor(() => expect(received.filter((m) => "id" in m && [1, 2, 3, 4].includes(m.id as number))).toHaveLength(4), { timeout: 10_000 });
    const headerFor = (id: number) => posted.find((p) => (JSON.parse(p.body) as { id?: number }).id === id)!.headers[header];
    expect(headerFor(1)).toBe('{"form":{}}');
    expect(headerFor(2)).toBeUndefined();
    expect(headerFor(3)).toBe('{"url":{}}');
    expect(headerFor(4)).toBe('{"form":{}}');
    await clientSide.close();
  });

  it("shows the number in a modern chat that declared elicitation, and finishes the call once the user approves", async () => {
    const { client, asked } = await modernChat({ elicitation: {} }, "accept");
    const pending = call(client);
    await vi.waitFor(() => expect(asked).toEqual(["Open Microsoft Authenticator or Duo Mobile and enter 57, then accept this prompt to continue."]), { timeout: 10_000 });
    await vi.waitFor(() => { release.splice(0).forEach((done) => done()); expect(outcomes).toEqual(["stopped to ask", "signed in"]); }, { timeout: 10_000 });
    await pending;
  });

  it("answers a modern chat that declined with the number, as a chat with no prompt gets it", async () => {
    const { client, asked } = await modernChat({ elicitation: { form: {} } }, "decline");
    await call(client);
    expect(asked).toHaveLength(1);
    expect(outcomes).toEqual(["stopped to ask", "answered with the number"]);
  });

  it("does not ask a modern chat that declared nothing", async () => {
    const { client } = await modernChat({});
    await call(client);
    expect(outcomes).toEqual(["answered with the number"]);
  });

  describe("what the relay sends for messages that are not 2026-07-28 requests", () => {
    /** The relay over a raw transport: send any message, see every answer and every POST. */
    async function raw() {
      let starts = 0;
      const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
      await relaySharedRuntime(relaySide, { dir, startRuntime: () => { starts += 1; return startRuntime(); } });
      const received: JSONRPCMessage[] = [];
      clientSide.onmessage = (message) => received.push(message);
      await clientSide.start();
      const postFor = (match: (body: any) => boolean) => posted.find((p) => match(JSON.parse(p.body)));
      return { clientSide, received, postFor, starts: () => starts };
    }
    const meta = (extra: Record<string, unknown>) => ({ [CLIENT_INFO_META_KEY]: { name: "raw", version: "1" }, ...extra });
    const standard = ["mcp-method", "mcp-protocol-version", "mcp-name"];

    it("adds no 2026-07-28 header to a notification or to a client's response, and forwards both as sent", async () => {
      const { clientSide, received, postFor } = await raw();
      // A first request so a runtime is running, then a notification and a response to a question of the server's.
      await clientSide.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
      await vi.waitFor(() => expect(received.some((m) => "id" in m && m.id === 1)).toBe(true), { timeout: 10_000 });
      const cancelled = { jsonrpc: "2.0" as const, method: "notifications/cancelled", params: { requestId: 99 } };
      const answer = { jsonrpc: "2.0" as const, id: "bs-unknown", result: { action: "accept" } };
      await clientSide.send(cancelled);
      await clientSide.send(answer);
      await vi.waitFor(() => expect(postFor((b) => b.id === "bs-unknown")).toBeDefined(), { timeout: 10_000 });
      const sentNotification = postFor((b) => b.method === "notifications/cancelled")!;
      const sentAnswer = postFor((b) => b.id === "bs-unknown")!;
      for (const sent of [sentNotification, sentAnswer]) {
        for (const name of standard) expect(sent.headers[name]).toBeUndefined();
      }
      expect(JSON.parse(sentNotification.body)).toEqual(cancelled);
      expect(JSON.parse(sentAnswer.body)).toEqual(answer);
      await clientSide.close();
    });

    it("sends the method but no version header for a request that carries capabilities and no version key", async () => {
      const { clientSide, received, postFor } = await raw();
      await clientSide.send({ jsonrpc: "2.0", id: 7, method: "tools/list", params: { _meta: meta({ [CLIENT_CAPABILITIES_META_KEY]: {} }) } });
      await vi.waitFor(() => expect(received.some((m) => "id" in m && m.id === 7)).toBe(true), { timeout: 10_000 });
      const sent = postFor((b) => b.id === 7)!;
      expect(sent.headers["mcp-method"]).toBe("tools/list");
      expect(sent.headers["mcp-protocol-version"]).toBeUndefined();
      await clientSide.close();
    });

    it.each([
      ["a control character in the version", { version: "2026-07-28\r\nX-Evil: 1", method: "tools/list" }],
      ["a space in the version", { version: "2026 07 28", method: "tools/list" }],
      ["a non-ASCII character in the version", { version: "2026-07-28\u00e9", method: "tools/list" }],
      ["a control character in the method", { version: "2026-07-28", method: "tools/list\u0000" }],
    ])("leaves off a header that fetch could not carry (%s), answers, and does not respawn the runtime", async (_name, bad) => {
      const { clientSide, received, postFor, starts } = await raw();
      await clientSide.send({
        jsonrpc: "2.0",
        id: 8,
        method: bad.method,
        params: { _meta: meta({ [PROTOCOL_VERSION_META_KEY]: bad.version, [CLIENT_CAPABILITIES_META_KEY]: {} }) },
      });
      await vi.waitFor(() => expect(received.some((m) => "id" in m && m.id === 8)).toBe(true), { timeout: 10_000 });
      const sent = postFor((b) => b.id === 8)!;
      // Nothing malformed went into a header; the one that was fine did.
      for (const value of Object.values(sent.headers)) expect(String(value)).toMatch(/^[\x20-\x7e]*$/);
      if (bad.version !== "2026-07-28") expect(sent.headers["mcp-protocol-version"]).toBeUndefined();
      if (bad.method === "tools/list") expect(sent.headers["mcp-method"]).toBe("tools/list");
      else expect(sent.headers["mcp-method"]).toBeUndefined();
      // The runtime answered (with its own error) and was started once, for the first request only.
      const answer = received.find((m) => "id" in m && m.id === 8) as { error?: { message: string } };
      expect(answer.error).toBeDefined();
      expect(answer.error!.message).not.toMatch(/did not start|stopped while starting/);
      expect(starts()).toBe(1);
      // And the same runtime still serves the next, good, request.
      await clientSide.send({ jsonrpc: "2.0", id: 9, method: "tools/list", params: { _meta: meta({ [PROTOCOL_VERSION_META_KEY]: "2026-07-28", [CLIENT_CAPABILITIES_META_KEY]: {} }) } });
      await vi.waitFor(() => expect(received.some((m) => "id" in m && m.id === 9 && "result" in m)).toBe(true), { timeout: 10_000 });
      expect(starts()).toBe(1);
      await clientSide.close();
    });
  });
});
