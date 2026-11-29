import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startHttpServer, type RunningHttpServer } from "../../src/http-server.js";
import { NOW, SNAPSHOTS, answer, render, runtime, sessionDir, settle, sortedByName } from "./fixtures.js";

/**
 * What a client that speaks 2026-07-28 sees from this server, frozen the way
 * mcp-surface.test.ts freezes what an older client sees, over the real shared
 * HTTP server (a modern request needs the SDK's per-request handler, which the
 * in-memory transport does not use).
 *
 * The listing and the answers are the older ones on purpose: every tool's
 * name, title, description, schemas and annotations must be exactly what
 * `tools-list.json` holds, and each answer's content must equal the one in
 * `tools-call.json`. Only what 2026-07-28 itself adds (a `_meta` carrying the
 * server's identity, the discover answer) differs, and `tools-call-2026-07-28.json`
 * and `discover-2026-07-28.json` hold it. Nothing in the older snapshots is
 * written or updated here.
 */

const TOKEN = "t".repeat(40);
let running: RunningHttpServer | undefined;
const clients: Client[] = [];

async function connectModern(): Promise<Client> {
  running ??= await startHttpServer({ runtime, token: TOKEN, port: 0 });
  const client = new Client({ name: "contract-client", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(running.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  clients.push(client);
  return client;
}

const older = (file: string) => JSON.parse(readFileSync(join(SNAPSHOTS, file), "utf-8"));

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
  await running?.close();
  running = undefined;
});

afterAll(() => {
  vi.useRealTimers();
  rmSync(sessionDir, { recursive: true, force: true });
});

describe("MCP surface on 2026-07-28", () => {
  it("negotiates 2026-07-28 and describes the server as the older initialize does", async () => {
    const client = await connectModern();
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    const discovered = client.getDiscoverResult();
    // The same server, as the legacy initialize snapshot names it.
    const initialize = older("initialize-2025-11-25.json");
    expect(client.getServerVersion()).toMatchObject({ name: initialize.serverInfo.name });
    expect(Object.keys(client.getServerCapabilities() ?? {}).sort()).toEqual(Object.keys(initialize.capabilities).sort());
    await expect(render({ supportedVersions: discovered?.supportedVersions, capabilities: discovered?.capabilities, instructions: discovered?.instructions ?? null }))
      .toMatchFileSnapshot(join(SNAPSHOTS, "discover-2026-07-28.json"));
  });

  it("lists exactly the tools an older client is listed", async () => {
    const client = await connectModern();
    const { tools } = await client.listTools();
    // The one thing 2026-07-28 leaves off a listed tool is `execution`: its
    // only value here, `{ taskSupport: "forbidden" }`, says "no task", which
    // that revision's absence of the field says too. Everything else is equal.
    const legacy = older("tools-list.json") as Array<{ execution?: unknown }>;
    expect(legacy.every((tool) => JSON.stringify(tool.execution) === '{"taskSupport":"forbidden"}')).toBe(true);
    expect(sortedByName(tools)).toEqual(legacy.map(({ execution: _execution, ...tool }) => tool));
    expect(tools).toHaveLength(31);
  });

  it("lists exactly the prompts an older client is listed", async () => {
    const client = await connectModern();
    const { prompts } = await client.listPrompts();
    expect(sortedByName(prompts)).toEqual(older("prompts.json").list);
  });

  it("answers tools/call with the same content as an older client gets", async () => {
    const client = await connectModern();
    const calls = {
      get_my_courses: await settle(() => client.callTool({ name: "get_my_courses", arguments: {} })),
      get_upcoming_due_dates: await settle(() => client.callTool({ name: "get_upcoming_due_dates", arguments: { daysAhead: 14 } })),
      validation_error_bad_argument_type: await settle(() =>
        client.callTool({ name: "get_upcoming_due_dates", arguments: { daysAhead: "soon" } }),
      ),
      unknown_tool: await settle(() => client.callTool({ name: "no_such_tool", arguments: {} })),
      sign_in_when_not_signed_in: await settle(() => client.callTool({ name: "sign_in", arguments: {} })),
    };
    // What the older snapshot holds for the same calls: identical, apart from
    // the `_meta` the new revision adds to a result (frozen in the new snapshot).
    const legacy = older("tools-call.json");
    for (const [name, got] of Object.entries(calls)) {
      const { _meta, ...rest } = ("answer" in got ? got.answer : got) as Record<string, unknown>;
      const expected = legacy[name];
      expect("answer" in got ? { answer: rest } : got, name).toEqual(expected);
      if ("answer" in got) expect(_meta, `${name} _meta`).toEqual({ "io.modelcontextprotocol/serverInfo": expect.objectContaining({ name: "brightspace" }) });
    }
    await expect(render(withoutVersion(calls))).toMatchFileSnapshot(join(SNAPSHOTS, "tools-call-2026-07-28.json"));
  });
});

/** The server's own version string is a fixed fake here, but never part of a snapshot. */
function withoutVersion(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value).replaceAll(runtime.version, "<server version>"));
}

// Keeps `answer` imported for the type of what `settle` returns.
void answer;
