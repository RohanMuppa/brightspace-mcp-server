import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * A corrupt or permission-denied ~/.brightspace-mcp/config.json must not take
 * the whole server down at startup — env vars alone are a complete, if less
 * convenient, configuration. This file deliberately does NOT mock
 * config-store.js (unlike tests/utils/config.test.ts), so loadConfigStore()
 * runs for real over a temp HOME and JSON.parse genuinely throws the way it
 * would on a live machine. Idea from lmgveerhoek's fork (MIT).
 */

const fake = vi.hoisted(() => ({ password: vi.fn(), migrate: vi.fn() }));
vi.mock("dotenv", () => ({ default: { config: vi.fn() } }));
vi.mock("../../src/utils/secure-config.js", () => ({ resolveStoredPassword: fake.password }));
vi.mock("../../src/auth/legacy-state.js", () => ({ migrateLegacyState: fake.migrate }));

describe("loadConfig when config.json cannot be read", () => {
  let tmpHome: string;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
    for (const key of Object.keys(process.env).filter((key) => key.startsWith("D2L_"))) vi.stubEnv(key, undefined);
    fake.password.mockResolvedValue("native-password");
    fake.migrate.mockResolvedValue({ tokenState: "absent", browserState: "encrypted" });

    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "bsp-config-test-"));
    vi.stubEnv("HOME", tmpHome);
    vi.stubEnv("USERPROFILE", tmpHome);
    expect(os.homedir()).toBe(tmpHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it("falls back to environment variables and logs a warning instead of crashing", async () => {
    const configDir = path.join(os.homedir(), ".brightspace-mcp");
    fs.mkdirSync(configDir, { recursive: true });
    const configFile = path.join(configDir, "config.json");
    fs.writeFileSync(configFile, "{ this is not valid json");

    vi.stubEnv("D2L_BASE_URL", "https://school.example");
    vi.stubEnv("D2L_USERNAME", "alice");

    const warn = vi.spyOn(console, "error").mockImplementation(() => {});

    const { loadConfig } = await import("../../src/utils/config.js");
    const config = await loadConfig();

    expect(config.baseUrl).toBe("https://school.example");
    expect(config.username).toBe("alice");
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`WARN.*${configFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
    );

    warn.mockRestore();
  });

  it("treats syntactically valid non-object roots as unreadable settings", async () => {
    vi.stubEnv("DO_NOT_TRACK", undefined);
    vi.stubEnv("D2L_ANONYMOUS_TELEMETRY", undefined);
    vi.stubEnv("D2L_BASE_URL", "https://school.example");

    const { getConfigStorePath, loadConfigStore } = await import("../../src/utils/config-store.js");
    const { loadConfig } = await import("../../src/utils/config.js");
    const { readExistingConfig, buildConfigToSave } = await import("../../src/setup/config.js");
    const configFile = getConfigStorePath();
    expect(configFile).toBe(path.join(tmpHome, ".brightspace-mcp", "config.json"));
    fs.mkdirSync(path.dirname(configFile), { recursive: true });

    const answers = { baseUrl: "https://school.example", username: "fixture-user", headless: true };
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const results: string[] = [];
      for (const raw of ["null", "[]", "0", "false", '"fixture"']) {
        fs.writeFileSync(configFile, raw);
        let root = "accepted";
        try {
          loadConfigStore();
        } catch (error) {
          expect(error).toBeInstanceOf(TypeError);
          expect((error as Error).message).toBe("Configuration must contain a JSON object.");
          root = "rejected";
        }
        warn.mockClear();
        const config = await loadConfig({ credentials: false });
        expect(config.baseUrl).toBe(answers.baseUrl);
        expect(config.username).toBeUndefined();
        expect(config.password).toBeUndefined();
        expect(config.totpUri).toBeUndefined();
        expect(config.telemetryExtras).toBeUndefined();
        const warned = warn.mock.calls.some(([line]) =>
          typeof line === "string" && line.startsWith("[config] WARN:") && line.includes("Configuration must contain a JSON object.")
        );
        const existing = readExistingConfig();
        const saved = buildConfigToSave(existing, answers);
        results.push([
          root, warned ? "warn" : "quiet", config.telemetry ? "on" : "off",
          existing?.telemetryConsent === false ? "false" : "unset",
          saved.telemetryInstallation ?? "unset", saved.telemetryConsent === false ? "false" : "unset",
        ].join("/"));
      }
      expect(fake.password).not.toHaveBeenCalled();
      expect(fake.migrate).not.toHaveBeenCalled();
      expect(results.join("|")).toBe(Array(5).fill("rejected/warn/off/false/existing/false").join("|"));
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps missing, valid-object and syntax-corrupt settings on their existing paths", async () => {
    vi.stubEnv("DO_NOT_TRACK", undefined);
    vi.stubEnv("D2L_ANONYMOUS_TELEMETRY", undefined);
    vi.stubEnv("D2L_BASE_URL", "https://school.example");

    const { getConfigStorePath, loadConfigStore } = await import("../../src/utils/config-store.js");
    const { loadConfig } = await import("../../src/utils/config.js");
    const { readExistingConfig, buildConfigToSave } = await import("../../src/setup/config.js");
    const configFile = getConfigStorePath();
    expect(configFile).toBe(path.join(tmpHome, ".brightspace-mcp", "config.json"));
    fs.mkdirSync(path.dirname(configFile), { recursive: true });

    const answers = { baseUrl: "https://school.example", username: "fixture-user", headless: true };
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(fs.existsSync(configFile)).toBe(false);
      expect(readExistingConfig()).toBeNull();
      expect((await loadConfig({ credentials: false })).telemetry).toBe(true);
      expect(buildConfigToSave(null, answers).telemetryInstallation).toBe("new");

      const controls = [
        { settings: {}, telemetry: true },
        { settings: { telemetryConsent: false }, telemetry: false },
        { settings: { telemetryConsent: true }, telemetry: true },
        { settings: { telemetryConsent: "not-a-boolean" }, telemetry: false },
      ];
      for (const { settings, telemetry } of controls) {
        fs.writeFileSync(configFile, JSON.stringify(settings));
        warn.mockClear();
        const config = await loadConfig({ credentials: false });
        expect(config.baseUrl).toBe(answers.baseUrl);
        expect(config.telemetry).toBe(telemetry);
        expect(warn.mock.calls.some(([line]) => typeof line === "string" && line.startsWith("[config] WARN:"))).toBe(false);
        expect(loadConfigStore()).toEqual(settings);
        const existing = readExistingConfig();
        expect(existing).toEqual(settings);
        const saved = buildConfigToSave(existing, answers);
        expect(saved.telemetryInstallation).toBe("existing");
        expect(saved.telemetryConsent).toBe(settings.telemetryConsent);
      }

      fs.writeFileSync(configFile, "{");
      warn.mockClear();
      expect(() => loadConfigStore()).toThrow(SyntaxError);
      expect((await loadConfig({ credentials: false })).telemetry).toBe(false);
      expect(warn.mock.calls.some(([line]) => typeof line === "string" && line.startsWith("[config] WARN:"))).toBe(true);
      const unreadable = readExistingConfig();
      expect(unreadable).toEqual({ telemetryConsent: false });
      expect(buildConfigToSave(unreadable, answers)).toMatchObject({ telemetryInstallation: "existing", telemetryConsent: false });
      expect(fake.password).not.toHaveBeenCalled();
      expect(fake.migrate).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
