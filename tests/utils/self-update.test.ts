import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  passthroughFlags,
  shouldReexec,
  reexecLatestIfStale,
  REEXEC_SENTINEL,
  type ReexecDeps,
} from "../../src/utils/self-update.js";

/**
 * A stale auth CLI must re-run itself through the current release without
 * asking the user anything, and must never recurse or strand the user when
 * npx is unavailable.
 */

const okJson = (version: string) => ({
  ok: true,
  status: 200,
  json: async () => ({ version }),
});

/** A fake child process that exits with `code` on the next tick. */
function fakeChild(code: number | null, emit: "exit" | "error" = "exit") {
  const child = new EventEmitter() as EventEmitter & { unref?: () => void };
  queueMicrotask(() => {
    if (emit === "error") child.emit("error", new Error("ENOENT"));
    else child.emit("exit", code);
  });
  return child;
}

describe("passthroughFlags", () => {
  it("forwards option flags", () => {
    expect(passthroughFlags(["node", "auth-cli.js", "--automatic"])).toEqual(["--automatic"]);
  });

  it("drops positional arguments so the subcommand cannot be changed", () => {
    expect(passthroughFlags(["node", "auth-cli.js", "auth", "setup"])).toEqual([]);
    expect(passthroughFlags(["node", "auth-cli.js", "auth", "--automatic"])).toEqual(["--automatic"]);
  });
});

describe("shouldReexec", () => {
  const base = {
    env: {} as NodeJS.ProcessEnv,
    latest: "2.0.0",
    installedVersion: "1.0.0",
    runningFromNpxCache: false,
  };

  it("re-execs when a newer version exists", () => {
    expect(shouldReexec(base)).toBe(true);
  });

  it.each([
    ["never recurses into itself", { env: { [REEXEC_SENTINEL]: "1" } }],
    ["respects D2L_NO_UPDATE_CHECK", { env: { D2L_NO_UPDATE_CHECK: "1" } }],
    ["does nothing when npx already fetched latest", { runningFromNpxCache: true }],
    ["stays put when the registry is unreachable", { latest: null }],
  ])("%s", (_, overrides) => {
    expect(shouldReexec({ ...base, ...overrides })).toBe(false);
  });

  it("stays put when already current or ahead", () => {
    expect(shouldReexec({ ...base, latest: "1.0.0" })).toBe(false);
    expect(shouldReexec({ ...base, latest: "0.9.0" })).toBe(false);
  });
});

describe("reexecLatestIfStale", () => {
  function run(overrides: ReexecDeps, latest = "2.0.0") {
    return reexecLatestIfStale({
      env: {}, installedVersion: "1.2.6",
      fetchImpl: vi.fn(async () => okJson(latest)) as unknown as typeof fetch,
      ...overrides,
    });
  }

  function launch(platform: NodeJS.Platform, ...flags: string[]) {
    const spawnImpl = vi.fn<NonNullable<ReexecDeps["spawnImpl"]>>(() => fakeChild(0) as never);
    const code = run({ platform, argv: ["node", "auth-cli.js", ...flags], runningFromNpxCache: false, spawnImpl });
    return { code, spawnImpl };
  }

  it("runs the pinned latest command and returns the child's exit code", async () => {
    const { code, spawnImpl } = launch("darwin", "--verbose");
    expect(await code).toBe(0);
    const [command, args, options] = spawnImpl.mock.calls[0];
    expect(command).toBe("npx");
    expect(args).toEqual(["-y", "brightspace-mcp-server@latest", "auth", "--verbose"]);
    expect(options.env![REEXEC_SENTINEL]).toBe("1");
  });

  function spawnChild(spawn: () => EventEmitter) {
    return run({ argv: ["node", "auth-cli.js"], runningFromNpxCache: false, spawnImpl: vi.fn(spawn) as never });
  }

  it("propagates a non-zero exit code", async () => {
    expect(await spawnChild(() => fakeChild(3))).toBe(3);
  });

  it("falls back to running in place when npx cannot start", async () => {
    expect(await spawnChild(() => fakeChild(null, "error"))).toBeNull();
  });

  it("does not touch the network when opted out", async () => {
    const fetchImpl = vi.fn();
    const spawnImpl = vi.fn();
    expect(await run({ env: { D2L_NO_UPDATE_CHECK: "1" }, fetchImpl, spawnImpl })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["does not re-exec when it is already the re-executed child", { env: { [REEXEC_SENTINEL]: "1" } }],
    ["does not re-exec when already running from an npx cache", { runningFromNpxCache: true }],
  ])("%s", async (_, options) => {
    const spawnImpl = vi.fn();
    expect(await run({ ...options, spawnImpl })).toBeNull();
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  const automatic = (overrides: ReexecDeps) => run({
    argv: ["node", "auth-cli.js", "--automatic"], installedVersion: "3.7.2", runningFromNpxCache: false,
    ...overrides,
  }, "3.7.5");

  it("stays on this version when launched by the server for automatic sign-in", async () => {
    const spawnImpl = vi.fn();
    expect(await automatic({ spawnImpl })).toBeNull();
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("does not query the registry for automatic sign-in", async () => {
    const fetchImpl = vi.fn(async () => okJson("3.7.5")) as unknown as typeof fetch;
    await automatic({ fetchImpl, spawnImpl: vi.fn() });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses npx.cmd on Windows", async () => {
    const { code, spawnImpl } = launch("win32");
    await code;
    const [command, , options] = spawnImpl.mock.calls[0];
    expect(command).toBe("npx.cmd");
    expect(options.shell).toBe(true);
  });
});
