import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer, type ServerRuntime } from "../../src/server.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * Freezes what an MCP client sees from this server: the initialize answer,
 * tools/list, prompts/list, prompts/get, and a handful of tools/call answers.
 * It exists so the move to the v2 MCP SDK (#498) cannot change what older
 * clients get without a reviewer seeing the diff. The snapshots are committed
 * under tests/contract/__snapshots__/ and are the contract: update them
 * (`vitest -u`) only for a deliberate change that STABILITY.md allows. See
 * "The MCP surface snapshot" in docs/internals/architecture.md.
 *
 * Everything runs in memory: the server is the real createMcpServer over a
 * fake runtime (a Brightspace API answering from fixed data, a fake sign-in
 * runner), so there is no browser, no network and no real clock.
 *
 * Normalisations (the only values rewritten, each because it differs per
 * machine or per run, not because it is inconvenient):
 *  - get_server_info `version`, `node`, `platform`, `arch`: the package
 *    version moves every release; the others differ by runner OS and Node.
 *  - get_server_info `configPath`: under the user's home directory, whose
 *    spelling and path separator differ per OS.
 *  - get_server_info `sessionStatePath`: a fresh temp directory per run.
 *  - get_server_info `localTimezone`, `utcOffsetMinutes`: the machine's zone.
 *  - initialize `serverInfo.version`: the runtime's version string, here a
 *    fixed fake, is replaced so the snapshot never holds a release number.
 *  - Nothing else. The current time is pinned with a fake Date instead, so
 *    due dates and "in 3 days" phrases need no rewriting.
 * The normalised fields keep their key and value type (checked before the
 * rewrite), so a removed, renamed or retyped field still changes the snapshot.
 */

const NOW = new Date("2026-11-28T12:00:00.000Z");
const SNAPSHOTS = join(__dirname, "__snapshots__");

/** Snapshot text: key order is the server's own, newline is always \n (see .gitattributes). */
const render = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

const sortedByName = <T extends { name: string }>(items: T[]) =>
  [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const sessionDir = mkdtempSync(join(tmpdir(), "mcp-surface-"));

const config: AppConfig = {
  baseUrl: "https://school.example",
  sessionDir,
  tokenTtl: 3600,
  headless: true,
  username: "student42",
  password: "hunter2-secret",
  courseFilter: { activeOnly: true },
};

const enrollment = (id: number, name: string, code: string) => ({
  OrgUnit: { Id: id, Name: name, Code: code },
  Access: {
    ClasslistRoleName: "Student",
    IsActive: true,
    CanAccess: true,
    StartDate: "2026-08-24T04:00:00.000Z",
    EndDate: "2027-01-01T04:59:00.000Z",
    LastAccessed: null,
  },
});

/** The Brightspace API, answering from fixed data. Unknown routes are an empty list. */
const fakeApi = {
  lp: (path: string) => `/lp${path}`,
  le: (courseId: number, path: string) => `/le/${courseId}${path}`,
  leGlobal: (path: string) => `/le${path}`,
  stats: () => ({
    statusClasses: { "2xx": 0, "401": 0, "403": 0, "404": 0, "429": 0, "5xx": 0, other: 0 },
    networkErrors: 0,
    cacheHits: 0,
    cacheMisses: 0,
    coalescedJoins: 0,
    tokenRefreshes: 0,
  }),
  get: async (path: string) => {
    if (path.startsWith("/lp/enrollments/myenrollments/")) {
      return {
        Items: [enrollment(1001, "Calculus II", "MA162"), enrollment(1002, "Organic Chemistry", "CH261")],
        PagingInfo: { HasMoreItems: false, Bookmark: null },
      };
    }
    if (path === "/le/1001/dropbox/folders/") {
      return [
        { Id: 11, Name: "Problem Set 9", DueDate: "2026-12-01T05:00:00.000Z", IsHidden: false, GroupTypeId: null },
      ];
    }
    if (path === "/le/1001/quizzes/") {
      return {
        Objects: [
          { QuizId: 21, Name: "Quiz 7", StartDate: null, EndDate: "2026-12-02T05:00:00.000Z", DueDate: null, IsActive: true },
        ],
        Next: null,
      };
    }
    if (path === "/le/1002/discussions/forums/") {
      return [{ ForumId: 31, Name: "Lab Forum", IsHidden: false }];
    }
    if (path === "/le/1002/discussions/forums/31/topics/") {
      return [{ TopicId: 41, Name: "Week 13 Reflection", DueDate: "2026-12-03T05:00:00.000Z", IsHidden: false }];
    }
    if (path.startsWith("/le/1002/calendar/events/myEvents/")) {
      return {
        Objects: [
          {
            CalendarEventId: 51,
            Title: "Final Exam",
            Description: null,
            StartDateTime: "2026-12-10T15:00:00.000Z",
            EndDateTime: "2026-12-10T17:00:00.000Z",
            LocationName: "Room 101",
            AssociatedEntity: null,
          },
        ],
        Next: null,
      };
    }
    return { Objects: [], Items: [], Next: null };
  },
};

/** Sign-in runner that always ends in a failure answer, so sign_in never needs a browser. */
const fakeRunner = {
  run: async () => {
    throw new AuthProcessError("failed", "The school's sign-in page did not respond.");
  },
  busy: () => false,
  requestVisibleBrowser: () => undefined,
};

const runtime = {
  config,
  version: "0.0.0-contract",
  // No saved session, so sign_in has to try.
  tokenManager: { getToken: async () => null, isValid: () => false },
  apiClient: fakeApi,
  authRunner: fakeRunner,
} as unknown as ServerRuntime;

const toClose: Array<() => Promise<void>> = [];

async function connectClient(): Promise<Client> {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "contract-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  toClose.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

/**
 * A client that speaks raw JSON-RPC, for what the SDK Client will not do:
 * announce an older protocol version, and send a call with no `arguments` key.
 */
async function connectRaw(protocolVersion: string) {
  const server = createMcpServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const waiting = new Map<number, (message: any) => void>();
  clientTransport.onmessage = (message: JSONRPCMessage) => {
    const id = (message as { id?: number }).id;
    if (id !== undefined && waiting.has(id)) waiting.get(id)!(message);
  };
  await server.connect(serverTransport);
  await clientTransport.start();
  let nextId = 1;
  const request = (method: string, params?: Record<string, unknown>) =>
    new Promise<any>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      void clientTransport.send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    });
  toClose.push(async () => {
    await clientTransport.close();
    await server.close();
  });
  const initialized = await request("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "contract-client", version: "1.0.0" },
  });
  await clientTransport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { initialized, request };
}

/** Text content blocks of a tool answer, parsed where they are JSON. */
function answer(result: { content?: unknown; isError?: boolean; [key: string]: unknown }) {
  const { content, ...rest } = result;
  return {
    ...rest,
    content: (content as Array<{ type: string; text?: string }>).map((block) => {
      if (block.type !== "text" || block.text === undefined) return block;
      try {
        return { ...block, text: JSON.parse(block.text) as unknown };
      } catch {
        return block;
      }
    }),
  };
}

/** A call that may come back as an error answer or as a protocol error; both are frozen. */
async function settle(call: () => Promise<any>) {
  try {
    return { answer: answer(await call()) };
  } catch (error) {
    const { code, message } = error as { code?: number; message?: string };
    return { protocolError: { code, message } };
  }
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(async () => {
  for (const close of toClose.splice(0)) await close();
});

afterAll(() => {
  vi.useRealTimers();
  rmSync(sessionDir, { recursive: true, force: true });
});

describe("MCP surface", () => {
  it.each([["2025-11-25"], ["2025-06-18"]])("initialize for a %s client", async (protocolVersion) => {
    const { initialized } = await connectRaw(protocolVersion);
    expect(initialized.error).toBeUndefined();
    const { protocolVersion: negotiated, serverInfo, capabilities, instructions } = initialized.result;
    expect(serverInfo.version).toBe(runtime.version);
    await expect(
      render({
        clientAnnounced: protocolVersion,
        negotiatedProtocolVersion: negotiated,
        serverInfo: { ...serverInfo, version: "<server version>" },
        capabilities,
        instructions: instructions ?? null,
      }),
    ).toMatchFileSnapshot(join(SNAPSHOTS, `initialize-${protocolVersion}.json`));
  });

  it("tools/list", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    // Sorted by name so registration order is not part of the contract.
    await expect(render(sortedByName(tools))).toMatchFileSnapshot(join(SNAPSHOTS, "tools-list.json"));
  });

  it("prompts/list and prompts/get", async () => {
    const client = await connectClient();
    const { prompts } = await client.listPrompts();
    const args: Record<string, Record<string, string>> = {
      weekly_briefing: {},
      grade_audit: { courseId: "1001" },
      study_planner: { daysAhead: "14" },
      course_summary: { courseId: "1001" },
    };
    const fetched: Record<string, unknown> = {};
    for (const prompt of sortedByName(prompts)) {
      fetched[prompt.name] = await client.getPrompt({ name: prompt.name, arguments: args[prompt.name] });
    }
    // Every listed prompt must have fixed arguments here, so a new one cannot slip in unfrozen.
    expect(Object.keys(fetched).sort()).toEqual(Object.keys(args).sort());
    await expect(render({ list: sortedByName(prompts), get: fetched })).toMatchFileSnapshot(
      join(SNAPSHOTS, "prompts.json"),
    );
  });

  it("tools/call answers", async () => {
    const client = await connectClient();
    const raw = await connectRaw("2025-11-25");

    const info = answer((await client.callTool({ name: "get_server_info", arguments: {} })) as any);
    const body = info.content[0] as { text: Record<string, unknown> };
    // Normalised: see the list at the top of this file. Type is kept so a changed type still shows.
    for (const key of ["version", "node", "platform", "arch", "configPath", "sessionStatePath", "localTimezone"]) {
      expect(typeof body.text[key]).toBe("string");
      body.text[key] = `<${key}>`;
    }
    expect(typeof body.text.utcOffsetMinutes).toBe("number");
    body.text.utcOffsetMinutes = "<utcOffsetMinutes>";

    const calls = {
      get_server_info: info,
      get_my_courses: await settle(() => client.callTool({ name: "get_my_courses", arguments: {} })),
      get_upcoming_due_dates: await settle(() =>
        client.callTool({ name: "get_upcoming_due_dates", arguments: { daysAhead: 14 } }),
      ),
      validation_error_bad_argument_type: await settle(() =>
        client.callTool({ name: "get_upcoming_due_dates", arguments: { daysAhead: "soon" } }),
      ),
      unknown_tool: await settle(() => client.callTool({ name: "no_such_tool", arguments: {} })),
      arguments_omitted: answer((await raw.request("tools/call", { name: "get_my_courses" })).result),
      sign_in_when_not_signed_in: await settle(() => client.callTool({ name: "sign_in", arguments: {} })),
    };
    await expect(render(calls)).toMatchFileSnapshot(join(SNAPSHOTS, "tools-call.json"));
  });
});
