import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { BROWSER_STATE_FILE } from "../../src/auth/browser-state-store.js";
import { MICROSOFT_SESSION_FILE, readMicrosoftSession } from "../../src/auth/microsoft-session.js";
import { registerGetServerInfo } from "../../src/tools/get-server-info.js";
import type { AppConfig } from "../../src/types/index.js";
import { clearUpdateNotice } from "../../src/utils/update-checker.js";

const NOW = Date.parse("2026-10-01T12:00:00.000Z");
const FUTURE = Date.parse("2026-12-30T12:00:00.000Z") / 1000;
const MAX_SECONDS = 8640000000000;
const OVERFLOW = MAX_SECONDS + 1;
const mfa = { outcome: "off", at: "2026-10-01T11:59:00.000Z" };
const note = 'Stay signed in keeps the Microsoft sign-in only; your school can still ask for 2FA on a new sign-in. "Don\'t ask again" is off. To be asked less often, rerun setup and pick "Less often" (or set D2L_REMEMBER_MFA=true).';
const stats = {
  statusClasses: { "2xx": 3, "401": 1, "403": 0, "404": 0, "429": 0, "5xx": 0, other: 0 },
  networkErrors: 0, cacheHits: 2, cacheMisses: 1, coalescedJoins: 0, tokenRefreshes: 0,
};
const identity = { displayName: "Fictional Student" };
const noFetch = vi.fn(async () => { throw new Error("Unexpected network request"); });

describe("Microsoft session summary expiry in local server info", () => {
  let dir: string;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    clearUpdateNotice();
    noFetch.mockClear();
    vi.stubGlobal("fetch", noFetch);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "server-info-expiry-test-"));
    await fs.writeFile(path.join(dir, BROWSER_STATE_FILE), "{}");
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearUpdateNotice();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
    expect(noFetch).not.toHaveBeenCalled();
  });

  const expectedSummary = (staySignedIn: boolean, staySignedInExpires: string | null) =>
    ({ staySignedIn, staySignedInExpires, rememberMfa: mfa.outcome, rememberMfaAt: mfa.at, note });

  async function writeSummary(persistentExpires: number | null) {
    const raw = JSON.stringify({ version: 1, persistentExpires, rememberMfa: mfa });
    await fs.writeFile(path.join(dir, MICROSOFT_SESSION_FILE), raw);
    return raw;
  }

  async function unchanged(raw: string) {
    expect((await fs.readdir(dir)).sort()).toEqual([MICROSOFT_SESSION_FILE, BROWSER_STATE_FILE].sort());
    expect(await fs.readFile(path.join(dir, MICROSOFT_SESSION_FILE), "utf8")).toBe(raw);
    expect(await fs.readFile(path.join(dir, BROWSER_STATE_FILE), "utf8")).toBe("{}");
  }

  function tool() {
    let invoke: () => Promise<CallToolResult>;
    const server = {
      registerTool(name: string, _meta: unknown, handler: (args: unknown) => Promise<CallToolResult>) {
        expect(name).toBe("get_server_info");
        invoke = () => handler({});
      },
    };
    const config: AppConfig = {
      baseUrl: "https://school.example", sessionDir: dir, tokenTtl: 3600, headless: true,
      courseFilter: { activeOnly: true },
    };
    const readIdentity = vi.fn(async () => identity);
    const readStats = vi.fn(() => stats);
    registerGetServerInfo(server as unknown as McpServer, config, "9.8.7", { stats: readStats }, readIdentity);
    return { call: () => invoke!(), readIdentity, readStats };
  }

  const fields = (result: CallToolResult) => {
    expect(result.isError).not.toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    return JSON.parse((result.content[0] as { text: string }).text);
  };

  it.each([
    ["finite seconds just beyond the Date boundary", OVERFLOW],
    ["finite seconds whose milliseconds overflow", Number.MAX_VALUE],
  ] as const)("omits %s instead of throwing", async (_name, expires) => {
    const raw = await writeSummary(expires);
    const outcome = await readMicrosoftSession(dir, NOW).then(
      value => value === undefined ? "omitted" : "returned",
      error => error instanceof RangeError ? "range-error" : "other-rejection",
    );
    await unchanged(raw);
    expect(outcome).toBe("omitted");
  });

  it("retains the complete registered server-info response when the optional expiry is unreadable", async () => {
    const { call, readIdentity, readStats } = tool();
    const first = await call();
    expect(fields(first)).toMatchObject({
      version: "9.8.7", schoolUrl: "https://school.example", sessionStatePath: dir,
      hasStoredCredential: false, signedInAs: identity, requests: stats,
    });
    expect(fields(first)).not.toHaveProperty("microsoftSession");
    const raw = await writeSummary(OVERFLOW);
    const outcome = await call().then(
      value => JSON.stringify(value) === JSON.stringify(first) ? "same-envelope" : "changed-envelope",
      error => error instanceof RangeError ? "range-error" : "other-rejection",
    );
    await unchanged(raw);
    expect(JSON.stringify([outcome, readIdentity.mock.calls.length, readStats.mock.calls.length, noFetch.mock.calls.length]))
      .toBe('["same-envelope",2,2,0]');
  });

  it.each([
    ["ordinary future", FUTURE, true, "2026-12-30T12:00:00.000Z"],
    ["inclusive Date boundary", MAX_SECONDS, true, "+275760-09-13T00:00:00.000Z"],
    ["expired", NOW / 1000 - 1, false, null],
    ["equal to now", NOW / 1000, false, null],
    ["persistent session cookie", -1, true, null],
    ["absent", null, false, null],
  ] as const)("retains the %s expiry and remember-MFA outcome", async (_name, expires, staySignedIn, iso) => {
    const raw = await writeSummary(expires);
    expect(await readMicrosoftSession(dir, NOW)).toEqual(expectedSummary(staySignedIn, iso));
    await unchanged(raw);
  });

  it("keeps the ordinary optional summary without changing other server-info fields", async () => {
    const { call, readIdentity, readStats } = tool();
    const before = await call();
    const raw = await writeSummary(FUTURE);
    const after = await call();
    const parsed = fields(after);
    expect(parsed.microsoftSession).toEqual(expectedSummary(true, "2026-12-30T12:00:00.000Z"));
    delete parsed.microsoftSession;
    expect({ ...after, content: [{ ...after.content[0], text: JSON.stringify(parsed) }] }).toEqual(before);
    expect(readIdentity).toHaveBeenCalledTimes(2);
    expect(readStats).toHaveBeenCalledTimes(2);
    await unchanged(raw);
  });

  it("continues to omit malformed or absent saved summaries", async () => {
    const raw = "{";
    await fs.writeFile(path.join(dir, MICROSOFT_SESSION_FILE), raw);
    expect(await readMicrosoftSession(dir, NOW)).toBeUndefined();
    await unchanged(raw);
    const valid = await writeSummary(FUTURE);
    await fs.rm(path.join(dir, BROWSER_STATE_FILE));
    expect(await readMicrosoftSession(dir, NOW)).toBeUndefined();
    expect(await fs.readFile(path.join(dir, MICROSOFT_SESSION_FILE), "utf8")).toBe(valid);
    expect(await fs.readdir(dir)).toEqual([MICROSOFT_SESSION_FILE]);
  });
});
