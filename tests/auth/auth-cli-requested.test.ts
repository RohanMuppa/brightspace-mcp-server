import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthCooldown } from "../../src/auth/auth-cooldown.js";

/**
 * The child AuthRunner spawns, run for real against a real pause file. Only the
 * browser is replaced, so the flag, the option and the pause check are covered
 * together without Chromium.
 */
const state = vi.hoisted(() => ({ directory: "", attempts: 0 }));

vi.mock("../../src/utils/config.js", () => ({
  loadConfig: async () => ({ baseUrl: "https://school.example", sessionDir: state.directory, headless: true, tokenTtl: 3600 }),
}));
vi.mock("../../src/utils/install-sites.js", () => ({ detectSkew: async () => undefined }));
vi.mock("../../src/utils/update-checker.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/utils/update-checker.js")>(),
  initUpdateChecker: async () => {}, peekUpdateNotice: () => undefined,
}));
vi.mock("../../src/auth/index.js", async () => {
  const { BrowserAuth } = await import("../../src/auth/browser-auth.js");
  // Replaced on the prototype: the real lock, pause check and save callback run.
  (BrowserAuth.prototype as any).attemptAuthentication = async () => {
    state.attempts += 1;
    return { accessToken: "synthetic" };
  };
  return { BrowserAuth, TokenManager: class { async setToken() {} } };
});

const argv = process.argv;

async function child(...flags: string[]) {
  vi.resetModules();
  process.argv = [argv[0], "auth-cli.js", ...flags];
  process.exitCode = undefined;
  await import("../../src/auth-cli.js");
  const exit = process.exitCode ?? 0;
  process.exitCode = undefined;
  return exit;
}

beforeEach(async () => {
  state.directory = await fs.mkdtemp(path.join(os.tmpdir(), "brightspace-requested-"));
  state.attempts = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  await new AuthCooldown(state.directory).recordMfaFailure();
});

afterEach(async () => {
  process.argv = argv;
  vi.restoreAllMocks();
  await fs.rm(state.directory, { recursive: true, force: true });
});

describe("the background sign-in child after a missed prompt", () => {
  it("stays paused when a data tool started it", async () => {
    expect(await child("--automatic")).toBe(3);
    expect(state.attempts).toBe(0);
  });

  it("signs in when the user asked for it, and ends the pause", async () => {
    expect(await child("--automatic", "--requested")).toBe(0);
    expect(state.attempts).toBe(1);
    await expect(new AuthCooldown(state.directory).assertAllowed()).resolves.toBeUndefined();
  });
});
