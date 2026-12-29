import { describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  calls: [] as unknown[][], browserOk: true, base: "https://fixture.invalid",
  username: "fixture-person", dir: "/fixture/unused-session",
}));

// Exercise the actual CLI entry, without a real browser, home/config,
// credential store, saved session, school or registry. The project manifest
// is the only read left in defaultDoctorDeps; the version label is synthetic.
vi.mock("../src/utils/config-store.js", () => ({
  configStoreExists: () => { fixture.calls.push(["configExists"]); return true; },
  loadConfigStore: () => {
    fixture.calls.push(["configLoad"]);
    return { baseUrl: fixture.base, username: fixture.username };
  },
}));
vi.mock("../src/utils/config.js", () => ({
  readEnvSecret: () => undefined, parseSessionCookieEnv: () => undefined, envBoolean: () => undefined,
}));
vi.mock("../src/auth/credential-store.js", () => ({
  getStoredPassword: async (base: string, username: string) => {
    fixture.calls.push(["credential", base, username]); return "fixture-present";
  },
  getStoredTotpUri: async (base: string, username: string) => {
    fixture.calls.push(["shortcut", base, username]); return null;
  },
}));
vi.mock("../src/utils/two-factor-shortcuts.js", () => ({
  describeShortcuts: () => "Synthetic shortcut note",
}));
vi.mock("../src/api/version-discovery.js", () => ({
  discoverVersions: async (base: string) => {
    fixture.calls.push(["network", base]); return { lp: "1.50", le: "1.90" };
  },
}));
vi.mock("../src/api/client.js", () => ({
  D2LApiClient: class {
    constructor(options: { baseUrl: string; tokenManager: unknown }) {
      fixture.calls.push(["client", options.baseUrl, options.tokenManager]);
    }
    lp(path: string) { return "/d2l/api/lp/1.0" + path; }
    async get(path: string, options?: unknown) {
      fixture.calls.push(["courses", path, options ?? null]);
      return { Items: [{}, {}], PagingInfo: { HasMoreItems: false } };
    }
  },
}));
vi.mock("../src/utils/update-checker.js", () => ({
  installKindOf: () => { fixture.calls.push(["installKind"]); return "npx-cache"; },
  fetchLatestVersion: async () => { fixture.calls.push(["version"]); return null; },
  safeVersionLabel: () => "0.0.0",
  isNewerVersion: () => false,
}));
vi.mock("../src/utils/browser-install.js", () => ({
  chromiumStatus: async () => {
    fixture.calls.push(["browser"]);
    return { headless: fixture.browserOk ? "present" : "missing", visible: fixture.browserOk };
  },
  chromiumReady: (status: { headless: string; visible: boolean }) => status.headless === "present" && status.visible,
  dependencyRepairHint: () => "Synthetic repair hint",
  BROWSER_REPAIR_COMMAND: "fixture-repair",
}));
vi.mock("../src/utils/saved-session.js", () => ({
  nodeVersionSupported: () => { fixture.calls.push(["node"]); return true; },
  sessionDirFor: () => { fixture.calls.push(["sessionDir"]); return fixture.dir; },
  readSavedSessionToken: async (base: string, dir: string, token?: string, cookie?: string) => {
    fixture.calls.push(["session", base, dir, token ?? null, cookie ?? null]);
    return { accessToken: "fixture-token", source: "cache", capturedAt: 0, expiresAt: 0 };
  },
  readOnlyTokenManager: (base: string, dir: string, token?: string, cookie?: string) => {
    fixture.calls.push(["tokenManager", base, dir, token ?? null, cookie ?? null]);
    return { synthetic: true };
  },
  readOnlySessionStore: () => { throw new Error("Unexpected session store read"); },
}));

const USAGE = "Usage: brightspace-mcp-server doctor [--json] [--help]";

async function run(args: string[], browserOk = true) {
  const previousArgv = process.argv;
  const previousExit = process.exitCode;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...parts) => { stdout.push(parts.map(String).join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...parts) => { stderr.push(parts.map(String).join(" ")); });
  try {
    fixture.calls.length = 0;
    fixture.browserOk = browserOk;
    process.argv = ["node", "fixture-entry.js", ...args];
    process.exitCode = undefined;
    for (const name of ["D2L_BASE_URL", "D2L_USERNAME", "D2L_ACCESS_TOKEN", "D2L_SESSION_COOKIE",
      "D2L_REMEMBER_MFA", "D2L_TOTP_SECRET", "D2L_SESSION_DIR"]) vi.stubEnv(name, undefined);
    vi.stubEnv("VITEST", "");
    vi.resetModules();
    await import("../src/doctor.js");
    // The actual entry starts main() and records its exit code when it finishes.
    await vi.waitFor(() => expect(typeof process.exitCode).toBe("number"));
    return { status: process.exitCode, stdout, stderr, probes: [...fixture.calls] };
  } finally {
    process.argv = previousArgv;
    process.exitCode = previousExit;
    vi.unstubAllEnvs();
    log.mockRestore();
    error.mockRestore();
  }
}

function report(browserOk: boolean) {
  const checks = [
    { id: "node", ok: true, line: "✓ Node.js " + process.version + " (22 or newer)" },
    { id: "browser", ok: browserOk, line: browserOk ? "✓ Chromium is installed for sign-in" : "✗ Chromium is missing, so sign-in can't start — run: fixture-repair" },
    { id: "config", ok: true, line: "✓ Setup found — signed in as fixture-person at https://fixture.invalid" },
    { id: "credential", ok: true, line: "✓ Password saved in your operating system's credential store" },
    { id: "network", ok: true, line: "✓ https://fixture.invalid is reachable" },
    { id: "session", ok: true, line: "✓ Saved sign-in works — a token was issued without opening a browser" },
    { id: "courses", ok: true, line: "✓ Found 2 courses on Brightspace" },
    { id: "version", ok: true, line: "✓ Running v0.0.0 — could not check for a newer version (you may be offline)" },
  ];
  return { checks, allOk: browserOk, notes: ["Synthetic shortcut note"] };
}

const probes = [
  ["installKind"], ["node"], ["browser"], ["configExists"], ["configLoad"], ["sessionDir"],
  ["credential", fixture.base, fixture.username], ["configExists"], ["configLoad"],
  ["shortcut", fixture.base, fixture.username], ["network", fixture.base],
  ["session", fixture.base, fixture.dir, null, null],
  ["tokenManager", fixture.base, fixture.dir, null, null], ["client", fixture.base, { synthetic: true }],
  ["courses", "/d2l/api/lp/1.0/enrollments/myenrollments/?orgUnitTypeId=3", null], ["version"],
];

function expectedReport(browserOk: boolean, json: boolean) {
  const value = report(browserOk);
  const stdout = json ? [JSON.stringify(value, null, 2)] : [
    "", "Brightspace MCP Server — doctor", "",
    ...value.checks.map(check => "  " + check.line),
    ...value.notes.map(note => "  " + note), "",
    browserOk ? "Everything looks good — open your AI app and ask a question." : "Fix the ✗ items above, then run doctor again.", "",
  ];
  return { status: browserOk ? 0 : 1, stdout, stderr: [], probes };
}

const invalid = { status: 2, stdout: [], stderr: [USAGE], probes: [] };
const help = { status: 0, stdout: [USAGE], stderr: [], probes: [] };
const outputMode = (value: Awaited<ReturnType<typeof run>>) => value.stdout[0] === USAGE ? "usage" : "report";

describe("doctor CLI validates before running the checks", () => {
  it("rejects a mistyped JSON flag before any checks", async () => {
    const value = await run(["doctor", "--jsno"]);
    expect(String(value.status)).toBe("2");
    expect(value).toStrictEqual(invalid);
  });
  it("rejects an unexpected positional argument before any checks", async () => {
    const value = await run(["doctor", "extra"]);
    expect(String(value.status)).toBe("2");
    expect(value).toStrictEqual(invalid);
  });
  it("rejects an attached JSON value on direct entry before any checks", async () => {
    const value = await run(["--json=false"]);
    expect(String(value.status)).toBe("2");
    expect(value).toStrictEqual(invalid);
  });
  it("does not emit a diagnostic JSON result for invalid mixed flags", async () => {
    const value = await run(["doctor", "--json", "--unknown"]);
    expect(String(value.status)).toBe("2");
    expect(value).toStrictEqual(invalid);
  });
  it("prints dispatcher help without starting the checks", async () => {
    const value = await run(["doctor", "--help"]);
    expect(outputMode(value)).toBe("usage");
    expect(value).toStrictEqual(help);
  });
  it("prints plain direct help even with the known JSON switch", async () => {
    const value = await run(["--help", "--json"]);
    expect(outputMode(value)).toBe("usage");
    expect(value).toStrictEqual(help);
  });
  it("retains the dispatcher plain successful report and exact fake checks", async () => {
    expect(await run(["doctor"])).toStrictEqual(expectedReport(true, false));
  });
  it("retains the direct plain failed report and exit one", async () => {
    expect(await run([], false)).toStrictEqual(expectedReport(false, false));
  });
  it("retains dispatch JSON with repeated JSON switches and a successful exit", async () => {
    expect(await run(["doctor", "--json", "--json"])).toStrictEqual(expectedReport(true, true));
  });
  it("retains direct JSON failed report and exit one", async () => {
    expect(await run(["--json"], false)).toStrictEqual(expectedReport(false, true));
  });
});
