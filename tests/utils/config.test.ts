import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";

const fake = vi.hoisted(() => ({
  dotenv: vi.fn(), password: vi.fn(), totp: vi.fn(), migrate: vi.fn(),
  store: null as Record<string, unknown> | null,
  unreadable: false,
}));
vi.mock("dotenv", () => ({ default: { config: fake.dotenv } }));
vi.mock("../../src/utils/config-store.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/utils/config-store.js")>(),
  configStoreExists: () => fake.unreadable || fake.store !== null,
  loadConfigStore: () => {
    if (fake.unreadable) throw new SyntaxError("damaged");
    return fake.store;
  },
  getConfigStorePath: () => "/fake/config.json",
}));
vi.mock("../../src/utils/secure-config.js", () => ({ resolveStoredPassword: fake.password }));
vi.mock("../../src/auth/credential-store.js", () => ({ getStoredTotpUri: fake.totp }));
vi.mock("../../src/auth/legacy-state.js", () => ({ migrateLegacyState: fake.migrate }));
import { accountSessionDirectory, loadConfig, parseSessionCookieEnv, readEnvSecret } from "../../src/utils/config.js";

describe("resolved authentication configuration", () => {
  const captureWarnings = () => vi.spyOn(console, "error").mockImplementation(() => {});
  const account = { baseUrl: "https://school.example", username: "alice" };
  beforeEach(() => {
    vi.resetAllMocks();
    for (const key of Object.keys(process.env).filter(key => key.startsWith("D2L_"))) vi.stubEnv(key, undefined);
    fake.store = null;
    fake.unreadable = false;
    fake.password.mockResolvedValue("native-password");
    fake.totp.mockResolvedValue(null);
    fake.migrate.mockResolvedValue({ tokenState: "absent", browserState: "encrypted" });
  });
  afterEach(() => vi.unstubAllEnvs());

  describe("basic usage reporting", () => {
    const reporting = async () => (await loadConfig({ credentials: false })).telemetry;
    beforeEach(() => {
      vi.stubEnv("DO_NOT_TRACK", undefined);
      captureWarnings();
    });
    afterEach(() => vi.restoreAllMocks());

    it("is on with no config.json", async () => {
      expect(await reporting()).toBe(true);
    });

    it.each([
      {},
      { telemetryNotice: 1 },
      { telemetryNotice: "1" },
      { telemetryInstallation: "existing" },
      { telemetryInstallation: "existing", telemetryNotice: 1 },
      { telemetryInstallation: "existing", telemetryNotice: 2 },
      { telemetryInstallation: "new" },
      { telemetryInstallation: "new", telemetrySetupPending: true },
      { telemetryInstallation: "new", telemetryNotice: 2 },
      { telemetryInstallation: "existing", telemetryNotice: 2, telemetryConsent: true },
    ])("is on, with no extras, when nobody said no: %j", async store => {
      fake.store = { ...account, ...store };
      const config = await loadConfig({ credentials: false });
      expect(config.telemetry).toBe(true);
      expect(config.telemetryExtras).toBeUndefined();
    });

    it.each([false, "yes", "true", "false", null, 0, 1, {}])("stays off for a saved answer that is not yes: %j", async telemetryConsent => {
      for (const telemetryInstallation of ["new", "existing"]) {
        fake.store = { ...account, telemetryInstallation, telemetryNotice: 2, telemetryConsent };
        expect(await reporting()).toBe(false);
        vi.stubEnv("D2L_ANONYMOUS_TELEMETRY", "true");
        expect(await reporting()).toBe(false);
      }
    });

    it("stays off when config.json cannot be read, since it may hold a no", async () => {
      fake.unreadable = true;
      expect(await reporting()).toBe(false);
      vi.stubEnv("D2L_ANONYMOUS_TELEMETRY", "true");
      expect(await reporting()).toBe(false);
    });

    it("is turned off by either environment variable, with or without config.json", async () => {
      for (const store of [null, account, { ...account, telemetryConsent: true }]) {
        fake.store = store;
        for (const value of ["false", "0", "No", "off"]) {
          vi.stubEnv("D2L_ANONYMOUS_TELEMETRY", value);
          expect(await reporting()).toBe(false);
        }
        vi.stubEnv("D2L_ANONYMOUS_TELEMETRY", "true");
        expect(await reporting()).toBe(true);
        vi.stubEnv("DO_NOT_TRACK", "1");
        expect(await reporting()).toBe(false);
        vi.stubEnv("DO_NOT_TRACK", undefined);
      }
    });
  });

  it("loads .env before deriving the account path inherited by the auth child", async () => {
    const root = path.resolve("fixture-sessions");
    fake.dotenv.mockImplementation(() => {
      vi.stubEnv("D2L_BASE_URL", "https://school.example/path");
      vi.stubEnv("D2L_USERNAME", "alice");
      vi.stubEnv("D2L_SESSION_DIR", root);
      vi.stubEnv("D2L_HEADLESS", "false");
    });
    const config = await loadConfig();
    expect(config).toMatchObject({
      baseUrl: "https://school.example", username: "alice", password: "native-password",
      sessionRoot: root, sessionDir: accountSessionDirectory(root, "https://school.example", "alice"), headless: false,
    });
    expect(fake.dotenv).toHaveBeenCalledWith({ quiet: true });
    expect(fake.password).toHaveBeenCalledWith("https://school.example", "alice", null);
    expect(fake.migrate).toHaveBeenCalledWith(root);
    expect(config.legacyBrowserStateMigrated).toBe(true);
  });

  it("announces each credential-store lookup before awaiting it, without naming the account", async () => {
    fake.store = { ...account };
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const lines = () => printed.mock.calls.map((c) => c.join(" "));
    let beforePassword: string[] = [];
    let beforeTotp: string[] = [];
    fake.password.mockImplementation(async () => { beforePassword = lines(); return "native-password"; });
    fake.totp.mockImplementation(async () => { beforeTotp = lines(); return null; });
    await loadConfig();
    expect(beforePassword.at(-1)).toContain("Startup: reading the saved password from the OS credential store...");
    expect(beforeTotp.at(-1)).toContain("Startup: reading the saved authenticator key from the OS credential store...");
    const all = lines().join("\n");
    expect(all).not.toContain("alice");
    expect(all).not.toContain("native-password");
    printed.mockRestore();
  });

  it("leaves the credential store alone when asked to, for the relay in each chat", async () => {
    fake.store = { ...account };
    const config = await loadConfig({ credentials: false });
    expect(fake.password).not.toHaveBeenCalled();
    expect(fake.totp).not.toHaveBeenCalled();
    expect(config).toMatchObject({ baseUrl: "https://school.example", username: "alice", password: undefined, totpUri: undefined });
  });

  it("uses the setup MFA preference when no environment override is present", async () => {
    fake.store = { baseUrl: "https://school.example", username: "alice", headless: false };
    expect(await loadConfig()).toMatchObject({ headless: false });
  });

  it("loads a saved authenticator enrollment for the configured account, at any school", async () => {
    const uri = "otpauth://totp/Test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    fake.store = { ...account };
    fake.totp.mockResolvedValue(uri);
    expect(await loadConfig()).toMatchObject({ totpUri: uri });
    // Keyed on the account, not on one school's URL: the sign-in flow decides
    // on its own whether a code can be typed.
    expect(fake.totp).toHaveBeenCalledWith("https://school.example", "alice");
  });

  it("reads no enrollment when no username is configured", async () => {
    fake.store = { baseUrl: "https://school.example" };
    expect(await loadConfig()).toMatchObject({ totpUri: undefined });
    expect(fake.totp).not.toHaveBeenCalled();
  });

  it("treats an unreadable credential store as no enrollment rather than a startup failure", async () => {
    fake.store = { ...account };
    fake.totp.mockRejectedValue(new Error("keychain locked"));
    expect(await loadConfig()).toMatchObject({ totpUri: undefined });
  });

  it("takes D2L_TOTP_SECRET over the credential store and normalizes a bare setup key", async () => {
    fake.store = { ...account };
    fake.totp.mockResolvedValue("otpauth://totp/Saved?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    vi.stubEnv("D2L_TOTP_SECRET", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    const config = await loadConfig();
    expect(config.totpUri).toBe("otpauth://totp/alice?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(fake.totp).not.toHaveBeenCalled();
  });

  it("fails loudly on a D2L_TOTP_SECRET that is not an enrollment", async () => {
    fake.store = { ...account };
    vi.stubEnv("D2L_TOTP_SECRET", "123456");
    await expect(loadConfig()).rejects.toThrow("Invalid authenticator enrollment URI");
  });

  it("rejects credential-bearing URLs before accessing native storage", async () => {
    vi.stubEnv("D2L_BASE_URL", "https://alice:secret@school.example");
    await expect(loadConfig()).rejects.toThrow("without embedded credentials");
    expect(fake.password).not.toHaveBeenCalled();
  });
  it("uses a positive whole-second D2L_TOKEN_TTL", async () => {
    vi.stubEnv("D2L_TOKEN_TTL", " 900 ");
    expect(await loadConfig()).toMatchObject({ tokenTtl: 900 });
  });

  it.each(["abc", "0", "-5", "1h", "1.5"])("ignores D2L_TOKEN_TTL=%s and falls back to config.json", async (value) => {
    vi.stubEnv("D2L_TOKEN_TTL", value);
    fake.store = { tokenTtl: 1800 };
    const warn = captureWarnings();
    expect(await loadConfig()).toMatchObject({ tokenTtl: 1800 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring D2L_TOKEN_TTL"));
    warn.mockRestore();
  });

  it("falls back to the default when both sources are invalid", async () => {
    vi.stubEnv("D2L_TOKEN_TTL", "abc");
    fake.store = { tokenTtl: -1 };
    const warn = captureWarnings();
    expect(await loadConfig()).toMatchObject({ tokenTtl: 3600 });
    warn.mockRestore();
  });

  it.each([
    ["false", false], ["False", false], [" FALSE ", false], ["0", false], ["no", false], ["off", false],
    ["true", true], ["TRUE", true], ["1", true], ["yes", true], ["on", true],
  ])("reads D2L_HEADLESS=%j as %s", async (value, expected) => {
    vi.stubEnv("D2L_HEADLESS", value);
    fake.store = { headless: !expected };
    expect(await loadConfig()).toMatchObject({ headless: expected });
  });

  it.each([
    ["0", false], ["No", false], ["1", true], ["Yes", true],
  ])("reads D2L_ACTIVE_ONLY=%j as %s", async (value, expected) => {
    vi.stubEnv("D2L_ACTIVE_ONLY", value);
    fake.store = { activeOnly: !expected };
    expect((await loadConfig()).courseFilter.activeOnly).toBe(expected);
  });

  it("leaves Microsoft's remember-MFA checkbox alone unless D2L_REMEMBER_MFA opts in", async () => {
    expect((await loadConfig()).rememberMfa).toBe(false);
  });

  it.each([
    ["false", false], ["0", false], ["true", true], ["1", true],
  ])("reads D2L_REMEMBER_MFA=%j as %s", async (value, expected) => {
    vi.stubEnv("D2L_REMEMBER_MFA", value);
    expect((await loadConfig()).rememberMfa).toBe(expected);
  });

  for (const [option, variable] of [["rememberMfa", "D2L_REMEMBER_MFA"], ["passwordless", "D2L_PASSWORDLESS"]] as const) {
    it(`honours ${option} saved by setup in config.json`, async () => {
      fake.store = { [option]: true };
      expect((await loadConfig())[option]).toBe(true);
    });

    it(`lets ${variable}=false override ${option} in config.json`, async () => {
      vi.stubEnv(variable, "false");
      fake.store = { [option]: true };
      expect((await loadConfig())[option]).toBe(false);
    });
  }

  it("keeps passwordless sign-in off unless it is opted into", async () => {
    expect((await loadConfig()).passwordless).toBe(false);
  });

  it("reads no saved password when passwordless sign-in is on", async () => {
    vi.stubEnv("D2L_PASSWORDLESS", "true");
    vi.stubEnv("D2L_USERNAME", "alice");
    const config = await loadConfig();
    expect(config.password).toBeUndefined();
    expect(fake.password).not.toHaveBeenCalled();
  });

  it("leaves remember-MFA off when config.json has no rememberMfa", async () => {
    fake.store = { baseUrl: "https://school.example", headless: true };
    expect((await loadConfig()).rememberMfa).toBe(false);
  });

  it("treats an empty D2L_HEADLESS as unset so the setup preference applies", async () => {
    vi.stubEnv("D2L_HEADLESS", "");
    fake.store = { headless: false };
    expect(await loadConfig()).toMatchObject({ headless: false });
  });

  it("ignores an unrecognized D2L_HEADLESS with a warning and falls back to config.json", async () => {
    vi.stubEnv("D2L_HEADLESS", "flase");
    fake.store = { headless: false };
    const warn = captureWarnings();
    expect(await loadConfig()).toMatchObject({ headless: false });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring D2L_HEADLESS="flase"'));
    warn.mockRestore();
  });

  it("ignores an unrecognized D2L_ACTIVE_ONLY and keeps the default", async () => {
    vi.stubEnv("D2L_ACTIVE_ONLY", "maybe");
    const warn = captureWarnings();
    expect((await loadConfig()).courseFilter.activeOnly).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring D2L_ACTIVE_ONLY"));
    warn.mockRestore();
  });

  describe("D2L_INCLUDE_COURSES / D2L_EXCLUDE_COURSES", () => {
    it("reads comma-separated course ids, skipping blank entries", async () => {
      vi.stubEnv("D2L_INCLUDE_COURSES", " 123, 456 ,,");
      vi.stubEnv("D2L_EXCLUDE_COURSES", "789");
      expect((await loadConfig()).courseFilter).toMatchObject({ includeCourseIds: [123, 456], excludeCourseIds: [789] });
    });

    it("drops a malformed entry with a warning instead of reading its leading digits", async () => {
      vi.stubEnv("D2L_INCLUDE_COURSES", "123,456x,1e5,0,-7");
      const warn = captureWarnings();
      expect((await loadConfig()).courseFilter.includeCourseIds).toEqual([123]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring "456x" in D2L_INCLUDE_COURSES'));
      expect(warn.mock.calls.filter(([message]) => String(message).includes("in D2L_INCLUDE_COURSES"))).toHaveLength(4);
      warn.mockRestore();
    });

    it("ignores a list with no valid id so config.json applies, rather than an empty whitelist that shows every course", async () => {
      vi.stubEnv("D2L_INCLUDE_COURSES", "CS180,MA261");
      vi.stubEnv("D2L_EXCLUDE_COURSES", "abc");
      fake.store = { includeCourses: [111], excludeCourses: [222] };
      const warn = captureWarnings();
      expect((await loadConfig()).courseFilter).toMatchObject({ includeCourseIds: [111], excludeCourseIds: [222] });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring D2L_INCLUDE_COURSES"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring D2L_EXCLUDE_COURSES"));
      warn.mockRestore();
    });

    it("keeps exact course ids and warns about a decimal id that would be rounded", async () => {
      vi.stubEnv("D2L_INCLUDE_COURSES", "123,9007199254740993,9007199254740991");
      const warn = captureWarnings();
      try {
        const config = await loadConfig({ credentials: false });
        expect(config.courseFilter.includeCourseIds).toEqual([123, Number.MAX_SAFE_INTEGER]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring "9007199254740993" in D2L_INCLUDE_COURSES: this id is too large'));
      } finally {
        warn.mockRestore();
      }
    });

    it("uses the saved course filters when no environment ids can be represented exactly", async () => {
      vi.stubEnv("D2L_INCLUDE_COURSES", "9007199254740993");
      vi.stubEnv("D2L_EXCLUDE_COURSES", "9".repeat(400));
      fake.store = { includeCourses: [111], excludeCourses: [222] };
      const warn = captureWarnings();
      try {
        const config = await loadConfig({ credentials: false });
        expect(config.courseFilter).toMatchObject({ includeCourseIds: [111], excludeCourseIds: [222] });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring D2L_INCLUDE_COURSES"));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring D2L_EXCLUDE_COURSES"));
      } finally {
        warn.mockRestore();
      }
    });

    it("treats an empty value as unset", async () => {
      vi.stubEnv("D2L_INCLUDE_COURSES", " , ");
      fake.store = { includeCourses: [111] };
      expect((await loadConfig()).courseFilter.includeCourseIds).toEqual([111]);
    });
  });

  describe("courseFilter.currentOnly", () => {
    it("defaults to false", async () => {
      expect((await loadConfig()).courseFilter.currentOnly).toBe(false);
    });

    it("reads currentOnly=true from the config file", async () => {
      fake.store = { currentOnly: true };
      expect((await loadConfig()).courseFilter.currentOnly).toBe(true);
    });

    it.each([
      ["0", false], ["No", false], ["1", true], ["Yes", true],
    ])("reads D2L_CURRENT_ONLY=%j as %s", async (value, expected) => {
      vi.stubEnv("D2L_CURRENT_ONLY", value);
      fake.store = { currentOnly: !expected };
      expect((await loadConfig()).courseFilter.currentOnly).toBe(expected);
    });

    it.each([
      ["lets D2L_CURRENT_ONLY override the config file", true],
      ["D2L_CURRENT_ONLY=false disables even if the config file says true", false],
    ])("%s", async (_, expected) => {
      fake.store = { currentOnly: !expected };
      vi.stubEnv("D2L_CURRENT_ONLY", String(expected));
      expect((await loadConfig()).courseFilter.currentOnly).toBe(expected);
    });

    it("ignores an unrecognized D2L_CURRENT_ONLY and keeps the default", async () => {
      vi.stubEnv("D2L_CURRENT_ONLY", "maybe");
      const warn = captureWarnings();
      expect((await loadConfig()).courseFilter.currentOnly).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring D2L_CURRENT_ONLY"));
      warn.mockRestore();
    });
  });

  describe("D2L_SESSION_COOKIE / D2L_ACCESS_TOKEN (browser-free sign-in)", () => {
    it("leaves both unset by default — byte-identical to today", async () => {
      const config = await loadConfig();
      expect(config.envAccessToken).toBeUndefined();
      expect(config.envSessionCookie).toBeUndefined();
    });

    it("normalizes a full cookie-header D2L_SESSION_COOKIE", async () => {
      vi.stubEnv("D2L_SESSION_COOKIE", "d2lSessionVal=aaa; d2lSecureSessionVal=bbb");
      const config = await loadConfig();
      expect(config.envSessionCookie).toBe("d2lSessionVal=aaa; d2lSecureSessionVal=bbb");
      expect(config.envAccessToken).toBeUndefined();
    });

    it.each([
      ["the cookie names in either order and ignores extra cookies", "other=ignored; d2lSecureSessionVal=bbb; d2lSessionVal=aaa"],
      ["the two raw values separated by a semicolon, in order", "aaa;bbb"],
    ])("accepts %s", async (_, cookie) => {
      vi.stubEnv("D2L_SESSION_COOKIE", cookie);
      expect((await loadConfig()).envSessionCookie).toBe("d2lSessionVal=aaa; d2lSecureSessionVal=bbb");
    });

    it.each([
      ["a D2L_SESSION_COOKIE missing one of the two cookies", "d2lSessionVal=aaa"],
      ["an unparseable D2L_SESSION_COOKIE", "just-one-value"],
    ])("rejects %s", async (_, cookie) => {
      vi.stubEnv("D2L_SESSION_COOKIE", cookie);
      await expect(loadConfig()).rejects.toThrow("D2L_SESSION_COOKIE must be either");
    });

    it("treats an empty D2L_SESSION_COOKIE as unset", async () => {
      vi.stubEnv("D2L_SESSION_COOKIE", "");
      const config = await loadConfig();
      expect(config.envSessionCookie).toBeUndefined();
    });

    it("passes D2L_ACCESS_TOKEN through unchanged", async () => {
      vi.stubEnv("D2L_ACCESS_TOKEN", "a-valence-token");
      const config = await loadConfig();
      expect(config.envAccessToken).toBe("a-valence-token");
    });

    it("sets both when both are present — precedence is resolved downstream, not at config load", async () => {
      vi.stubEnv("D2L_ACCESS_TOKEN", "a-valence-token");
      vi.stubEnv("D2L_SESSION_COOKIE", "aaa;bbb");
      const config = await loadConfig();
      expect(config.envAccessToken).toBe("a-valence-token");
      expect(config.envSessionCookie).toBe("d2lSessionVal=aaa; d2lSecureSessionVal=bbb");
    });

    it.each(["D2L_ACCESS_TOKEN", "D2L_SESSION_COOKIE"])(
      "rejects %s containing a CRLF",
      async (varName) => {
        vi.stubEnv(varName, "aaa\r\nbbb");
        await expect(loadConfig()).rejects.toThrow(/carriage return|line feed/);
      },
    );

    // Node truncates process.env values at an embedded NUL before user code
    // ever sees them (vi.stubEnv("D2L_ACCESS_TOKEN", "aaa\0bbb") arrives as
    // just "aaa"), so the NUL branch is exercised directly against the
    // validator rather than through loadConfig()/process.env.
    it("rejects a value containing an embedded NUL", () => {
      expect(() => readEnvSecret("aaa\0bbb", "D2L_ACCESS_TOKEN")).toThrow(/NUL/);
    });

    it.each(["D2L_ACCESS_TOKEN", "D2L_SESSION_COOKIE"])(
      "rejects %s with leading or trailing whitespace instead of silently trimming it",
      async (varName) => {
        vi.stubEnv(varName, varName === "D2L_SESSION_COOKIE" ? " aaa;bbb" : " a-valence-token ");
        await expect(loadConfig()).rejects.toThrow(/leading or trailing whitespace/);
      },
    );

    it("never includes the secret value in the thrown error message", async () => {
      vi.stubEnv("D2L_ACCESS_TOKEN", "super-secret-token-value\r\n");
      await expect(loadConfig()).rejects.toThrow();
      try {
        await loadConfig();
        throw new Error("expected loadConfig to reject");
      } catch (error) {
        expect((error as Error).message).not.toContain("super-secret-token-value");
      }
    });
  });

  describe("parseSessionCookieEnv", () => {
    const named = "d2lSessionVal=aaa; d2lSecureSessionVal=bbb";
    it.each([
      ["normalizes the named cookie-header form", named, named],
      ["normalizes the two-raw-values form", "aaa;bbb", named],
      // Base64 padding contains "=". Only a known cookie name signals the named form.
      ["normalizes the two-raw-values form when the second value has base64 padding", "abc;xyz==", "d2lSessionVal=abc; d2lSecureSessionVal=xyz=="],
      ["tolerates extra whitespace around semicolons and equals signs", " d2lSessionVal = aaa ;  d2lSecureSessionVal = bbb ", named],
    ])("%s", (_, input, expected) => {
      expect(parseSessionCookieEnv(input)).toBe(expected);
    });

    it("throws a clear error for garbage input", () => {
      expect(() => parseSessionCookieEnv("not-a-cookie-header")).toThrow("D2L_SESSION_COOKIE must be either");
    });
  });
});
