import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";

import { D2LApiClient } from "../../src/api/client.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { runtimeDirectory, serveSharedRuntime, type SharedRuntime } from "../../src/shared-runtime.js";
import { relaySharedRuntime } from "../../src/runtime-relay.js";
import { currentApprovalPrompt } from "../../src/tools/mfa-relay.js";
import { signInWithApprovalPrompt } from "../../src/tools/mfa-prompt.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * The default install: a chat's stdio goes through the relay to the shared
 * runtime. The relay carries the client's elicitation capability (the runtime
 * never sees initialize) and the client's answer to the prompt comes back as
 * a POST of its own. A fake sign-in stands in for the browser.
 */
const config = (sessionDir: string): AppConfig => ({
  baseUrl: "https://fake-brightspace.test",
  sessionDir,
  tokenTtl: 3600,
  headless: true,
  courseFilter: { activeOnly: true },
});

describe("sign-in approval prompt through the relay", { timeout: 30_000 }, () => {
  const realFetch = globalThis.fetch;
  let sessionDir: string;
  let dir: string;
  let served: SharedRuntime[];
  let outcomes: string[];
  let release: Array<() => void>;
  /** The headers of every POST the relay sent the runtime. */
  let posted: Array<Record<string, string>>;
  const clients: Client[] = [];

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (!target.startsWith("https://fake-brightspace.test")) {
        if (init?.method === "POST") posted.push({ ...(init.headers as Record<string, string>) });
        return realFetch(input, init);
      }
      return new Response(JSON.stringify([{ ProductCode: "lp", LatestVersion: "1.56" }, { ProductCode: "le", LatestVersion: "1.91" }]), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch);
    sessionDir = mkdtempSync(join(tmpdir(), "bs-prompt-"));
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
          outcomes.push("answered with the number");
        }
        return false;
      },
    });
    void serveSharedRuntime({ config: config(sessionDir), version: "test", tokenManager, apiClient }, { dir, idleMs: 60_000 }).then((shared) => {
      if (shared) served.push(shared);
    });
  }

  async function chat(capabilities: Record<string, unknown>, action?: "accept" | "decline" | "error") {
    const client = new Client({ name: "chat", version: "1" }, { capabilities });
    const asked: string[] = [];
    if (action) {
      client.setRequestHandler("elicitation/create", async (request) => {
        asked.push(request.params.message);
        // "error": the client answers the question with a JSON-RPC error.
        if (action === "error") throw new Error("no dialog available");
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

  it("shows the number in a chat that declared elicitation, and finishes the call once the user approves", async () => {
    const { client, asked } = await chat({ elicitation: {} }, "accept");
    const pending = call(client);
    await vi.waitFor(() => expect(asked).toEqual(["Open Microsoft Authenticator or Duo Mobile and enter 57, then accept this prompt to continue."]), { timeout: 10_000 });
    await vi.waitFor(() => { release.splice(0).forEach((done) => done()); expect(outcomes).toEqual(["signed in"]); }, { timeout: 10_000 });
    await pending;
  });

  it("falls back to the number in the answer when the user declines", async () => {
    const { client, asked } = await chat({ elicitation: { form: {} } }, "decline");
    await call(client);
    expect(asked).toHaveLength(1);
    expect(outcomes).toEqual(["answered with the number"]);
  });

  it("falls back to the number in the answer when the client answers the question with a JSON-RPC error", async () => {
    const { client, asked } = await chat({ elicitation: {} }, "error");
    await call(client);
    expect(asked).toHaveLength(1);
    expect(outcomes).toEqual(["answered with the number"]);
  });

  it("sends the capability header only when the client declared one, and says form mode for an empty object", async () => {
    const header = "x-brightspace-client-elicitation";
    const none = await chat({});
    await call(none.client);
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.every((headers) => !(header in headers))).toBe(true);

    posted.length = 0;
    const empty = await chat({ elicitation: {} }, "decline");
    await call(empty.client);
    expect(posted.some((headers) => headers[header] === '{"form":{}}')).toBe(true);
  });

  it("forwards an initialize that has no capabilities at all, with no header and the bytes unchanged", async () => {
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, { dir, startRuntime });
    const replies: unknown[] = [];
    clientSide.onmessage = (message) => { replies.push(message); };
    await clientSide.start();
    await clientSide.send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", clientInfo: { name: "bare", version: "1" } },
    } as never);
    await vi.waitFor(() => expect(replies).toHaveLength(1), { timeout: 10_000 });
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.every((headers) => !("x-brightspace-client-elicitation" in headers))).toBe(true);
    await clientSide.close();
  });

  it("never prompts a chat that did not declare elicitation", async () => {
    const { client, asked } = await chat({});
    await call(client);
    expect(asked).toEqual([]);
    expect(outcomes).toEqual(["answered with the number"]);
  });

  it("never prompts a chat that declared URL mode only", async () => {
    const { client, asked } = await chat({ elicitation: { url: {} } }, "accept");
    await call(client);
    expect(asked).toEqual([]);
    expect(outcomes).toEqual(["answered with the number"]);
  });
});
