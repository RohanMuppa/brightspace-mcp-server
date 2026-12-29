import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOGOUT_COMMAND } from "../../src/utils/commands.js";

/** The entry-point routing only. There is no real config, browser, session, update or logout. */
const fixture = vi.hoisted(() => ({
  env: vi.fn(),
  readConfig: vi.fn(),
  update: vi.fn(),
  skew: vi.fn(),
  handoff: vi.fn(async () => 17),
  choose: vi.fn<(argv: string[]) => Promise<"everywhere" | "this_computer" | undefined>>(),
  logout: vi.fn(async () => 0),
  browser: vi.fn(),
  tokens: vi.fn(),
}));
vi.mock("dotenv", () => ({ default: { config: fixture.env } }));
vi.mock("../../src/utils/config.js", () => ({ loadConfig: fixture.readConfig }));
vi.mock("../../src/auth/index.js", () => ({ BrowserAuth: fixture.browser, TokenManager: fixture.tokens }));
vi.mock("../../src/auth/sso-flow.js", () => ({ MfaApprovalError: class extends Error {}, UnsupportedAuthenticationError: class extends Error {} }));
vi.mock("../../src/auth/legacy-profile.js", () => ({ retireLegacyProfile: vi.fn() }));
vi.mock("../../src/auth/auth-phases.js", () => ({ formatPhaseMarker: vi.fn() }));
vi.mock("../../src/auth/auth-lock.js", () => ({ AuthenticationInProgressError: class extends Error {} }));
vi.mock("../../src/auth/mfa-challenge.js", () => ({ AUTOMATIC_PENDING_MARKER: "", MFA_HELD_MARKER: "", challengeMarker: vi.fn(), relayedLockLines: vi.fn() }));
vi.mock("../../src/auth/logout.js", () => {
  class LogoutUsageError extends Error {
    constructor() {
      super(`Use --this-computer or --everywhere, not both.\nUsage: ${LOGOUT_COMMAND} [--this-computer | --everywhere]`);
    }
  }
  fixture.choose.mockImplementation(async argv => {
    const everywhere = argv.includes("--everywhere");
    const local = argv.includes("--this-computer");
    if (everywhere && local) throw new LogoutUsageError();
    return everywhere ? "everywhere" : local ? "this_computer" : undefined;
  });
  return { chooseLogoutScope: fixture.choose, LogoutUsageError, runLogout: fixture.logout };
});
vi.mock("../../src/utils/dev-activity.js", () => ({ configureDevActivity: vi.fn() }));
vi.mock("../../src/utils/update-checker.js", () => ({ initUpdateChecker: fixture.update, peekUpdateNotice: vi.fn() }));
vi.mock("../../src/utils/self-update.js", () => ({ reexecLatestIfStale: fixture.handoff }));
vi.mock("../../src/utils/install-sites.js", () => ({ detectSkew: fixture.skew }));
vi.mock("../../src/utils/browser-install.js", () => ({ BrowserInstallError: class extends Error {} }));
vi.mock("../../src/auth/error-cause.js", () => ({ causeSummaries: vi.fn() }));
vi.mock("../../src/auth/auth-exit-code.js", () => ({ authExitCode: vi.fn() }));

const originalArgv = process.argv;
const previousCode = process.exitCode;
const usage = `--this-computer and --everywhere require --logout.\nUsage: ${LOGOUT_COMMAND} [--this-computer | --everywhere]`;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
});
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = previousCode;
  vi.restoreAllMocks();
});

async function run(...flags: string[]) {
  vi.resetModules();
  process.argv = ["node", "auth-cli-fixture.js", ...flags];
  await import("../../src/auth-cli.js");
  return process.exitCode;
}

describe("auth CLI scope input", () => {
  it("refuses the local scope without logout before sign-in", async () => {
    expect(await run("--this-computer")).toBe(2);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(usage);
    expect(fixture.handoff).not.toHaveBeenCalled();
    expect(fixture.choose).not.toHaveBeenCalled();
    expect(fixture.logout).not.toHaveBeenCalled();
    expect(fixture.readConfig).not.toHaveBeenCalled();
    expect(fixture.browser).not.toHaveBeenCalled();
    expect(fixture.tokens).not.toHaveBeenCalled();
  });

  it("refuses the everywhere scope without logout before sign-in", async () => {
    expect(await run("--everywhere")).toBe(2);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(usage);
    expect(fixture.handoff).not.toHaveBeenCalled();
    expect(fixture.choose).not.toHaveBeenCalled();
    expect(fixture.logout).not.toHaveBeenCalled();
    expect(fixture.readConfig).not.toHaveBeenCalled();
    expect(fixture.update).not.toHaveBeenCalled();
    expect(fixture.skew).not.toHaveBeenCalled();
  });

  it("refuses either scope even with both flags when logout is missing", async () => {
    expect(await run("--everywhere", "--this-computer")).toBe(2);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(usage);
    expect(fixture.handoff).not.toHaveBeenCalled();
    expect(fixture.logout).not.toHaveBeenCalled();
  });

  it("refuses a scope without logout even with another ordinary auth flag", async () => {
    expect(await run("--verify-only", "--everywhere")).toBe(2);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(usage);
    expect(fixture.handoff).not.toHaveBeenCalled();
    expect(fixture.choose).not.toHaveBeenCalled();
    expect(fixture.logout).not.toHaveBeenCalled();
    expect(fixture.readConfig).not.toHaveBeenCalled();
  });

  it("preserves ordinary auth's routing to the mocked update handoff", async () => {
    expect(await run()).toBe(17);
    expect(fixture.handoff).toHaveBeenCalledTimes(1);
    expect(fixture.readConfig).not.toHaveBeenCalled();
    expect(fixture.logout).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("preserves ordinary verify-only routing", async () => {
    expect(await run("--verify-only")).toBe(17);
    expect(fixture.handoff).toHaveBeenCalledTimes(1);
    expect(fixture.choose).not.toHaveBeenCalled();
    expect(fixture.logout).not.toHaveBeenCalled();
    expect(fixture.readConfig).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("preserves the automatic and requested sign-in route", async () => {
    expect(await run("--automatic", "--requested")).toBe(17);
    expect(fixture.handoff).toHaveBeenCalledTimes(1);
    expect(fixture.logout).not.toHaveBeenCalled();
    expect(fixture.readConfig).not.toHaveBeenCalled();
  });

  it("preserves exact flag matching for non-scope strings", async () => {
    expect(await run("--everywhere=fixture")).toBe(17);
    expect(fixture.handoff).toHaveBeenCalledTimes(1);
    expect(fixture.logout).not.toHaveBeenCalled();
  });

  it("preserves explicit logout scope routing without a sign-in handoff", async () => {
    expect(await run("--logout", "--everywhere")).toBe(0);
    expect(fixture.choose).toHaveBeenCalledTimes(1);
    expect(fixture.choose.mock.calls[0][0]).toEqual(process.argv);
    expect(fixture.logout).toHaveBeenCalledWith({ scope: "everywhere" });
    expect(fixture.handoff).not.toHaveBeenCalled();
    expect(fixture.readConfig).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("preserves the local logout flag and the usual scope argument", async () => {
    expect(await run("--logout", "--this-computer")).toBe(0);
    expect(fixture.choose).toHaveBeenCalledTimes(1);
    expect(fixture.logout).toHaveBeenCalledWith({ scope: "this_computer" });
    expect(fixture.handoff).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("preserves plain logout routing", async () => {
    expect(await run("--logout")).toBe(0);
    expect(fixture.choose).toHaveBeenCalledTimes(1);
    expect(fixture.logout).toHaveBeenCalledWith({ scope: undefined });
    expect(fixture.handoff).not.toHaveBeenCalled();
  });

  it("preserves the conflicting scope usage when logout is present", async () => {
    expect(await run("--logout", "--this-computer", "--everywhere")).toBe(2);
    expect(fixture.choose).toHaveBeenCalledTimes(1);
    expect(fixture.logout).not.toHaveBeenCalled();
    expect(fixture.handoff).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(`Use --this-computer or --everywhere, not both.\nUsage: ${LOGOUT_COMMAND} [--this-computer | --everywhere]`);
  });
});
