import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Counts the servers the HTTP server builds, which is one per request that is a request.
vi.mock("../../src/server.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server.js")>();
  return { ...actual, createMcpServer: vi.fn(actual.createMcpServer) };
});
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../../src/server.js";
import { D2LApiClient } from "../../src/api/client.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { startHttpServer, type RunningHttpServer } from "../../src/http-server.js";
import { CLIENT_ELICITATION_HEADER } from "../../src/shared-runtime.js";
import { currentApprovalPrompt } from "../../src/tools/mfa-relay.js";
import { signInWithApprovalPrompt } from "../../src/tools/mfa-prompt.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * The approval prompt over the shared server, the way a chat reaches it: one
 * stateless server per POST, the client's capability carried by a header (the
 * relay's job), and the client's answer arriving as a POST of its own. Real
 * SDK clients and a real listener; the sign-in itself is a fake.
 */

const TOKEN = "t".repeat(48);
const config: AppConfig = {
  baseUrl: "https://fake-brightspace.test",
  sessionDir: "unused-session-dir",
  tokenTtl: 3600,
  headless: true,
  courseFilter: { activeOnly: true },
};

type Action = "accept" | "decline" | "cancel";

describe("sign-in approval prompt over the shared HTTP server", { timeout: 30_000 }, () => {
  let running: RunningHttpServer | undefined;
  const clients: Client[] = [];

  const realFetch = globalThis.fetch;

  beforeEach(() => {
    // Only API version discovery is reached; the fake sign-in never gets a token.
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (!target.startsWith(config.baseUrl)) return realFetch(input, init);
      return new Response(JSON.stringify([{ ProductCode: "lp", LatestVersion: "1.56" }, { ProductCode: "le", LatestVersion: "1.91" }]), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
    await running?.close();
    running = undefined;
  });

  /**
   * A runtime whose sign-in stops on an approval number (one per call, taken
   * from `numbers`) and whose wait on that sign-in finishes when `approve()` is
   * called. `outcomes` records how each call's sign-in ended.
   */
  async function listen(numbers: string[]) {
    const outcomes: string[] = [];
    const releases: Array<() => void> = [];
    const tokenManager = { getToken: async () => null } as unknown as TokenManager;
    const apiClient = new D2LApiClient({
      baseUrl: config.baseUrl,
      tokenManager,
      onAuthExpired: async () => {
        const number = numbers.shift();
        try {
          await signInWithApprovalPrompt(
            () => Promise.reject(new AuthProcessError("mfaPending", `enter ${number}`, number)),
            currentApprovalPrompt(),
            () => new Promise<boolean>((resolve) => releases.push(() => resolve(true))),
            // Each call is the retry of one already told this number: only a retry is prompted.
            () => new AuthProcessError("mfaPending", `enter ${number}`, number),
          );
          outcomes.push(`signed in ${number}`);
        } catch (error) {
          outcomes.push((error as Error).message.includes(`enter ${number}`) ? `answered ${number}` : `answered ${number} with something else`);
        }
        return false;
      },
    });
    running = await startHttpServer({ runtime: { config, version: "test", tokenManager, apiClient }, token: TOKEN, port: 0 });
    return { url: running.url, outcomes, approve: () => releases.splice(0).forEach((release) => release()) };
  }

  async function connect(url: string, declare: Record<string, unknown> | undefined, answer?: (message: string) => Action | Promise<Action>) {
    const client = new Client({ name: "chat", version: "1" }, { capabilities: declare ? { elicitation: declare } : {} });
    const asked: string[] = [];
    if (answer) {
      client.setRequestHandler("elicitation/create", async (request) => {
        asked.push(request.params.message);
        return { action: await answer(request.params.message) };
      });
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` };
    // What the relay adds from the client's initialize.
    if (declare) headers[CLIENT_ELICITATION_HEADER] = JSON.stringify(Object.keys(declare).length ? declare : { form: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    clients.push(client);
    return { client, asked };
  }

  // Different arguments, so the API client does not fold two calls into one request.
  const courses = (client: Client, activeOnly = true) => client.callTool({ name: "get_my_courses", arguments: { activeOnly } });
  const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5)); };

  it("shows the number in the chat, and finishes the call when the user accepts and approves", async () => {
    const { url, outcomes, approve } = await listen(["57"]);
    const { client, asked } = await connect(url, { form: {} }, () => "accept");

    const call = courses(client);
    await until(() => asked.length > 0);
    expect(asked).toEqual(["Open Microsoft Authenticator or Duo Mobile and enter 57, then accept this prompt to continue."]);
    await until(() => approve() === undefined && outcomes.length > 0);
    await call;
    expect(outcomes).toEqual(["signed in 57"]);
  });

  it("answers with the number when the user declines the prompt", async () => {
    const { url, outcomes } = await listen(["57"]);
    const { client } = await connect(url, { form: {} }, () => "decline");
    await courses(client);
    expect(outcomes).toEqual(["answered 57"]);
  });

  it("answers with the number when the client declared elicitation but its answer cannot be sent", async () => {
    // Declared, but with no handler: the client answers "method not found".
    const { url, outcomes } = await listen(["57"]);
    const { client } = await connect(url, { form: {} });
    await courses(client);
    expect(outcomes).toEqual(["answered 57"]);
  });

  it("does not prompt a client that sent no elicitation capability", async () => {
    const { url, outcomes } = await listen(["57"]);
    const { client } = await connect(url, undefined);
    await courses(client);
    expect(outcomes).toEqual(["answered 57"]);
  });

  it("prompts each chat only for its own call, even when both ask at once", async () => {
    const { url, outcomes, approve } = await listen(["11", "22"]);
    const one = await connect(url, { form: {} }, () => "accept");
    const two = await connect(url, { form: {} }, () => "accept");
    const quiet = await connect(url, { form: {} }, () => "accept");

    const calls = [courses(one.client), courses(two.client, false)];
    await until(() => one.asked.length + two.asked.length === 2);
    expect(one.asked).toHaveLength(1);
    expect(two.asked).toHaveLength(1);
    expect([one.asked[0], two.asked[0]].map((m) => m.match(/\d+/)?.[0]).sort()).toEqual(["11", "22"]);
    expect(quiet.asked).toEqual([]);

    await until(() => { approve(); return outcomes.length === 2; });
    await Promise.all(calls);
    expect(outcomes.sort()).toEqual(["signed in 11", "signed in 22"]);
  });

  it.each([
    ["a result", { result: { action: "accept" } }],
    ["an error", { error: { code: -32601, message: "no" } }],
  ])("answers 202 to %s for a question nobody is waiting on, and builds no server for it", async (_name, answer) => {
    const { url } = await listen([]);
    const built = vi.mocked(createMcpServer).mock.calls.length;
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "bs-1f0e7f0e-already-answered", ...answer }),
    });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
    expect(vi.mocked(createMcpServer).mock.calls.length).toBe(built);
  });

  it("ignores an answer to a question nobody asked", async () => {
    const { url } = await listen([]);
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "bs-not-a-real-id", result: { action: "accept" } }),
    });
    expect(response.status).toBe(202);
  });
});
