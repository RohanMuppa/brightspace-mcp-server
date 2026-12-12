import type { spawn as spawnChild, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runRepair } from "../../src/repair.js";
import { BROWSER_REPAIR_COMMAND, installChromium, launchWithBrowserRecovery } from "../../src/utils/browser-install.js";

function installer() {
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(), stdout: new EventEmitter() });
  let temp: string | undefined;
  const spawn = vi.fn((_command: string, _args: string[], { env }: SpawnOptions) => {
    temp = env?.TMPDIR;
    return child;
  });
  const install = () => installChromium({ cliPath: "/fixture/cli.js", spawnImpl: spawn as unknown as typeof spawnChild });
  function download() {
    if (!temp) return;
    const folder = join(temp, "playwright-download-fixture");
    mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, "chromium.zip"), Buffer.alloc(1024));
  }
  return { child, spawn, install, download, temp: () => temp };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Chromium repair on slow connections (#547)", () => {
  it("finishes a quiet transfer in one attempt even when 10% takes over two minutes", async () => {
    vi.useFakeTimers();
    const f = installer();
    const status = vi.fn().mockResolvedValueOnce({ headless: "missing", visible: false })
      .mockResolvedValue({ headless: "present", visible: true });
    const result = runRepair({ status, install: f.install });
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 30; i++) {
      f.download();
      await vi.advanceTimersByTimeAsync(50_000);
    }
    f.child.emit("close", 0);
    expect((await result).ok).toBe(true);
    expect(f.spawn).toHaveBeenCalledOnce();
    expect(f.child.kill).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledTimes(2);
    expect(existsSync(f.temp()!)).toBe(false);
  });

  it("relays progress to stderr and gives each stage time to finish", async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const f = installer();
    const result = f.install();
    await vi.advanceTimersByTimeAsync(110_000);
    f.child.stdout.emit("data", "100% of 314 MiB");
    await vi.advanceTimersByTimeAsync(20_000);
    f.child.emit("close", 0);
    expect(await result).toEqual({ ok: true });
    expect(stderr).toHaveBeenCalledWith("100% of 314 MiB");
    expect(f.child.kill).not.toHaveBeenCalled();
  });

  it.each(["success", "stall"])("allows a quiet transition between archives (%s)", async (next) => {
    vi.useFakeTimers();
    const f = installer();
    const result = f.install();
    f.download();
    await vi.advanceTimersByTimeAsync(120_000);
    rmSync(join(f.temp()!, "playwright-download-fixture"), { recursive: true });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.child.kill).not.toHaveBeenCalled();
    if (next === "success") f.child.emit("close", 0);
    else await vi.advanceTimersByTimeAsync(120_000);
    expect(await result).toMatchObject({ ok: next === "success" });
    expect(f.child.kill).toHaveBeenCalledTimes(next === "success" ? 0 : 1);
  });

  it("recognizes an archive downloaded and removed entirely between checks", async () => {
    vi.useFakeTimers();
    const f = installer();
    const result = f.install();
    f.download();
    rmSync(join(f.temp()!, "playwright-download-fixture"), { recursive: true });
    // Fake timers do not advance the filesystem clock.
    const finished = new Date(Date.now() + 110_000);
    utimesSync(f.temp()!, finished, finished);
    await vi.advanceTimersByTimeAsync(120_000);
    f.child.emit("close", 0);
    expect(await result).toEqual({ ok: true });
    expect(f.child.kill).not.toHaveBeenCalled();
  });

  it("stops a stalled transfer and explains the timeout with the scoped retry command", async () => {
    vi.useFakeTimers();
    const f = installer();
    const result = runRepair({ status: async () => ({ headless: "missing", visible: false }), install: f.install });
    await vi.advanceTimersByTimeAsync(0);
    f.download();
    await vi.advanceTimersByTimeAsync(240_000);
    expect(f.child.kill).toHaveBeenCalledWith("SIGKILL");
    const failure = await result;
    expect(failure.ok).toBe(false);
    expect(failure.message).toMatch(/timed out.*progress/i);
    expect(failure.message).toContain(BROWSER_REPAIR_COMMAND);
    expect(existsSync(f.temp()!)).toBe(false);
  });

  it("shares a failed attempt, permits a fresh retry and clears its timers on success", async () => {
    vi.useFakeTimers();
    const f = installer();
    const both = [f.install(), f.install()];
    f.child.emit("close", 17);
    expect(await Promise.all(both)).toEqual(Array(2).fill({ ok: false, message: expect.stringContaining("17") }));
    expect(f.spawn).toHaveBeenCalledOnce();
    const retry = f.install();
    f.child.emit("close", 0);
    expect(await retry).toEqual({ ok: true });
    expect(f.spawn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(f.child.kill).not.toHaveBeenCalled();
  });

  it("reports the same spawn error to concurrent callers and releases their temporary directory", async () => {
    let temp: string | undefined;
    const spawn = vi.fn((_command: string, _args: string[], { env }: SpawnOptions) => {
      temp = env?.TMPDIR;
      throw new Error("permission denied");
    });
    const options = { cliPath: "/fixture/cli.js", spawnImpl: spawn as unknown as typeof spawnChild };
    const results = await Promise.all([installChromium(options), installChromium(options)]);
    expect(results).toEqual(Array(2).fill({ ok: false, message: "permission denied" }));
    expect(spawn).toHaveBeenCalledOnce();
    expect(temp).toBeTruthy();
    expect(existsSync(temp!)).toBe(false);
  });

  it("keeps the installer reason for both repair and sign-in", async () => {
    const install = async () => ({ ok: false, message: "Playwright's installer exited with code 17." });
    const failure = await runRepair({ status: async () => ({ headless: "missing", visible: false }), install });
    expect(failure.message).toContain("code 17");
    await expect(launchWithBrowserRecovery(async () => { throw Error("Executable doesn't exist"); }, install, vi.fn()))
      .rejects.toThrow("code 17");
  });
});
