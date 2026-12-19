import { describe, it, expect, vi } from "vitest";
import { runDoctorChecks, readOnlySessionStore, type DoctorDeps, type DoctorResult, type CheckId } from "../src/doctor.js";
import { SETUP_COMMAND, AUTH_COMMAND, GLOBAL_INSTALL_COMMAND, CLEAR_NPX_CACHE_COMMAND } from "../src/utils/commands.js";
import type { MintResult } from "../src/auth/token-mint.js";
import { TokenManager } from "../src/auth/token-manager.js";
import { SessionStore } from "../src/auth/session-store.js";
import { AuthenticationInProgressError } from "../src/auth/auth-lock.js";
import type { TokenData } from "../src/types/index.js";
import { ApiError } from "../src/api/errors.js";

/**
 * doctor is a beginner-facing diagnostic: one line per check, a plain-English
 * next step on every ✗, and checks downstream of a failure are reported as
 * skipped rather than cascading into confusing errors. Every external
 * dependency is injected (the same seam get_server_info uses for
 * readSignedInIdentity), so these tests never touch the filesystem, the
 * native credential store, or the network.
 */

const STORE = { baseUrl: "https://purdue.brightspace.com", username: "student42" };

function doctor(overrides: Partial<DoctorDeps> = {}) {
  return runDoctorChecks({
    nodeVersion: "v22.11.0",
    platform: "darwin",
    env: {},
    configStoreExists: () => true,
    loadConfigStore: () => ({ ...STORE }),
    getStoredPassword: async () => "a-password",
    getStoredTotpUri: async () => null,
    discoverVersions: async () => ({ lp: "1.50", le: "1.90" }),
    getSessionToken: async () => ({ accessToken: "tok", capturedAt: 0, expiresAt: 0, source: "cache" as const }),
    countCourses: async () => ({ count: 4, hasMore: false }),
    fetchLatestVersion: async () => "3.9.9",
    chromiumStatus: async () => ({ headless: "present" as const, visible: true }),
    installKind: "npx-cache",
    installedVersion: "3.9.9",
    ...overrides,
  });
}

const checkIds = ["node", "browser", "config", "credential", "network", "session", "courses", "version"];
const idOf = (result: DoctorResult, id: string) => result.checks.find((c) => c.id === id)!;
const rejects = (message: string) => async () => { throw new Error(message); };

async function expectCheck(id: CheckId, overrides: Partial<DoctorDeps>, ok: boolean, ...messages: string[]) {
  const result = await doctor(overrides);
  const entry = idOf(result, id);
  expect(entry.ok).toBe(ok);
  for (const message of messages) expect(entry.line).toContain(message);
  return { line: entry.line, allOk: result.allOk };
}

describe("doctor: all-pass path", () => {
  it("passes every check and reports a clean exit", async () => {
    const result = await doctor();
    expect(result.allOk).toBe(true);
    expect(result.checks.every((c) => c.ok)).toBe(true);
    expect(result.checks.map((c) => c.id)).toEqual(checkIds);
  });

  it.each([
    ["reports the course count from the real call", 7, false, "✓ Found 7 courses on Brightspace"],
    ["uses singular 'course' for exactly one", 1, false, "✓ Found 1 course on Brightspace"],
    ["says 'at least N' when the first page reports more are available", 20, true, "✓ Found at least 20 courses on Brightspace"],
  ])("%s", async (_, count, hasMore, expected) => {
    const result = await doctor({ countCourses: async () => ({ count, hasMore }) });
    expect(idOf(result, "courses").line).toBe(expected);
  });

  it("reports the config line with the account and school", async () => {
    const result = await doctor();
    expect(idOf(result, "config").line).toBe("✓ Setup found — signed in as student42 at https://purdue.brightspace.com");
  });
});

describe("doctor: (a) Node version", () => {
  it("fails on Node below 22 with an install link", async () => {
    const { allOk } = await expectCheck("node", { nodeVersion: "v20.19.0" }, false, "v20.19.0", "too old", "https://nodejs.org/");
    expect(allOk).toBe(false);
  });

  it("passes on exactly Node 22", async () => {
    await expectCheck("node", { nodeVersion: "v22.0.0" }, true);
  });
});

describe("doctor: (b) config file", () => {
  it("fails with 'run setup' when no config file exists", async () => {
    await expectCheck("config", { configStoreExists: () => false }, false, SETUP_COMMAND);
  });

  it.each([
    ["username", { baseUrl: STORE.baseUrl }],
    ["baseUrl", { username: STORE.username }],
  ])("fails when the config file has no %s", async (_, store) => {
    await expectCheck("config", { loadConfigStore: () => ({ ...store }) }, false);
  });

  it("fails when the config file cannot be parsed", async () => {
    await expectCheck("config", {
      loadConfigStore: () => {
        throw new Error("Unexpected token");
      },
    }, false, SETUP_COMMAND);
  });

  it("skips every downstream check with a clear reason when config fails", async () => {
    const result = await doctor({ configStoreExists: () => false });
    const expectedNames: Record<string, string> = {
      credential: "Credential store",
      network: "Brightspace reachability",
      session: "Saved sign-in",
      courses: "Course list",
    };
    for (const [id, name] of Object.entries(expectedNames)) {
      const check = idOf(result, id);
      expect(check.ok).toBe(false);
      expect(check.line).toContain("Skipped");
      // Each skipped line is prefixed with the name of the check that was skipped.
      expect(check.line.startsWith(`✗ ${name}: Skipped`)).toBe(true);
    }
    // version is independent of setup and still runs
    expect(idOf(result, "version").ok).toBe(true);
  });
});

describe("doctor: (c) credential store", () => {
  it("names the sign-in step when no password is saved (prepare saves none)", async () => {
    await expectCheck("credential", { getStoredPassword: async () => null }, false, `${SETUP_COMMAND} --purdue --sign-in`);
  });

  it("explains the unlocked keyring on Linux when the store throws", async () => {
    const getStoredPassword = rejects("Linux requires secret-tool and an unlocked Secret Service. Install libsecret-tools (Debian/Ubuntu) or your distribution's libsecret tools, unlock the desktop keyring, then retry.");
    await expectCheck("credential", { platform: "linux", getStoredPassword }, false, "secret-tool", "keyring");
  });

  it("names the sign-in step on a non-Linux store failure", async () => {
    const getStoredPassword = rejects("The native credential store is locked or unavailable.");
    const { line } = await expectCheck("credential", { platform: "darwin", getStoredPassword }, false, SETUP_COMMAND);
    expect(line).not.toContain("secret-tool");
  });
});

describe("doctor: (d) school URL reachability", () => {
  it("fails with a plain next step when the API does not answer", async () => {
    await expectCheck("network", { discoverVersions: rejects("ECONNREFUSED") }, false, "https://purdue.brightspace.com", "internet connection");
  });
});

describe("doctor: (e) saved session / token without a browser", () => {
  it("fails when no token can be produced", async () => {
    await expectCheck("session", { getSessionToken: async () => null }, false, AUTH_COMMAND);
  });

  it("fails cleanly when getSessionToken throws", async () => {
    await expectCheck("session", { getSessionToken: rejects("token service request failed") }, false);
  });

  it("skips the courses check with a sign-in-specific reason when session fails", async () => {
    await expectCheck("courses", { getSessionToken: async () => null }, false, "Skipped", "sign-in");
  });
});

describe("doctor: (f) one real course-list call", () => {
  it("fails with the underlying error message", async () => {
    await expectCheck("courses", { countCourses: rejects("API error (403) at /enrollments: Forbidden") }, false, "Forbidden");
  });

  it("truncates a long error body, strips newlines, and drops URLs", async () => {
    const htmlBody =
      "API error (403) at https://purdue.brightspace.com/d2l/api/lp/1.50/enrollments/myenrollments/?orgUnitTypeId=3:\n" +
      "<html>\n<body>\n" +
      "Forbidden. ".repeat(30);
    const { line } = await expectCheck("courses", { countCourses: rejects(htmlBody) }, false);
    expect(line).not.toContain("\n");
    expect(line).not.toContain("https://");
    // The whole line (not just the error detail) stays well short of printing the raw ~300-char body.
    expect(line.length).toBeLessThan(220);
  });

  it("never runs the course check when getSessionToken already failed", async () => {
    const countCourses = vi.fn(async () => ({ count: 1, hasMore: false }));
    await doctor({ getSessionToken: async () => null, countCourses });
    expect(countCourses).not.toHaveBeenCalled();
  });
});

describe("doctor: (g) version check", () => {
  const newer = async () => "3.10.0";
  it.each<[string, Partial<DoctorDeps>, boolean, string[]]>([
    ["passes and reports up to date", {}, true, ["latest version", "3.9.9"]],
    ["fails and names both versions plus an npx-cache next step", { fetchLatestVersion: newer }, false,
      ["3.9.9", "3.10.0", CLEAR_NPX_CACHE_COMMAND]],
    ["tells a source checkout to git pull and rebuild", { fetchLatestVersion: newer, installKind: "source-checkout" }, false,
      ["npm run build"]],
    ["notes a source checkout even when it is up to date", { installKind: "source-checkout" }, true, ["source checkout"]],
    ["passes quietly when the registry cannot be reached — never fails for being offline", { fetchLatestVersion: async () => null }, true, ["offline"]],
    ["passes quietly when fetchLatestVersion itself throws", { fetchLatestVersion: rejects("network down") }, true, []],
  ])("%s", async (_, overrides, ok, messages) => {
    await expectCheck("version", overrides, ok, ...messages);
  });

  it.each([
    ["numeric", 7],
    ["unparseable", "local metadata is invalid"],
  ])("reports a %s local version without looking up npm or dropping the report", async (_, installedVersion) => {
    const fetchLatestVersion = vi.fn(async () => "3.9.9");
    const result = await doctor({ installedVersion, fetchLatestVersion });

    expect(result.checks.map((check) => check.id)).toEqual(checkIds);
    expect(result.allOk).toBe(false);
    expect(idOf(result, "version")).toMatchObject({ ok: false, line: expect.stringContaining("Could not read the installed version") });
    expect(idOf(result, "version").line).not.toContain(String(installedVersion));
    expect(fetchLatestVersion).not.toHaveBeenCalled();
  });

  it("tells a global npm install to upgrade with the global-install command", async () => {
    const result = await doctor({ fetchLatestVersion: newer, installKind: "npm-install" });
    expect(idOf(result, "version").line).toContain(GLOBAL_INSTALL_COMMAND);
  });
});

describe("doctor: 2FA shortcuts line", () => {
  const URL = "https://github.com/RohanMuppa/brightspace-mcp-server/blob/main/docs/sign-in.md#fewer-2fa-prompts";

  it("reports both off, with the docs link, and does not change allOk or the check list", async () => {
    const result = await doctor();
    expect(result.notes).toEqual([
      `2FA shortcuts: remember this device off, authenticator key not saved. Want fewer prompts? See ${URL}`,
    ]);
    expect(result.allOk).toBe(true);
    expect(result.checks.map((c) => c.id)).toEqual(checkIds);
  });

  it("reports a saved key and remember-device from config.json, without the link", async () => {
    const result = await doctor({
      loadConfigStore: () => ({ ...STORE, rememberMfa: true }),
      getStoredTotpUri: async () => "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP",
    });
    expect(result.notes).toEqual(["2FA shortcuts: remember this device on, authenticator key saved."]);
  });

  it("lets D2L_REMEMBER_MFA override config.json", async () => {
    const result = await doctor({
      env: { D2L_REMEMBER_MFA: "true" },
    });
    expect(result.notes[0]).toContain("remember this device on");
    const off = await doctor({
      env: { D2L_REMEMBER_MFA: "false" },
      loadConfigStore: () => ({ ...STORE, rememberMfa: true }),
    });
    expect(off.notes[0]).toContain("remember this device off");
  });

  it("counts D2L_TOTP_SECRET as a saved key without reading the keychain", async () => {
    const getStoredTotpUri = vi.fn(async () => null);
    const result = await doctor({ env: { D2L_TOTP_SECRET: "JBSWY3DPEHPK3PXP" }, getStoredTotpUri });
    expect(result.notes[0]).toContain("authenticator key saved");
    expect(getStoredTotpUri).not.toHaveBeenCalled();
  });

  it("says the key was not checked when the credential store cannot be read", async () => {
    const result = await doctor({ getStoredTotpUri: rejects("locked") });
    expect(result.notes).toEqual(["2FA shortcuts: remember this device off, authenticator key not checked."]);
  });

  it("is omitted when setup is missing (nothing to report)", async () => {
    const result = await doctor({ configStoreExists: () => false });
    expect(result.notes).toEqual([]);
  });

  it("never prints the key or anything derived from it", async () => {
    const secret = "otpauth://totp/Purdue:student42?secret=JBSWY3DPEHPK3PXP&issuer=Purdue";
    const result = await doctor({ getStoredTotpUri: async () => secret });
    const all = [...result.checks.map((c) => c.line), ...result.notes].join("\n");
    expect(all).not.toContain("JBSWY3DPEHPK3PXP");
    expect(all).not.toContain("otpauth");
    const viaEnv = await doctor({ env: { D2L_TOTP_SECRET: "JBSWY3DPEHPK3PXP" } });
    expect([...viaEnv.checks.map((c) => c.line), ...viaEnv.notes].join("\n")).not.toContain("JBSWY3DPEHPK3PXP");
  });
});

describe("doctor: never prints secrets", () => {
  it("never includes the password in any line, even on failure", async () => {
    const result = await doctor({ getStoredPassword: async () => "super-secret-password-value" });
    const text = result.checks.map((c) => c.line).join("\n");
    expect(text).not.toContain("super-secret-password-value");
  });

  it("never includes a raw token value", async () => {
    const result = await doctor({ getSessionToken: async () => ({ accessToken: "secret-jwt-value", capturedAt: 0, expiresAt: 0, source: "cache" as const }) });
    const text = result.checks.map((c) => c.line).join("\n");
    expect(text).not.toContain("secret-jwt-value");
  });
});

describe("doctor: env-based configuration (Docker/headless, no config.json)", () => {
  it("passes config and credential checks from D2L_BASE_URL + D2L_ACCESS_TOKEN alone", async () => {
    const result = await doctor({
      configStoreExists: () => false,
      env: { D2L_BASE_URL: "https://school.example", D2L_ACCESS_TOKEN: "a-token" },
      getStoredPassword: rejects("must not check the credential store when an env token is set"),
    });
    expect(idOf(result, "config").ok).toBe(true);
    expect(idOf(result, "config").line).toContain("https://school.example");
    const credential = idOf(result, "credential");
    expect(credential.ok).toBe(true);
    expect(credential.line).toContain("D2L_ACCESS_TOKEN");
  });

  it("passes via D2L_SESSION_COOKIE too, and never reaches the password store", async () => {
    const result = await doctor({
      configStoreExists: () => false,
      env: { D2L_BASE_URL: "https://school.example", D2L_SESSION_COOKIE: "d2lSessionVal=a;d2lSecureSessionVal=b" },
      getStoredPassword: rejects("must not be called"),
    });
    const credential = idOf(result, "credential");
    expect(credential.ok).toBe(true);
    expect(credential.line).toContain("D2L_SESSION_COOKIE");
  });

  it("D2L_BASE_URL / D2L_USERNAME override a saved config.json", async () => {
    await expectCheck("config", { env: { D2L_USERNAME: "otheruser" } }, true, "otheruser");
  });

  it("passes the env credential through to the session and course checks", async () => {
    let sessionEnvToken: string | undefined;
    let courseEnvToken: string | undefined;
    const result = await doctor({
      configStoreExists: () => false,
      env: { D2L_BASE_URL: "https://school.example", D2L_ACCESS_TOKEN: "a-token" },
      getSessionToken: async (_baseUrl, _sessionDir, envAccessToken) => {
        sessionEnvToken = envAccessToken;
        return { accessToken: "a-token", capturedAt: 0, expiresAt: 0, source: "env" as const };
      },
      countCourses: async (_baseUrl, _sessionDir, envAccessToken) => {
        courseEnvToken = envAccessToken;
        return { count: 2, hasMore: false };
      },
    });
    expect(idOf(result, "session").ok).toBe(true);
    expect(idOf(result, "courses").ok).toBe(true);
    expect(sessionEnvToken).toBe("a-token");
    expect(courseEnvToken).toBe("a-token");
  });

  it("still fails the config check when no base URL is available anywhere", async () => {
    await expectCheck("config", { configStoreExists: () => false, env: { D2L_ACCESS_TOKEN: "a-token" } }, false);
  });

  it("still fails when there is a base URL but neither a username nor an env credential", async () => {
    await expectCheck("config", { configStoreExists: () => false, env: { D2L_BASE_URL: "https://school.example" } }, false);
  });
});

describe("doctor: read-only session-store wiring (doctor must never write session.json)", () => {
  const STALE_TOKEN: TokenData = {
    accessToken: "stale-access-token",
    tenantOrigin: "https://school.example",
    capturedAt: 0,
    expiresAt: 0, // already expired, so TokenManager attempts a mint from it
    source: "browser",
    cookieHeader: "d2lSessionVal=x; d2lSecureSessionVal=y",
    csrfToken: "csrf-token",
  };

  function staleStore() {
    const store = new SessionStore("/does/not/matter");
    vi.spyOn(store, "peek").mockResolvedValue(STALE_TOKEN);
    return store;
  }

  function mint(store: SessionStore, expired = false) {
    return new TokenManager({
      baseUrl: "https://school.example",
      sessionStore: readOnlySessionStore(store),
      mint: async (): Promise<MintResult> => expired ? { ok: false, reason: "sessionExpired" } : { ok: true, accessToken: "fresh-jwt" },
    }).getToken();
  }

  it("never calls the real SessionStore's write-shaped methods, even on a sessionExpired mint", async () => {
    const store = staleStore();
    // Even load takes the write lock and can migrate a v1 record or trash session.json.
    const methods = ["load", "save", "clear", "saveIfCurrent", "clearIfCurrent"] as const;
    const spies = methods.map((method) => vi.spyOn(store, method));
    await expect(mint(store, true)).resolves.toBeNull();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("never writes on a successful mint either", async () => {
    const store = staleStore();
    const save = vi.spyOn(store, "saveIfCurrent");
    expect((await mint(store))?.accessToken).toBe("fresh-jwt");
    expect(save).not.toHaveBeenCalled();
  });

  it("does not throw even when the real store's load() would hit an in-progress auth lock", async () => {
    const store = staleStore();
    vi.spyOn(store, "load").mockRejectedValue(new AuthenticationInProgressError());
    await expect(mint(store)).resolves.not.toBeNull();
  });
});

describe("doctor: an install prepare got ready", () => {
  it("names the sign-in step, not the AI app, when nothing is saved yet", async () => {
    const result = await doctor({ getStoredPassword: async () => null, getSessionToken: async () => null });
    expect(idOf(result, "session").line).toBe(
      `✗ Not signed in yet — run this in a terminal: ${SETUP_COMMAND} --purdue --sign-in`,
    );
  });
});

describe("doctor: Chromium", () => {
  it("fails with the installation-scoped repair command when Chromium is missing", async () => {
    const { line, allOk } = await expectCheck("browser", {
      chromiumStatus: async () => ({ headless: "missing", visible: true }),
    }, false, " repair");
    expect(line).not.toContain("npx");
    expect(allOk).toBe(false);
  });

  it("does not claim health when a test launch was blocked", async () => {
    await expectCheck("browser", { chromiumStatus: async () => ({ headless: "unknown", visible: true, detail: "sandbox" }) }, false);
  });

  it("distinguishes deleted Playwright code from deleted browser downloads", async () => {
    const result = await doctor({ chromiumStatus: async () => ({ headless: "dependency_missing", visible: false }) });
    expect(idOf(result, "browser").line).toContain("npm ci --prefix");
    expect(idOf(result, "browser").line).not.toContain("sign-in can't start");
  });

  it("doesn't require Chromium when an environment credential signs in", async () => {
    await expectCheck("browser", {
      env: { D2L_SESSION_COOKIE: "d2lSessionVal=a; d2lSecureSessionVal=b" },
      chromiumStatus: async () => ({ headless: "missing", visible: false }),
    }, true);
  });

  it("reports a check that throws as a problem, not a crash", async () => {
    await expectCheck("browser", { chromiumStatus: rejects("boom") }, false);
  });
});

// A pasted credential is not "issued" by a sign-in, and when Brightspace
// refuses it the fix is to paste a fresh one, not to check the connection.
describe("doctor: a pasted credential Brightspace rejects", () => {
  const refused = async (): Promise<never> => {
    throw new ApiError(401, "/d2l/api/lp/1.50/enrollments/myenrollments/", "Session expired. Please re-authenticate via npx -y brightspace-mcp-server@latest auth.");
  };

  it.each([
    ["D2L_SESSION_COOKIE", "d2lSessionVal=a;d2lSecureSessionVal=b", "Copy a fresh d2lSessionVal/d2lSecureSessionVal pair"],
    ["D2L_ACCESS_TOKEN", "a-token", "Issue a fresh token"],
  ])("%s: names the variable and says to replace it", async (name, value, fix) => {
    const result = await doctor({ env: { D2L_BASE_URL: "https://school.example", [name]: value }, countCourses: refused });
    expect(idOf(result, "session").line).not.toContain("a token was issued");
    expect(idOf(result, "session").line).toContain(name);
    const courses = idOf(result, "courses");
    expect(courses.ok).toBe(false);
    expect(courses.line).toContain(name);
    expect(courses.line).toContain(fix);
    expect(courses.line).not.toContain("checking your connection");
    expect(courses.line).not.toContain(AUTH_COMMAND);
  });

  it("with both variables set, names D2L_ACCESS_TOKEN, which is the one signing in", async () => {
    const result = await doctor({
      env: { D2L_BASE_URL: "https://school.example", D2L_ACCESS_TOKEN: "a-token", D2L_SESSION_COOKIE: "d2lSessionVal=a;d2lSecureSessionVal=b" },
      countCourses: refused,
    });
    expect(idOf(result, "courses").line).toContain("Issue a fresh token");
    expect(idOf(result, "session").line).toContain("D2L_ACCESS_TOKEN");
  });

  it("without a pasted credential, a refused saved sign-in says to sign in again, not to check the connection", async () => {
    const result = await doctor({ countCourses: refused });
    const courses = idOf(result, "courses");
    expect(courses.ok).toBe(false);
    expect(courses.line).toContain(AUTH_COMMAND);
    expect(courses.line).not.toContain("checking your connection");
  });
});
