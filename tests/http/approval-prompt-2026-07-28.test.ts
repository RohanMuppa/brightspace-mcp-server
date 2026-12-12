import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { D2LApiClient } from "../../src/api/client.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { startHttpServer, type RunningHttpServer } from "../../src/http-server.js";
import { currentApprovalPrompt } from "../../src/tools/mfa-relay.js";
import { APPROVAL_SCHEMA, PROMPT_BUDGET_MS, signInWithApprovalPrompt } from "../../src/tools/mfa-prompt.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * The sign-in approval prompt for a client on 2026-07-28, over the shared HTTP
 * server. That revision has no question sent mid-call: the tool answers "input
 * required", and the client's retry carries the user's answer and the state
 * the server handed out. The sign-in is a fake whose wait is released by hand;
 * the clock is a fake Date, so the 55 s budget is crossed without waiting.
 */

const TOKEN = "t".repeat(48);
const config: AppConfig = {
  baseUrl: "https://fake-brightspace.test",
  sessionDir: "unused-session-dir",
  tokenTtl: 3600,
  headless: true,
  courseFilter: { activeOnly: true },
};
const START = new Date("2026-11-28T12:00:00.000Z");
const MESSAGE = (number: string) => `Open Microsoft Authenticator or Duo Mobile and enter ${number}, then accept this prompt to continue.`;

type Action = "accept" | "decline" | "cancel";
type Sent = { resultType?: string; inputRequests?: Record<string, any>; requestState?: string; content?: Array<{ text: string }>; isError?: boolean };

describe("sign-in approval prompt on 2026-07-28", { timeout: 30_000 }, () => {
  let running: RunningHttpServer | undefined;
  const clients: Client[] = [];
  const realFetch = globalThis.fetch;
  /** What each call's onAuthExpired did, in order. */
  let outcomes: string[];
  /** Every wait on the sign-in that a retry joined: the number and the deadline it was given. */
  let joined: Array<{ number: string; deadline: number }>;
  let runs: number;
  let release: Array<(signedIn: boolean) => void>;
  /** The same waits, by the number they are waiting on, so one chat's approval can be released alone. */
  let gates: Map<string, (signedIn: boolean) => void>;
  let numbers: string[];
  let joinOutcome: (first: AuthProcessError) => Promise<boolean> | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    outcomes = [];
    joined = [];
    runs = 0;
    release = [];
    gates = new Map();
    joinOutcome = () => undefined;
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (!target.startsWith(config.baseUrl)) return realFetch(input, init);
      return new Response(JSON.stringify([{ ProductCode: "lp", LatestVersion: "1.56" }, { ProductCode: "le", LatestVersion: "1.91" }]), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
    await running?.close();
    running = undefined;
  });

  /**
   * A runtime whose sign-in stops on the next of `numbers` on every call, and
   * whose wait on it (joinApproval) finishes when `approve()` is called.
   */
  async function listen(...queued: string[]) {
    numbers = queued;
    const tokenManager = { getToken: async () => null } as unknown as TokenManager;
    const apiClient = new D2LApiClient({
      baseUrl: config.baseUrl,
      tokenManager,
      onAuthExpired: async () => {
        // A retry that resumes a parked wait is the same sign-in: it takes no new number.
        const number = currentApprovalPrompt()?.roundTrip?.resume?.first.numberMatch ?? numbers.shift();
        try {
          await signInWithApprovalPrompt(
            () => { runs += 1; return Promise.reject(new AuthProcessError("mfaPending", `enter ${number}`, number)); },
            currentApprovalPrompt(),
            (first, options) => {
              joined.push({ number: first.numberMatch ?? "?", deadline: options.deadline });
              return joinOutcome(first) ?? new Promise<boolean>((resolve) => {
                release.push(resolve);
                gates.set(first.numberMatch ?? "?", resolve);
              });
            },
            // Each call is the retry of one already told this number: only a retry is prompted.
            () => new AuthProcessError("mfaPending", `enter ${number}`, number),
          );
          outcomes.push(`signed in ${number}`);
        } catch (error) {
          outcomes.push((error as Error).message.includes("enter") ? `answered ${number}` : `answered ${number} with something else`);
        }
        return false;
      },
    });
    running = await startHttpServer({ runtime: { config, version: "test", tokenManager, apiClient }, token: TOKEN, port: 0 });
    return { url: running.url, approve: () => release.splice(0).forEach((done) => done(true)) };
  }

  /** The SDK's own modern client, answering the question the way a chat would. */
  async function connect(url: string, declare: Record<string, unknown> | undefined, answer?: (message: string) => Action) {
    const client = new Client(
      { name: "chat", version: "1" },
      { capabilities: declare ? { elicitation: declare } : {}, versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const asked: string[] = [];
    if (answer) {
      client.setRequestHandler("elicitation/create", async (request) => {
        asked.push(request.params.message);
        return { action: answer(request.params.message) };
      });
    }
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    clients.push(client);
    return { client, asked };
  }

  /** One raw tools/call as a modern client sends it, retry fields included. */
  async function rawCall(
    url: string,
    extra: { inputResponses?: unknown; requestState?: string; capabilities?: Record<string, unknown>; tool?: string; args?: Record<string, unknown> } = {},
  ): Promise<Sent> {
    const tool = extra.tool ?? "get_my_courses";
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TOKEN}`,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": tool,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 1e9),
        method: "tools/call",
        params: {
          name: tool,
          arguments: extra.args ?? {},
          ...(extra.inputResponses ? { inputResponses: extra.inputResponses } : {}),
          ...(extra.requestState ? { requestState: extra.requestState } : {}),
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "raw", version: "1" },
            [CLIENT_CAPABILITIES_META_KEY]: extra.capabilities ?? { elicitation: { form: {} } },
          },
        },
      }),
    });
    const body = JSON.parse(await response.text());
    expect(body.error, JSON.stringify(body)).toBeUndefined();
    return body.result as Sent;
  }

  /** The fake Date runs on while a test does, so "55 s after the call began" is START plus 55 s and a few ms. */
  const expectDeadlineFromStart = (deadline: number) => {
    expect(deadline).toBeGreaterThanOrEqual(START.getTime() + PROMPT_BUDGET_MS);
    expect(deadline).toBeLessThan(START.getTime() + PROMPT_BUDGET_MS + 5_000);
  };
  const accepted = { approval: { action: "accept" } };
  const courses = (client: Client) => client.callTool({ name: "get_my_courses", arguments: {} });

  it("shows the number in the chat, and finishes the call when the user accepts and approves", async () => {
    const { url, approve } = await listen("57");
    const { client, asked } = await connect(url, { form: {} }, () => "accept");

    const call = courses(client);
    await vi.waitFor(() => expect(joined).toHaveLength(1));
    expect(asked).toEqual([MESSAGE("57")]);
    // Neither round started a sign-in: the first was asked about one already told, and the retry joined it.
    expect(runs).toBe(0);
    expectDeadlineFromStart(joined[0].deadline);
    approve();
    await call;
    // Round one stopped to ask; round two waited and saw the sign-in finish.
    expect(outcomes).toEqual(["answered 57", "signed in 57"]);
  });

  it("answers with the number when the user declines, and waits on nothing", async () => {
    const { url } = await listen("57");
    const { client, asked } = await connect(url, { form: {} }, () => "decline");
    await courses(client);
    expect(asked).toEqual([MESSAGE("57")]);
    expect(joined).toEqual([]);
    expect(outcomes).toEqual(["answered 57", "answered 57"]);
  });

  it("answers with the number when the user cancels", async () => {
    const { url } = await listen("57");
    const { client } = await connect(url, { form: {} }, () => "cancel");
    await courses(client);
    expect(joined).toEqual([]);
    expect(outcomes).toEqual(["answered 57", "answered 57"]);
  });

  it("does not ask a client that declared no elicitation, and does not stop the call", async () => {
    const { url } = await listen("57");
    const { client } = await connect(url, undefined);
    const result = await courses(client);
    expect(outcomes).toEqual(["answered 57"]);
    expect(result).not.toHaveProperty("resultType");
    expect(joined).toEqual([]);
  });

  it("does not ask a client that supports only URL-mode elicitation", async () => {
    const { url } = await listen("57");
    const first = await rawCall(url, { capabilities: { elicitation: { url: {} } } });
    expect(first.resultType).not.toBe("input_required");
    expect(outcomes).toEqual(["answered 57"]);
  });

  it("asks one question, with no field in it, and hands back state that is not the number", async () => {
    const { url } = await listen("57");
    const first = await rawCall(url);
    expect(first.resultType).toBe("input_required");
    expect(Object.keys(first.inputRequests ?? {})).toEqual(["approval"]);
    const question = first.inputRequests!.approval;
    expect(question).toMatchObject({ method: "elicitation/create", params: { mode: "form", message: MESSAGE("57") } });
    expect(question.params.requestedSchema).toEqual(APPROVAL_SCHEMA);
    expect(first.requestState).toMatch(/^bsa1\.[A-Za-z0-9_-]{32}$/);
    // The id is 24 random bytes and nothing else, so it carries nothing of the number.
    // (Checking that it does not contain "57" failed about 1 run in 130: random base64url
    // holds any two characters by chance.)
    expect(Buffer.from(first.requestState!.slice("bsa1.".length), "base64url")).toHaveLength(24);
    // Nothing else in the answer: no tool text rode along with the question.
    expect(Object.keys(first).sort()).toEqual(["_meta", "inputRequests", "requestState", "resultType"]);
  });

  it("starts over, as a first call, on a state id it never handed out", async () => {
    const { url } = await listen("57", "58");
    const retry = await rawCall(url, { inputResponses: accepted, requestState: "bsa1.not-a-real-state-id-at-all-0000000" });
    expect(retry.resultType).toBe("input_required");
    expect(retry.inputRequests!.approval.params.message).toBe(MESSAGE("57"));
    expect(joined).toEqual([]);
  });

  it("starts over once the original call's 55 seconds have passed, with a new number", async () => {
    const { url } = await listen("57", "58");
    const first = await rawCall(url);
    vi.setSystemTime(START.getTime() + PROMPT_BUDGET_MS + 1_000);
    const retry = await rawCall(url, { inputResponses: accepted, requestState: first.requestState });
    expect(retry.resultType).toBe("input_required");
    expect(retry.inputRequests!.approval.params.message).toBe(MESSAGE("58"));
    expect(retry.requestState).not.toBe(first.requestState);
    expect(joined).toEqual([]);
  });

  it("uses a state id once: a replayed retry starts over", async () => {
    const { url } = await listen("57", "58");
    const first = await rawCall(url);
    // The first retry joins and waits; give it up by ending the sign-in as failed.
    joinOutcome = () => Promise.resolve(true);
    await rawCall(url, { inputResponses: accepted, requestState: first.requestState });
    expect(joined).toHaveLength(1);
    const replay = await rawCall(url, { inputResponses: accepted, requestState: first.requestState });
    expect(joined).toHaveLength(1);
    expect(replay.resultType).toBe("input_required");
    expect(replay.inputRequests!.approval.params.message).toBe(MESSAGE("58"));
  });

  it("does not let another tool take a parked wait", async () => {
    const { url } = await listen("57", "58");
    const first = await rawCall(url, { tool: "get_my_courses" });
    const other = await rawCall(url, { tool: "get_upcoming_due_dates", inputResponses: accepted, requestState: first.requestState });
    expect(joined).toEqual([]);
    expect(other.inputRequests!.approval.params.message).toBe(MESSAGE("58"));
  });

  it("keeps the original deadline on the retry, and answers with the number when it passes", async () => {
    const { url } = await listen("57");
    const first = await rawCall(url);
    // 30 s in, the user accepts. The wait ends at the original 55 s, not 30 s + 55.
    vi.setSystemTime(START.getTime() + 30_000);
    joinOutcome = (firstError) => {
      vi.setSystemTime(START.getTime() + PROMPT_BUDGET_MS + 1_000);
      return Promise.reject(new AuthProcessError("mfaPending", `enter ${firstError.numberMatch}`, firstError.numberMatch));
    };
    const retry = await rawCall(url, { inputResponses: accepted, requestState: first.requestState });
    expect(joined).toHaveLength(1);
    expect(joined[0].number).toBe("57");
    expectDeadlineFromStart(joined[0].deadline);
    expect(retry.resultType).not.toBe("input_required");
    expect(runs).toBe(0);
    expect(outcomes).toEqual(["answered 57", "answered 57"]);
  });

  it("falls back to an ordinary sign-in attempt when the sign-in it was waiting on is gone before the deadline", async () => {
    const { url } = await listen("57");
    const first = await rawCall(url);
    // joinApproval throws the very error it was given when nothing is running.
    joinOutcome = (firstError) => Promise.reject(firstError);
    await rawCall(url, { inputResponses: accepted, requestState: first.requestState });
    expect(runs).toBe(1);
  });

  describe("with several chats parking at once on the same runtime", () => {
    /** Two chats whose calls differ (as two chats' calls do), parked together. */
    async function parkTwo() {
      const { url } = await listen("57", "58", "59", "60");
      const [a, b] = await Promise.all([
        rawCall(url, { args: { activeOnly: true } }),
        rawCall(url, { args: { activeOnly: false } }),
      ]);
      expect(a.requestState).not.toBe(b.requestState);
      const number = (sent: Sent) => /enter (\d+)/.exec(sent.inputRequests!.approval.params.message)![1];
      expect(new Set([number(a), number(b)])).toEqual(new Set(["57", "58"]));
      return { url, a, b, numberA: number(a), numberB: number(b) };
    }

    it("resumes each chat on its own wait, and A's approval does not release B", async () => {
      const { url, a, b, numberA, numberB } = await parkTwo();
      const resumedA = rawCall(url, { args: { activeOnly: true }, inputResponses: accepted, requestState: a.requestState });
      const resumedB = rawCall(url, { args: { activeOnly: false }, inputResponses: accepted, requestState: b.requestState });
      await vi.waitFor(() => expect(joined.map((j) => j.number).sort()).toEqual(["57", "58"]));
      let bSettled = false;
      void resumedB.then(() => { bSettled = true; });

      gates.get(numberA)!(true);
      await resumedA;
      // B's call is still waiting on its own sign-in.
      expect(bSettled).toBe(false);
      expect(outcomes).toContain(`signed in ${numberA}`);
      expect(outcomes).not.toContain(`signed in ${numberB}`);

      gates.get(numberB)!(true);
      await resumedB;
      expect(outcomes).toContain(`signed in ${numberB}`);
    });

    it("starts a chat over when it presents another chat's state", async () => {
      const { url, a, b } = await parkTwo();
      joined.length = 0;
      // A presents B's id with A's own arguments, and B presents A's.
      const swappedA = await rawCall(url, { args: { activeOnly: true }, inputResponses: accepted, requestState: b.requestState });
      expect(joined).toEqual([]);
      expect(swappedA.resultType).toBe("input_required");
      expect([a.requestState, b.requestState]).not.toContain(swappedA.requestState);
      // Neither swap took anything: both original ids are still good for their own chat.
      const ownB = rawCall(url, { args: { activeOnly: false }, inputResponses: accepted, requestState: b.requestState });
      await vi.waitFor(() => expect(joined).toHaveLength(1));
      release.splice(0).forEach((done) => done(true));
      await ownB;
      expect(a.requestState).toBeDefined();
    });
  });

  it("drops the oldest of 33 parked waits, so its retry starts over, and logs it without an id or a number", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const queued = Array.from({ length: 34 }, (_, i) => String(100 + i));
    const { url } = await listen(...queued);
    const states: string[] = [];
    for (let i = 0; i < 33; i += 1) {
      // Different arguments, so no two share a call.
      states.push((await rawCall(url, { args: { n: i } })).requestState!);
    }
    const eviction = logged.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("dropped the oldest"));
    expect(eviction).toHaveLength(1);
    expect(eviction[0]).toContain("[WARN]");
    for (const id of states) expect(eviction[0]).not.toContain(id);
    expect(eviction[0]).not.toMatch(/\b1\d\d\b/);

    // The oldest starts over, with a new number and nothing joined.
    const oldest = await rawCall(url, { args: { n: 0 }, inputResponses: accepted, requestState: states[0] });
    expect(oldest.resultType).toBe("input_required");
    expect(joined).toEqual([]);
    // The newest still resumes its own wait.
    joinOutcome = () => Promise.resolve(true);
    await rawCall(url, { args: { n: 32 }, inputResponses: accepted, requestState: states[32] });
    expect(joined).toHaveLength(1);
    logged.mockRestore();
  });
});
