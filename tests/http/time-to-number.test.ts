import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn(), execFileSync: vi.fn() }));
vi.mock("../../src/utils/notify.js", () => ({ notifyApprovalNumber: vi.fn(async () => {}) }));
vi.mock("../../src/utils/logger.js", () => ({ log: vi.fn() }));

import { spawn, execFileSync } from "node:child_process";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createRuntime } from "../../src/server.js";
import { startHttpServer, type RunningHttpServer } from "../../src/http-server.js";
import { CLIENT_ELICITATION_HEADER } from "../../src/shared-runtime.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * How long after the sign-in reaches its approval number each tool answer
 * carries that number, for every kind of client, through the shared HTTP
 * server with the real AuthRunner. Only the sign-in child is a fake: it
 * prints the number a moment after the calls arrive and then waits, as a
 * user who has not approved yet.
 *
 * Why: in a client that holds a parallel batch until every call answers, a
 * call held open on the approval prompt kept the number out of the chat for
 * about 50 seconds (T3 Code, 2026-11-30), and the other call in the batch
 * answered without the number.
 */

const TOKEN = "t".repeat(48);
const NUMBER = "62";
/** When the fake sign-in prints its number, after the calls are sent. */
const NUMBER_AFTER_MS = 300;
/** An answer counts as fast when it carries the number within this long of the number existing. */
const FAST_MS = 2_000;

type Kind = "legacy" | "legacy+elicitation" | "2026-07-28+elicitation";

describe("time from the approval number existing to the number in a tool answer", { timeout: 120_000 }, () => {
  let running: RunningHttpServer | undefined;
  const clients: Client[] = [];
  const children: EventEmitter[] = [];
  const realFetch = globalThis.fetch;
  let sessionDir: string;
  /** Lets every ignored approval prompt go once the test is over. */
  let dismiss: Array<() => void> = [];

  beforeEach(() => {
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-ttn-"));
    vi.mocked(spawn).mockImplementation((() => {
      const child = Object.assign(new EventEmitter(), {
        pid: 424242, stderr: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(),
      });
      children.push(child);
      setTimeout(() => child.stdout.write(`MFA_NUMBER:${NUMBER}\n`), NUMBER_AFTER_MS);
      return child;
    }) as never);
    vi.mocked(execFileSync).mockReturnValue("" as never);
    vi.spyOn(process, "kill").mockReturnValue(true);
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (!target.startsWith("https://fake-brightspace.test")) return realFetch(input, init);
      return new Response(JSON.stringify([{ ProductCode: "lp", LatestVersion: "1.56" }, { ProductCode: "le", LatestVersion: "1.91" }]), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch);
  });

  afterEach(async () => {
    dismiss.splice(0).forEach((done) => done());
    for (const child of children.splice(0)) child.emit("close", 0, null);
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
    await running?.close();
    running = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(sessionDir, { recursive: true, force: true });
  });

  async function listen() {
    const config: AppConfig = {
      baseUrl: "https://fake-brightspace.test",
      sessionDir,
      tokenTtl: 3600,
      headless: true,
      courseFilter: { activeOnly: true },
    };
    running = await startHttpServer({ runtime: createRuntime(config, "test"), token: TOKEN, port: 0 });
    return running.url;
  }

  /** A chat whose user sees any approval prompt and leaves it open. */
  async function connect(url: string, kind: Kind) {
    const elicitation = kind !== "legacy";
    const client = new Client(
      { name: "chat", version: "1" },
      {
        capabilities: elicitation ? { elicitation: { form: {} } } : {},
        ...(kind === "2026-07-28+elicitation" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {}),
      },
    );
    const prompted: number[] = [];
    if (elicitation) {
      client.setRequestHandler("elicitation/create", async () => {
        prompted.push(Date.now());
        return new Promise((resolve) => dismiss.push(() => resolve({ action: "cancel" })));
      });
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` };
    if (kind === "legacy+elicitation") headers[CLIENT_ELICITATION_HEADER] = JSON.stringify({ form: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    clients.push(client);
    return { client, prompted };
  }

  /**
   * Send `calls` at once, as one parallel batch, and report for each how many
   * milliseconds after the number existed its answer carried the number
   * (Infinity: it never did within 60 s).
   */
  async function batch(kind: Kind, calls: Array<{ name: string; arguments: Record<string, unknown> }>) {
    const url = await listen();
    const { client, prompted } = await connect(url, kind);
    const sentAt = Date.now();
    const numberAt = sentAt + NUMBER_AFTER_MS;
    const answers = await Promise.all(calls.map(async (call) => {
      const answer = await Promise.race([
        client.callTool(call).then((result) => ({ at: Date.now(), text: JSON.stringify(result.content) })),
        new Promise<{ at: number; text: string }>((resolve) => setTimeout(() => resolve({ at: Infinity, text: "" }), 60_000)),
      ]);
      return answer.text.includes(`enter ${NUMBER}`) ? answer.at - numberAt : Infinity;
    }));
    const promptMs = prompted.length ? prompted[0] - numberAt : undefined;
    console.log(`[time-to-number] ${kind}, ${calls.map((c) => c.name).join(" + ")}: answers ${answers.map((ms) => `${ms}ms`).join(", ")}${promptMs === undefined ? "" : `, prompt shown ${promptMs}ms`}`);
    return answers;
  }

  const announcements = { name: "get_announcements", arguments: {} };
  const unsaved = { name: "get_unsaved_course_files", arguments: { courseId: 1 } };

  it.each<Kind>(["legacy", "legacy+elicitation", "2026-07-28+elicitation"])("a single call from a %s client", async (kind) => {
    const [only] = await batch(kind, [unsaved]);
    expect(only).toBeLessThan(FAST_MS);
  });

  it.each<Kind>(["legacy", "legacy+elicitation", "2026-07-28+elicitation"])("a parallel batch of two from a %s client", async (kind) => {
    const answers = await batch(kind, [unsaved, announcements]);
    for (const ms of answers) expect(ms).toBeLessThan(FAST_MS);
  });

  // The prompt moved to the retry, which waits on the sign-in anyway: the
  // user who already read the number in the chat gets the prompt at once.
  it.each<Kind>(["legacy+elicitation", "2026-07-28+elicitation"])("a retry from a %s client shows the prompt at once and ends with the sign-in or the prompt", async (kind) => {
    const url = await listen();
    const { client, prompted } = await connect(url, kind);
    const first = await client.callTool(unsaved);
    expect(JSON.stringify(first.content)).toContain(`enter ${NUMBER}`);
    expect(prompted).toEqual([]);

    // A retry comes after the agent has written to the user, past SIBLING_GRACE_MS.
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    const retriedAt = Date.now();
    let ended = false;
    const retry = client.callTool(unsaved).finally(() => { ended = true; });
    await vi.waitFor(() => expect(prompted).toHaveLength(1), { timeout: 2_000 });
    console.log(`[time-to-number] ${kind}, retry: prompt shown ${prompted[0] - retriedAt}ms after the retry`);
    expect(prompted[0] - retriedAt).toBeLessThan(FAST_MS);
    expect(ended).toBe(false);

    children[0].emit("close", 0, null);
    // 2026-07-28 has no way to withdraw a prompt the client is showing: the
    // round ends when the user closes it, as it did before.
    if (kind === "2026-07-28+elicitation") dismiss.splice(0).forEach((done) => done());
    await retry;
    expect(Date.now() - retriedAt).toBeLessThan(10_000);
  });
});
