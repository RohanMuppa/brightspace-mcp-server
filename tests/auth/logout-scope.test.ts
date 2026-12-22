import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getStoredPassword, getStoredTotpUri, setStoredPassword, setStoredTotpUri } from "../../src/auth/credential-store.js";
import { chooseLogoutScope, LogoutUsageError, runLogout } from "../../src/auth/logout.js";
import { SessionStore } from "../../src/auth/session-store.js";
import type { EverywhereDeps } from "../../src/auth/sign-out-everywhere.js";
import type { TokenData } from "../../src/types/index.js";
import { MemoryCredentialBackend } from "./secure-store-fixtures.js";

/**
 * `auth --logout` with a scope. Flags pick it, a terminal asks, and a script
 * with neither gets the local sign-out and its exact output. "everywhere"
 * runs against a fake Brightspace and a fake credential store.
 */

const BASE_URL = "https://school.example";
const USERNAME = "jdoe@example.edu";
const PASSWORD = "fake-password";
const TOTP = "otpauth://totp/fake?secret=FAKE";
const SESSION_FILES = ["session.json", "storage-state.encrypted.json", "microsoft-session.json"];
const COOKIES = "d2lSessionVal=fake-session; d2lSecureSessionVal=fake-secure";
const savedToken: TokenData = {
  accessToken: "fake-bearer", tenantOrigin: BASE_URL, capturedAt: 1, expiresAt: 2, source: "browser", cookieHeader: COOKIES,
};

const MEMORY_NOTE =
  "Other Brightspace apps open on this computer sign out on their next request. One you opened before updating may keep answering for up to an hour; quit and reopen it to sign it out right away.";
const LOCAL_ONLY = "This only clears files on this computer. It does not sign you out of Microsoft or Brightspace on their servers.";

/** What `auth --logout` printed before scopes existed, for a session that held SESSION_FILES. */
const LOCAL_OUTPUT = [
  "Signed out of Brightspace on this computer.",
  "Removed: session.json, storage-state.encrypted.json, microsoft-session.json",
  "Kept: your saved password, config.json, and any authenticator or credential-store entries.",
  "The next Brightspace request, or `npx -y brightspace-mcp-server@latest auth`, will do a full sign-in.",
  MEMORY_NOTE,
  LOCAL_ONLY,
];

describe("chooseLogoutScope", () => {
  it("takes the scope from a flag without asking", async () => {
    const ask = vi.fn();
    expect(await chooseLogoutScope(["--logout", "--everywhere"], ask)).toBe("everywhere");
    expect(await chooseLogoutScope(["--logout", "--this-computer"], ask)).toBe("this_computer");
    expect(ask).not.toHaveBeenCalled();
  });

  it("refuses both flags together", async () => {
    await expect(chooseLogoutScope(["--logout", "--everywhere", "--this-computer"])).rejects.toBeInstanceOf(LogoutUsageError);
  });

  it("asks nothing and returns no scope without a terminal", async () => {
    expect(await chooseLogoutScope(["--logout"])).toBeUndefined();
  });

  it("asks on a terminal, defaults to this computer, and asks again after an answer it can't read", async () => {
    const asked: string[] = [];
    const answers = ["maybe", " 2 "];
    const scope = await chooseLogoutScope(["--logout"], async (question) => {
      asked.push(question);
      return answers.shift()!;
    });
    expect(scope).toBe("everywhere");
    expect(asked[0]).toMatch(/^Sign out of Brightspace on this computer only, or everywhere\?\n/);
    expect(asked[0]).toContain("Either way your saved password and authenticator key stay on this computer.");
    expect(asked[1]).toBe("Type 1 for this computer only or 2 for everywhere [1]: ");
    expect(await chooseLogoutScope(["--logout"], async () => "")).toBe("this_computer");
    expect(await chooseLogoutScope(["--logout"], async () => "1")).toBe("this_computer");
  });
});

describe("runLogout with a scope", () => {
  let dir: string;
  let backend: MemoryCredentialBackend;
  let requests: string[];
  let lines: string[];

  const brightspace = (logoutFails = false): typeof fetch =>
    (async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/d2l/logout")) {
        if (logoutFails) throw new Error("connect ECONNREFUSED");
        return new Response(null, { status: 302, headers: { location: "/d2l/login" } });
      }
      return new Response(null, { status: 302, headers: { location: "/d2l/login?sessionExpired=1" } });
    }) as typeof fetch;

  const deps = (fetchImpl = brightspace()): EverywhereDeps => ({
    readSession: (sessionDir) => new SessionStore(sessionDir, { backend }).peek(),
    fetchImpl,
  });

  const logout = (options: Parameters<typeof runLogout>[0]) =>
    runLogout({ sessionDir: dir, baseUrl: BASE_URL, print: (line) => lines.push(line), stopBackground: async () => false, ...options });

  async function seed(): Promise<void> {
    await new SessionStore(dir, { backend }).save(savedToken);
    for (const name of SESSION_FILES.slice(1)) await fs.writeFile(path.join(dir, name), "x");
  }

  const storeState = () => ({ values: new Map(backend.values), writes: backend.writes });

  async function expectStoreUnchanged(before: ReturnType<typeof storeState>): Promise<void> {
    expect(storeState()).toEqual(before);
    expect(await getStoredPassword(BASE_URL, USERNAME, backend)).toBe(PASSWORD);
    expect(await getStoredTotpUri(BASE_URL, USERNAME, backend)).toBe(TOTP);
  }

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "logout-scope-test-"));
    backend = new MemoryCredentialBackend();
    requests = [];
    lines = [];
    await setStoredPassword(BASE_URL, USERNAME, PASSWORD, backend);
    await setStoredTotpUri(BASE_URL, USERNAME, TOTP, backend);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("prints the original output with no scope and with this_computer, and reaches no server", async () => {
    await seed();
    const before = storeState();
    expect(await logout({ everywhere: deps() })).toBe(0);
    expect(lines).toEqual(LOCAL_OUTPUT);

    lines = [];
    await seed();
    expect(await logout({ scope: "this_computer", everywhere: deps() })).toBe(0);
    expect(lines).toEqual(LOCAL_OUTPUT);

    expect(requests).toEqual([]);
    await expectStoreUnchanged(before);
  });

  it("everywhere ends the session on Brightspace, keeps the password and authenticator key, prints the Microsoft page and exits 0", async () => {
    await seed();
    const before = storeState();
    expect(await logout({ scope: "everywhere", everywhere: deps() })).toBe(0);

    expect(requests).toEqual([`${BASE_URL}/d2l/logout`, `${BASE_URL}/d2l/home`]);
    for (const name of SESSION_FILES) expect(existsSync(path.join(dir, name))).toBe(false);
    await expectStoreUnchanged(before);
    expect(lines.slice(0, 4)).toEqual(LOCAL_OUTPUT.slice(0, 4));
    expect(lines).toContain("Ended this Brightspace session on your school's Brightspace server, so it no longer works anywhere, even from a copy.");
    expect(lines.join("\n")).toContain('open https://mysignins.microsoft.com/security-info and choose "Sign out everywhere"');
    expect(lines).not.toContain(LOCAL_ONLY);
  });

  it("everywhere still signs out locally when Brightspace fails, says it could not confirm, and exits 1", async () => {
    await seed();
    const before = storeState();
    expect(await logout({ scope: "everywhere", everywhere: deps(brightspace(true)) })).toBe(1);

    for (const name of SESSION_FILES) expect(existsSync(path.join(dir, name))).toBe(false);
    await expectStoreUnchanged(before);
    expect(lines.slice(0, 2)).toEqual(LOCAL_OUTPUT.slice(0, 2));
    expect(lines.join("\n")).toContain("Could not confirm that Brightspace ended this session on your school's server: the sign-out request to Brightspace failed (connect ECONNREFUSED).");
  });
});

const indexJs = path.resolve(__dirname, "..", "..", "build", "index.js");

/** The built CLI with no terminal, a throwaway home, and no D2L_* setting from the machine running the tests. */
function runBuilt(args: string[], files: string[] = []) {
  const home = mkdtempSync(path.join(os.tmpdir(), "logout-cli-"));
  const sessionDir = path.join(home, "session");
  mkdirSync(sessionDir);
  for (const name of files) writeFileSync(path.join(sessionDir, name), "x");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("D2L_")));
  try {
    return spawnSync(process.execPath, [indexJs, "auth", ...args], {
      input: "",
      encoding: "utf-8",
      env: { ...env, HOME: home, USERPROFILE: home, D2L_SESSION_DIR: sessionDir, D2L_NO_UPDATE_CHECK: "1", D2L_ANONYMOUS_TELEMETRY: "false" },
      timeout: 20_000,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** readConfigStore prints this first on every run with no config.json, before and after scopes. */
const CONFIG_NOTE = "[config] No config.json found, using environment variables";

describe.skipIf(!existsSync(indexJs))("auth --logout as a process", () => {
  it("exits 2 with the usage line when both scope flags are given", () => {
    const result = runBuilt(["--logout", "--everywhere", "--this-computer"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toBe(
      "Use --this-computer or --everywhere, not both.\nUsage: npx -y brightspace-mcp-server@latest auth --logout [--this-computer | --everywhere]\n"
    );
  });

  it("asks nothing without a terminal and prints the original local sign-out", () => {
    const result = runBuilt(["--logout"]);
    expect(result.status).toBe(0);
    expect(result.stderr.split("\n")).toEqual([
      CONFIG_NOTE,
      "No saved Brightspace session was found on this computer, so there is nothing to clear.",
      MEMORY_NOTE,
      LOCAL_ONLY,
      "",
    ]);
  });

  it("prints the same with --this-computer and without a flag when there is a session to clear", () => {
    const unflagged = runBuilt(["--logout"], SESSION_FILES);
    const flagged = runBuilt(["--logout", "--this-computer"], SESSION_FILES);
    expect(unflagged.status).toBe(0);
    expect(unflagged.stderr.split("\n")).toEqual([CONFIG_NOTE, ...LOCAL_OUTPUT, ""]);
    expect(flagged.status).toBe(0);
    expect(flagged.stderr).toBe(unflagged.stderr);
  });
});
