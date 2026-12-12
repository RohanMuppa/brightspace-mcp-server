import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import { AuthProcessError, AuthRunner, claimChallengeInstructions } from "../../src/auth/auth-runner.js";
import { devActivity } from "../../src/utils/dev-activity.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn(), execFileSync: vi.fn() }));
vi.mock("../../src/utils/logger.js", () => ({ log: vi.fn() }));
vi.mock("../../src/utils/dev-activity.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/utils/dev-activity.js")>(), devActivity: vi.fn(),
}));

// Every child a test creates, so afterEach can close the ones a test leaves
// running. A child that never closes keeps its process "exit" listener.
const children: EventEmitter[] = [];

function mockChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 12345, stderr: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(),
  });
  children.push(child);
  return child;
}

/** Track whether and how a call has settled, without awaiting it. */
function track<T>(call: Promise<T>) {
  const state = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  call.then((value) => { state.settled = true; state.value = value; }, (error: unknown) => { state.settled = true; state.error = error; });
  return state;
}

describe("AuthRunner", () => {
  let child: ReturnType<typeof mockChild>;
  let kill: ReturnType<typeof vi.spyOn>;
  let exitListeners: number;

  beforeEach(() => {
    exitListeners = process.listenerCount("exit");
    vi.useFakeTimers();
    child = mockChild();
    vi.mocked(spawn).mockReturnValue(child as never);
    vi.mocked(execFileSync).mockReturnValue("12345 100\n12346 12345\n12347 12346\n99999 100\n" as never);
    kill = vi.spyOn(process, "kill").mockReturnValue(true);
  });

  afterEach(() => {
    // Closing an already-finished child is a no-op in AuthRunner.
    for (const leftover of children.splice(0)) leftover.emit("close", 0);
    expect(process.listenerCount("exit")).toBe(exitListeners);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /**
   * A child answering its own verification code (an authenticator enrollment
   * is saved) reports AUTH_AUTOMATIC_PENDING instead of a challenge marker:
   * there is nothing on anyone's phone to approve, so no caller may be told to
   * go approve one. Ported from ElliotDrel/brightspace-mcp-server
   * (branch codex/purdue-totp, PR #54) and adapted to the file-based challenge
   * relay this repo gained in #201.
   */
  it("waits out an automatic code sign-in without announcing a phone challenge", async () => {
    const announce = vi.fn();
    const result = new AuthRunner().run(announce);
    child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
    await vi.advanceTimersByTimeAsync(2000);
    child.emit("close", 0);
    expect(await result).toBe(true);
    expect(announce).not.toHaveBeenCalled();
  });

  it("keeps an automatic sign-in alive past the caller window and joins it on retry", async () => {
    const runner = new AuthRunner();
    // Joinable even with no onChallenge: nothing has to be relayed to anyone.
    const failure = expect(runner.run()).rejects.toMatchObject({ kind: "automaticPending", numberMatch: undefined });
    child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
    await vi.advanceTimersByTimeAsync(45000);
    await failure;
    expect(kill).not.toHaveBeenCalled();
    const retry = runner.run();
    child.emit("close", 0);
    expect(await retry).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  // Issue #229: the caller waiting on the automatic sign-in is answered with
  // the number the moment it falls back to one, not when its 45 s poll ends.
  it("upgrades automatic progress to a real challenge at once when one appears", async () => {
    const runner = new AuthRunner();
    const answer = track(runner.run());
    child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
    await vi.advanceTimersByTimeAsync(1000);
    expect(answer.settled).toBe(false);
    child.stdout.write("MFA_NUMBER:47\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(answer.error).toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("bounds late automatic progress to the call budget and lets a retry join", async () => {
    const runner = new AuthRunner();
    const announce = vi.fn();
    const failure = expect(runner.run(announce)).rejects.toMatchObject({ kind: "automaticPending" });
    await vi.advanceTimersByTimeAsync(30000);
    child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
    await vi.advanceTimersByTimeAsync(25000);
    await failure;
    expect(announce).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    const retry = runner.run(announce);
    child.emit("close", 0);
    expect(await retry).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  /**
   * Microsoft refuses a new prompt for an account while an earlier one is
   * still open (UserAuthFailedDuplicateRequest, seen live 2026-10-25), and
   * shows a "Verify your identity" list instead. The child reports that as
   * AUTH_MFA_HELD, so callers hear the real wait, not "still starting".
   */
  it("answers mfaHeld at once when Microsoft holds the prompt, then upgrades a retry to the number", async () => {
    const runner = new AuthRunner();
    const failure = expect(runner.run()).rejects.toMatchObject({ kind: "mfaHeld", numberMatch: undefined });
    child.stdout.write("AUTH_MFA_HELD\n");
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    const retry = track(runner.run());
    await vi.advanceTimersByTimeAsync(1000);
    expect(retry.settled).toBe(false);
    child.stdout.write("MFA_NUMBER:52\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(retry.error).toMatchObject({ kind: "mfaPending", numberMatch: "52" });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("replaces a hold with a challenge that has no number", async () => {
    const runner = new AuthRunner();
    const failure = expect(runner.run()).rejects.toMatchObject({ kind: "mfaHeld" });
    child.stdout.write("AUTH_MFA_HELD\n");
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    const retry = track(runner.run());
    await vi.advanceTimersByTimeAsync(1000);
    child.stdout.write("MFA_PENDING\n");
    await vi.advanceTimersByTimeAsync(45000);
    expect(retry.error).toMatchObject({ kind: "mfaPending" });
  });

  it("reports a sign-in that ran out of time while held as mfaHeld, not unsupported", async () => {
    const runner = new AuthRunner();
    const failure = expect(runner.run()).rejects.toMatchObject({ kind: "mfaHeld" });
    child.stdout.write("AUTH_MFA_HELD\n");
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    const retry = expect(runner.run()).rejects.toMatchObject({ kind: "mfaHeld" });
    await vi.advanceTimersByTimeAsync(1000);
    child.emit("close", 4);
    await retry;
  });

  it("answers automaticPending, not busy, when another process is signing in automatically", async () => {
    const runner = new AuthRunner();
    const failure = expect(runner.run()).rejects.toMatchObject({ kind: "automaticPending" });
    child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
    await vi.advanceTimersByTimeAsync(1);
    child.emit("close", 2);
    await failure;
  });

  it("runs automatic authentication and forwards complete MFA lines", async () => {
    const progress = vi.fn();
    const runner = new AuthRunner({ onProgress: progress });
    const result = runner.run();
    child.stderr.write("MFA number: ");
    child.stderr.write("42\nWaiting for approval\n");
    child.emit("close", 0);

    expect(await result).toBe(true);
    expect(spawn).toHaveBeenCalledWith(process.execPath,
      [expect.stringContaining("auth-cli.js"), "--automatic"],
      expect.objectContaining({ cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] }));
    expect(progress.mock.calls).toEqual([["MFA number: 42"], ["Waiting for approval"]]);
  });

  describe("automatic child browser visibility", () => {
    const original = process.env.D2L_HEADLESS;
    afterEach(() => {
      if (original === undefined) delete process.env.D2L_HEADLESS;
      else process.env.D2L_HEADLESS = original;
    });

    it("runs the automatic child headless when no environment override is set", () => {
      delete process.env.D2L_HEADLESS;
      void new AuthRunner().run().catch(() => { });

      expect(vi.mocked(spawn).mock.calls[0][2]?.env?.D2L_HEADLESS).toBe("true");
    });

    it("keeps an explicit D2L_HEADLESS=false override for the automatic child", () => {
      process.env.D2L_HEADLESS = "false";
      void new AuthRunner().run().catch(() => { });

      expect(vi.mocked(spawn).mock.calls[0][2]?.env?.D2L_HEADLESS).toBe("false");
    });

    it("hides the automatic child's console window on Windows", () => {
      void new AuthRunner().run().catch(() => { });

      expect(vi.mocked(spawn).mock.calls[0][2]).toMatchObject({ windowsHide: true });
    });
  });

  it("joins the login already in flight instead of spawning a second child", async () => {
    const runner = new AuthRunner();
    const first = runner.run();
    const second = runner.run();

    expect(spawn).toHaveBeenCalledTimes(1);
    child.emit("close", 0);

    expect(await first).toBe(true);
    expect(await second).toBe(true);
  });

  it("hands the same failure to every caller that joined", async () => {
    const runner = new AuthRunner();
    const first = expect(runner.run()).rejects.toMatchObject({ kind: "cooldown" });
    const second = expect(runner.run()).rejects.toMatchObject({ kind: "cooldown" });
    child.emit("close", 3);
    await Promise.all([first, second]);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("starts a fresh login after a failed one rather than replaying it", async () => {
    const runner = new AuthRunner();
    const failed = expect(runner.run()).rejects.toMatchObject({ kind: "failed" });
    child.emit("close", 1);
    await failed;

    child = mockChild();
    vi.mocked(spawn).mockReturnValue(child as never);
    const retry = runner.run();
    child.emit("close", 0);

    expect(await retry).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it.each([[2, "busy"], [3, "cooldown"], [4, "unsupported"], [5, "secureStorage"], [6, "transport"], [1, "failed"], [7, "cooldown"], [8, "browserInstall"], [9, "dependencyMissing"]])(
    "preserves child exit %s as a %s error", async (code, kind) => {
      const result = new AuthRunner().run();
      const failure = expect(result).rejects.toMatchObject({ kind });
      child.emit("close", code);
      await failure;
    },
  );

  it("retries once by itself when the sign-in page jams before anything reached the user", async () => {
    const result = new AuthRunner().run();
    child.emit("close", 10);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(2);

    child.emit("close", 0);
    expect(await result).toBe(true);
  });

  it("reports stuck after the one retry is stuck too, without a third attempt", async () => {
    const result = new AuthRunner().run();
    const failure = expect(result).rejects.toMatchObject({ kind: "stuck" });
    child.emit("close", 10);
    await vi.advanceTimersByTimeAsync(0);
    child.emit("close", 10);
    await failure;
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("does not retry a stuck sign-in that already showed a number, so no second prompt is sent", async () => {
    const result = new AuthRunner().run();
    const failure = expect(result).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await failure;
    child.emit("close", 10);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("parses the MFA_NUMBER stdout marker into the mfaPending error, not the logs", async () => {
    const result = new AuthRunner().run();
    const failure = expect(result).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("some progress line\n");
    child.stdout.write("MFA_NUMBER:47\n");
    child.emit("close", 7);
    await failure;
  });

  it("never treats a malformed marker as structured data", async () => {
    const result = new AuthRunner().run();
    const failure = expect(result).rejects.toMatchObject({ kind: "mfaPending", numberMatch: undefined });
    child.stdout.write("MFA_NUMBER:not-a-number\n");
    child.stdout.write("MFA_PENDING\n");
    await failure;
  });

  it("settles run() early on the MFA_NUMBER marker without killing or timing out the child", async () => {
    const result = new AuthRunner().run();
    const failure = expect(result).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await failure;

    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });

  it("settles run() early on the number-less MFA_PENDING marker", async () => {
    const result = new AuthRunner().run();
    const failure = expect(result).rejects.toMatchObject({ kind: "mfaPending", numberMatch: undefined });
    child.stdout.write("MFA_PENDING\n");
    await failure;

    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("joins the background child after an early MFA_NUMBER answer instead of spawning again", async () => {
    const first = new AuthRunner();
    const firstResult = first.run();
    const firstFailure = expect(firstResult).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await firstFailure;
    // A real retry comes after the model has answered, past SIBLING_GRACE_MS.
    await vi.advanceTimersByTimeAsync(2000);

    const second = first.run();
    child.emit("close", 0);

    expect(await second).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  // The child's MFA loop gave up (exit 7) and recorded the cooldown: telling
  // the caller still polling to enter a number that no longer works, then
  // answering its next call with the cooldown, contradicted itself (#229).
  it("gives a joined caller the cooldown, not the stale number, when the background child's MFA loop gives up", async () => {
    const runner = new AuthRunner();
    const firstResult = runner.run();
    const firstFailure = expect(firstResult).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await firstFailure;
    // A real retry comes after the model has answered, past SIBLING_GRACE_MS.
    await vi.advanceTimersByTimeAsync(2000);

    const second = runner.run();
    const secondFailure = expect(second).rejects.toMatchObject({ kind: "cooldown", numberMatch: undefined });
    child.stdout.write("MFA_NUMBER:47\n");
    await vi.advanceTimersByTimeAsync(0);
    child.emit("close", 7);
    await secondFailure;
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("still kills a background child on its timeout after an early MFA answer", async () => {
    // The timeout is set below the 45-second abandonment window so this pins
    // the timeout alone; a caller nobody returns to is stopped sooner (see
    // "a background sign-in nobody is waiting on").
    const runner = new AuthRunner({ timeoutMs: 30000 });
    const firstResult = runner.run();
    const firstFailure = expect(firstResult).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await firstFailure;

    // Advance past the parent timeout firing (SIGTERM already sent) but
    // before its 5s kill-grace elapses, then join: the child's real timeout
    // settles sooner than this joiner's own poll window, so it should observe
    // "timeout" directly rather than a re-answered mfaPending.
    await vi.advanceTimersByTimeAsync(30000 + 3000);
    if (process.platform !== "win32") expect(kill).toHaveBeenCalledWith(-child.pid, "SIGTERM");
    const joined = runner.run();
    const joinedFailure = expect(joined).rejects.toMatchObject({ kind: "timeout" });
    await vi.advanceTimersByTimeAsync(2000); // the remaining 2s of the 5s kill grace
    await joinedFailure;
    if (process.platform !== "win32") expect(kill).toHaveBeenCalledWith(-child.pid, "SIGKILL");
  });

  it("re-answers a joiner with the same challenge once the 45-second poll window lapses while the child still runs", async () => {
    const runner = new AuthRunner();
    const first = runner.run();
    const firstFailure = expect(first).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await firstFailure;
    // A real retry comes after the model has answered, past SIBLING_GRACE_MS.
    await vi.advanceTimersByTimeAsync(2000);

    const second = runner.run();
    const secondFailure = expect(second).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    await vi.advanceTimersByTimeAsync(45000);
    await secondFailure;

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("re-answers a joiner with a changed number after a later MFA_NUMBER marker", async () => {
    // Fix for the 2026-09-30 incident: once the child's own MFA loop
    // re-announces a changed number (purdue-sso.ts's Fix 1) by printing a
    // fresh MFA_NUMBER marker, a later join must surface that new number
    // instead of the stale one from the early answer.
    const runner = new AuthRunner();
    const first = runner.run();
    const firstFailure = expect(first).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "42" });
    child.stdout.write("MFA_NUMBER:42\n");
    await firstFailure;

    child.stdout.write("MFA_NUMBER:73\n");

    const second = runner.run();
    const secondFailure = expect(second).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "73" });
    await vi.advanceTimersByTimeAsync(45000);
    await secondFailure;

    expect(spawn).toHaveBeenCalledTimes(1);
  });

  // Issue #229: Entra's number expired and the child asked for a new one.
  // The user is approving the old one, so a retry already polling hears the
  // new number at once instead of when its 45-second wait ends.
  it("answers a polling joiner at once when the background child reports a changed number", async () => {
    const runner = new AuthRunner();
    const first = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "42" });
    child.stdout.write("MFA_NUMBER:42\n");
    await first;
    await vi.advanceTimersByTimeAsync(2000);

    const second = track(runner.run());
    await vi.advanceTimersByTimeAsync(10000);
    expect(second.settled).toBe(false);
    child.stdout.write("MFA_NUMBER:73\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(second.error).toMatchObject({ kind: "mfaPending", numberMatch: "73", duplicate: false });

    // Told 73 now, the next retry waits on it as usual.
    await vi.advanceTimersByTimeAsync(2000);
    const third = track(runner.run());
    await vi.advanceTimersByTimeAsync(30000);
    expect(third.settled).toBe(false);
    child.emit("close", 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(third.value).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("answers a retry at once with a number that changed after the last answer", async () => {
    const runner = new AuthRunner();
    const first = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "42" });
    child.stdout.write("MFA_NUMBER:42\n");
    await first;
    await vi.advanceTimersByTimeAsync(2000);
    child.stdout.write("MFA_NUMBER:73\n");
    await vi.advanceTimersByTimeAsync(5000);

    const retry = track(runner.run());
    await vi.advanceTimersByTimeAsync(0);
    expect(retry.error).toMatchObject({ kind: "mfaPending", numberMatch: "73" });
  });

  it("keeps a polling joiner waiting when the child repeats the number it was told", async () => {
    const runner = new AuthRunner();
    const first = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "42" });
    child.stdout.write("MFA_NUMBER:42\n");
    await first;
    await vi.advanceTimersByTimeAsync(2000);

    const second = track(runner.run());
    child.stdout.write("MFA_NUMBER:42\n");
    child.stdout.write("MFA_PENDING\n");
    await vi.advanceTimersByTimeAsync(30000);
    expect(second.settled).toBe(false);
  });

  it("resolves a joiner early when the background child closes within the poll window", async () => {
    const runner = new AuthRunner();
    const first = runner.run();
    const firstFailure = expect(first).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await firstFailure;
    // A real retry comes after the model has answered, past SIBLING_GRACE_MS.
    await vi.advanceTimersByTimeAsync(2000);

    const second = runner.run();
    await vi.advanceTimersByTimeAsync(2000);
    child.emit("close", 0);

    expect(await second).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  // The client that cannot show a progress message (Claude Desktop sends no
  // progress token) relays the number, then calls again. That retry is the
  // poll: it must keep waiting while the user types the number into their
  // phone, not re-answer after a few seconds and make the model ask the user
  // to confirm by hand.
  it("keeps a joiner without onChallenge waiting most of a minute and resolves when the approval lands", async () => {
    const runner = new AuthRunner();
    const first = runner.run();
    const firstFailure = expect(first).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await firstFailure;
    // A real retry comes after the model has answered, past SIBLING_GRACE_MS.
    await vi.advanceTimersByTimeAsync(2000);

    let settled = false;
    const second = runner.run();
    void second.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(44000);
    expect(settled).toBe(false);

    child.emit("close", 0);
    expect(await second).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("rejects a caller that joined before any marker as soon as one arrives, without waiting for close", async () => {
    const runner = new AuthRunner();
    const first = runner.run();
    const second = runner.run(); // joins the same in-flight login before any marker
    const firstFailure = expect(first).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    const secondFailure = expect(second).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await Promise.all([firstFailure, secondFailure]);

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("spawns a fresh child once the background child from an early answer has closed", async () => {
    const runner = new AuthRunner();
    const firstResult = runner.run();
    const firstFailure = expect(firstResult).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
    child.stdout.write("MFA_NUMBER:47\n");
    await firstFailure;
    // A real retry comes after the model has answered, past SIBLING_GRACE_MS.
    await vi.advanceTimersByTimeAsync(2000);

    const second = runner.run();
    child.emit("close", 0);
    expect(await second).toBe(true);

    child = mockChild();
    vi.mocked(spawn).mockReturnValue(child as never);
    const third = runner.run();
    child.emit("close", 0);
    expect(await third).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("allows five minutes of MFA plus preflight before timing out", async () => {
    const runner = new AuthRunner();
    void runner.run().catch(() => { });
    await vi.advanceTimersByTimeAsync(6 * 60000);
    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    const joined = runner.run();
    child.emit("close", 0);
    expect(await joined).toBe(true);
  });

  describe("a sign-in that has not reached MFA by the end of the call budget", () => {
    it("answers the caller 55 seconds into the call that it is still signing in", async () => {
      const result = new AuthRunner().run();
      const failure = expect(result).rejects.toMatchObject({ kind: "inProgress" });
      await vi.advanceTimersByTimeAsync(55000);
      await failure;
    });

    it("is still waiting just before 55 seconds into the call", async () => {
      let settled = false;
      void new AuthRunner().run().then(() => { settled = true; }, () => { settled = true; });
      await vi.advanceTimersByTimeAsync(54000);

      expect(settled).toBe(false);
    });

    it("keeps the sign-in running in the background", async () => {
      const result = new AuthRunner().run();
      const failure = expect(result).rejects.toMatchObject({ kind: "inProgress" });
      await vi.advanceTimersByTimeAsync(55000);
      await failure;

      expect(kill).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    });

    it("lets the next call join that same sign-in and answer with its challenge", async () => {
      const runner = new AuthRunner();
      const first = expect(runner.run()).rejects.toMatchObject({ kind: "inProgress" });
      await vi.advanceTimersByTimeAsync(55000);
      await first;

      const second = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
      child.stdout.write("MFA_NUMBER:47\n");
      await second;

      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("bounds a caller who would otherwise poll for the approval", async () => {
      const onChallenge = vi.fn();
      const result = new AuthRunner().run(onChallenge);
      const failure = expect(result).rejects.toMatchObject({ kind: "inProgress" });
      await vi.advanceTimersByTimeAsync(55000);
      await failure;

      expect(onChallenge).not.toHaveBeenCalled();
    });
  });

  describe("recovery correlation", () => {
    it("joins each of two interleaved recoveries' child to exactly one parent", async () => {
      const firstChild = child;
      const secondChild = mockChild();
      vi.mocked(spawn).mockReturnValueOnce(firstChild as never).mockReturnValueOnce(secondChild as never);
      const first = new AuthRunner().run();
      const second = new AuthRunner().run();
      secondChild.stdout.write("MFA_NUMBER:11\n");
      firstChild.stdout.write("MFA_NUMBER:22\n");
      await expect(first).rejects.toMatchObject({ kind: "mfaPending" });
      await expect(second).rejects.toMatchObject({ kind: "mfaPending" });
      firstChild.emit("close", 0);
      secondChild.emit("close", 0);
      await vi.advanceTimersByTimeAsync(0);

      const childIds = vi.mocked(spawn).mock.calls.map(([, , options]) => options?.env?.D2L_RECOVERY_ID);
      expect(childIds).toHaveLength(2);
      expect(childIds[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(childIds[1]).toMatch(/^[0-9a-f-]{36}$/);
      expect(childIds[0]).not.toBe(childIds[1]);
      for (const recoveryId of childIds) {
        const parentEvents = vi.mocked(devActivity).mock.calls
          .filter(([, fields]) => fields?.recoveryId === recoveryId).map(([event]) => event);
        expect(parentEvents).toEqual(["recovery_started", "mfa_observed", "recovery_finished"]);
      }
    });

    it("gives the child a recovery id it cannot inherit from the parent's environment", () => {
      process.env.D2L_RECOVERY_ID = "00000000-0000-4000-8000-000000000000";
      try {
        void new AuthRunner().run().catch(() => {});
        expect(vi.mocked(spawn).mock.calls[0][2]?.env?.D2L_RECOVERY_ID).not.toBe("00000000-0000-4000-8000-000000000000");
      } finally {
        delete process.env.D2L_RECOVERY_ID;
      }
    });
  });

  describe("sign-in phase timings", () => {
    it("records each phase the child reports as a dev activity event, not a log line", async () => {
      const result = new AuthRunner().run();
      child.stdout.write("AUTH_PHASE:launch:1234\nAUTH_PHASE:approvalWait:20500\n");
      child.emit("close", 0);
      await result;

      const recoveryId = vi.mocked(spawn).mock.calls[0][2]?.env?.D2L_RECOVERY_ID;
      expect(vi.mocked(devActivity).mock.calls.filter(([event]) => event === "auth_phase")).toEqual([
        ["auth_phase", { phase: "launch", elapsedMs: 1234, recoveryId }],
        ["auth_phase", { phase: "approvalWait", elapsedMs: 20500, recoveryId }],
      ]);
    });

    it.each(["AUTH_PHASE:password:10", "AUTH_PHASE:launch:-5", "AUTH_PHASE:launch:12 extra", "AUTH_PHASE:launch"])(
      "never records a malformed or unknown phase marker (%s)", async (line) => {
        const result = new AuthRunner().run();
        child.stdout.write(`${line}\n`);
        child.emit("close", 0);
        await result;

        expect(vi.mocked(devActivity).mock.calls.filter(([event]) => event === "auth_phase")).toEqual([]);
      },
    );
  });

  it("force-stops a hung child tree and releases its in-process lock", async () => {
    const exits = process.listenerCount("exit");
    const runner = new AuthRunner({ timeoutMs: 1000 });
    const failure = expect(runner.run()).rejects.toMatchObject({ kind: "timeout" });
    await vi.advanceTimersByTimeAsync(1000);
    if (process.platform !== "win32") expect(kill).toHaveBeenCalledWith(-child.pid, "SIGTERM");
    else expect(execFileSync).toHaveBeenCalledWith("taskkill", ["/pid", "12345", "/t", "/f"], expect.objectContaining({ windowsHide: true }));
    await vi.advanceTimersByTimeAsync(5000);
    await failure;
    if (process.platform !== "win32") {
      expect(kill).toHaveBeenCalledWith(-child.pid, "SIGKILL");
      expect(kill).toHaveBeenCalledWith(12346, "SIGKILL");
      expect(kill).toHaveBeenCalledWith(12347, "SIGKILL");
      expect(kill).not.toHaveBeenCalledWith(99999, expect.any(String));
    } else expect(execFileSync).toHaveBeenCalledWith("taskkill", ["/pid", "12345", "/t", "/f"], expect.objectContaining({ windowsHide: true }));
    expect(process.listenerCount("exit")).toBe(exits);

    child = mockChild();
    vi.mocked(spawn).mockReturnValue(child as never);
    const retry = runner.run();
    child.emit("close", 0);
    expect(await retry).toBe(true);
  });

  it("reports spawn errors and cleans up timeout listeners", async () => {
    const exits = process.listenerCount("exit");
    const result = new AuthRunner().run();
    const failure = expect(result).rejects.toMatchObject({ kind: "failed" });
    child.emit("error", new Error("ENOENT"));
    await failure;
    expect(process.listenerCount("exit")).toBe(exits);
    expect(vi.getTimerCount()).toBe(0);
  });
  // Issue #199: a caller answered with the number can be cancelled, or held
  // in a parallel batch the user never sees. Nobody then approves, and the
  // child used to keep its browser and the cross-process lock for the whole
  // 5-minute MFA window, blocking every other server sharing the session.
  describe("a background sign-in nobody is waiting on", () => {
    async function answerEarly(runner: AuthRunner) {
      const failure = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
      child.stdout.write("MFA_NUMBER:47\n");
      await failure;
    }

    function childTreeStopped(): boolean {
      return process.platform === "win32"
        ? vi.mocked(execFileSync).mock.calls.some(([command]) => command === "taskkill")
        : kill.mock.calls.some(([pid, signal]) => pid === -child.pid && signal === "SIGKILL");
    }

    it("is stopped 45 seconds after its number was given when no caller came back", async () => {
      const runner = new AuthRunner();
      await answerEarly(runner);

      await vi.advanceTimersByTimeAsync(45000);

      expect(childTreeStopped()).toBe(true);
    });

    it("is stopped the same way when it was answering its own verification code", async () => {
      // Nothing is waiting on it and nobody was asked to approve anything, but
      // it still holds the cross-process sign-in lock every other server
      // process is queued behind.
      const runner = new AuthRunner();
      const failure = expect(runner.run()).rejects.toMatchObject({ kind: "automaticPending" });
      child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
      await vi.advanceTimersByTimeAsync(45000);
      await failure;

      await vi.advanceTimersByTimeAsync(45000);

      expect(childTreeStopped()).toBe(true);
    });

    describe("while its approval prompt is parked with a 2026-07-28 client", () => {
      it("is not stopped at 45 seconds, and a retry that joins it sees the sign-in finish", async () => {
        const runner = new AuthRunner();
        const failure = runner.run().catch((error: AuthProcessError) => error);
        child.stdout.write("MFA_NUMBER:47\n");
        const first = (await failure) as AuthProcessError;
        expect(first).toMatchObject({ kind: "mfaPending", numberMatch: "47" });
        // The call stopped to ask the client, which parks the wait until its 55 s deadline.
        runner.holdApproval(Date.now() + 55_000);

        await vi.advanceTimersByTimeAsync(50_000);
        expect(childTreeStopped()).toBe(false);

        // The user accepted at 50 s: the retry joins, and the user approves.
        const joined = runner.joinApproval(first, { deadline: Date.now() + 5_000 });
        child.emit("close", 0);
        await expect(joined).resolves.toBe(true);
        expect(spawn).toHaveBeenCalledTimes(1);
      });

      it("is stopped once the hold has run out", async () => {
        const runner = new AuthRunner();
        await answerEarly(runner);
        runner.holdApproval(Date.now() + 55_000);
        await vi.advanceTimersByTimeAsync(54_000);
        expect(childTreeStopped()).toBe(false);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(childTreeStopped()).toBe(true);
      });

      it("goes back to the normal clock when the hold is released, as for a declined retry", async () => {
        const runner = new AuthRunner();
        await answerEarly(runner);
        const release = runner.holdApproval(Date.now() + 55_000);
        await vi.advanceTimersByTimeAsync(30_000);
        release();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(childTreeStopped()).toBe(true);
      });
    });

    it("keeps running just before 45 seconds without a caller", async () => {
      const runner = new AuthRunner();
      await answerEarly(runner);

      await vi.advanceTimersByTimeAsync(44000);

      expect(childTreeStopped()).toBe(false);
    });

    it("keeps running while a caller that came back is polling it", async () => {
      const runner = new AuthRunner();
      await answerEarly(runner);
      await vi.advanceTimersByTimeAsync(30000);

      void runner.run().catch(() => { });
      await vi.advanceTimersByTimeAsync(44000);

      expect(childTreeStopped()).toBe(false);
    });

    it("counts its 45 seconds from when the last polling caller was answered", async () => {
      const runner = new AuthRunner();
      await answerEarly(runner);
      await vi.advanceTimersByTimeAsync(30000);
      const poll = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending" });
      await vi.advanceTimersByTimeAsync(45000);
      await poll;

      await vi.advanceTimersByTimeAsync(45000);

      expect(childTreeStopped()).toBe(true);
    });

    it("lets the next call start a fresh sign-in once it was stopped", async () => {
      const runner = new AuthRunner();
      await answerEarly(runner);
      await vi.advanceTimersByTimeAsync(45000);

      child = mockChild();
      vi.mocked(spawn).mockReturnValue(child as never);
      const retry = runner.run();
      child.emit("close", 0);

      expect(await retry).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    describe("when another server process relays its number", () => {
      let sessionDir: string;
      let challengeFile: string;

      beforeEach(() => {
        sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "brightspace-runner-test-"));
        fs.mkdirSync(path.join(sessionDir, ".auth.lock"));
        challengeFile = path.join(sessionDir, ".auth.lock", "challenge.json");
        fs.writeFileSync(challengeFile, JSON.stringify({ numberMatch: "47" }));
      });

      afterEach(() => {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      });

      it("keeps running for 45 seconds after that relay", async () => {
        const runner = new AuthRunner({ sessionDir });
        await answerEarly(runner);
        await vi.advanceTimersByTimeAsync(30000);

        const relayedAt = new Date(Date.now());
        fs.utimesSync(challengeFile, relayedAt, relayedAt);
        await vi.advanceTimersByTimeAsync(44000);

        expect(childTreeStopped()).toBe(false);
      });
    });
  });

  // Issue #199: several servers can share one session store. A sign-in
  // started by another process holds the lock, and this process's child
  // relays the number that sign-in is showing before exiting "busy".
  it("answers a caller told another process's number with that number, not busy", async () => {
    const onChallenge = vi.fn();
    const result = new AuthRunner().run(onChallenge);
    const failure = expect(result).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "90" });
    child.stdout.write("MFA_NUMBER:90\n");
    await vi.advanceTimersByTimeAsync(0);

    child.emit("close", 2);

    await failure;
  });

  // Claude Code runs tool calls that are not marked
  // read-only one at a time, so a batch arrives as a queue. A call queued
  // right behind the one that got the number is its sibling: answered at
  // once, or the model cannot show the user the number until it times out.
  describe("a call queued right behind the one that got the number", () => {
    async function firstTold(runner: AuthRunner) {
      const first = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
      child.stdout.write("MFA_NUMBER:47\n");
      await vi.advanceTimersByTimeAsync(0);
      await first;
    }

    it("is answered at once, with the number in full", async () => {
      const runner = new AuthRunner();
      await firstTold(runner);
      await vi.advanceTimersByTimeAsync(100);

      let answer: unknown;
      void runner.run().catch((error: unknown) => { answer = error; });
      await vi.advanceTimersByTimeAsync(0);

      expect(answer).toMatchObject({ kind: "mfaPending", numberMatch: "47", duplicate: false });
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("keeps one set of instructions even if an optional read swallowed the first error", async () => {
      const runner = new AuthRunner();
      const discarded = track(runner.run());
      const visible = track(runner.run());
      child.stdout.write("MFA_NUMBER:47\n");
      await vi.advanceTimersByTimeAsync(0);
      expect(discarded.error).toMatchObject({ numberMatch: "47" });
      expect(claimChallengeInstructions(visible.error as AuthProcessError)).toBe(true);
      // Two tools can receive the exact same error when they share one GET.
      expect(claimChallengeInstructions(visible.error as AuthProcessError)).toBe(false);
      const queued = track(runner.run());
      await vi.advanceTimersByTimeAsync(1);
      expect(queued.error).toMatchObject({ numberMatch: "47" });
      expect(claimChallengeInstructions(queued.error as AuthProcessError)).toBe(false);
      child.stdout.write("MFA_NUMBER:73\n");
      await vi.advanceTimersByTimeAsync(1);
      const replacement = track(runner.run());
      await vi.advanceTimersByTimeAsync(1);
      expect(replacement.error).toMatchObject({ numberMatch: "73" });
      expect(claimChallengeInstructions(replacement.error as AuthProcessError)).toBe(true);
    });

    it("chains a queue of siblings, each arriving just after the one before", async () => {
      const runner = new AuthRunner();
      await firstTold(runner);
      for (const gap of [1000, 1000, 1000, 1000]) {
        await vi.advanceTimersByTimeAsync(gap);
        await expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
      }
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("cuts a chain of quick calls off after 20 seconds, so a loop still has to wait", async () => {
      const runner = new AuthRunner();
      await firstTold(runner);
      for (let i = 0; i < 19; i++) {
        await vi.advanceTimersByTimeAsync(1000);
        await expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending" });
      }
      await vi.advanceTimersByTimeAsync(1000);

      let settled = false;
      void runner.run().then(() => { settled = true; }, () => { settled = true; });
      await vi.advanceTimersByTimeAsync(10000);
      expect(settled).toBe(false);
    });

    it("waits like any retry once the grace has passed", async () => {
      const runner = new AuthRunner();
      await firstTold(runner);
      await vi.advanceTimersByTimeAsync(1500);

      const retry = runner.run();
      await vi.advanceTimersByTimeAsync(20000);
      child.emit("close", 0);

      expect(await retry).toBe(true);
    });
  });

  // The in-chat approval prompt keeps a call open on the sign-in it just got
  // the number from. That wait starts the instant after the answer, which is
  // exactly when run() would treat it as a queued sibling and answer again.
  describe("joinApproval: waiting on the running sign-in for a caller just told its number", () => {
    async function firstTold(runner: AuthRunner) {
      let told: unknown;
      const first = runner.run().catch((error: unknown) => { told = error; });
      child.stdout.write("MFA_NUMBER:47\n");
      await vi.advanceTimersByTimeAsync(0);
      await first;
      return told as AuthProcessError;
    }
    const inSeconds = (seconds: number) => Date.now() + seconds * 1000;

    it("does not answer at once the way run() does, and finishes when the sign-in does", async () => {
      const runner = new AuthRunner();
      const first = await firstTold(runner);
      const join = track(runner.joinApproval(first, { deadline: inSeconds(50) }));
      await vi.advanceTimersByTimeAsync(0);
      expect(join.settled).toBe(false);

      await vi.advanceTimersByTimeAsync(20000);
      expect(join.settled).toBe(false);
      child.emit("close", 0);
      await vi.advanceTimersByTimeAsync(0);

      expect(join.value).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("answers with the latest number at its deadline, and starts no sign-in", async () => {
      const runner = new AuthRunner();
      const first = await firstTold(runner);
      const join = track(runner.joinApproval(first, { deadline: inSeconds(5) }));
      await vi.advanceTimersByTimeAsync(4999);
      expect(join.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(join.error).toMatchObject({ kind: "mfaPending", numberMatch: "47" });
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("answers at once when the number changed, as a retry would", async () => {
      const runner = new AuthRunner();
      const first = await firstTold(runner);
      const join = track(runner.joinApproval(first, { deadline: inSeconds(50) }));
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.write("MFA_NUMBER:52\n");
      await vi.advanceTimersByTimeAsync(0);

      expect(join.error).toMatchObject({ kind: "mfaPending", numberMatch: "52" });
    });

    it("throws the number it was given when no sign-in is running to wait on", async () => {
      const runner = new AuthRunner();
      const first = new AuthProcessError("mfaPending", "enter 47", "47");
      await expect(runner.joinApproval(first, { deadline: inSeconds(50) })).rejects.toBe(first);
      expect(spawn).not.toHaveBeenCalled();
    });

    it("stops waiting when aborted, and then no longer keeps the sign-in alive", async () => {
      const runner = new AuthRunner();
      const first = await firstTold(runner);
      const controller = new AbortController();
      const join = track(runner.joinApproval(first, { deadline: inSeconds(300), signal: controller.signal }));
      // Windows stops a sign-in with taskkill, everything else with process.kill.
      const stopped = (): boolean =>
        process.platform === "win32"
          ? vi.mocked(execFileSync).mock.calls.some(([command]) => command === "taskkill")
          : kill.mock.calls.length > 0;
      // Held up by the joined wait, well past the point an unattended sign-in is stopped.
      await vi.advanceTimersByTimeAsync(100000);
      expect(stopped()).toBe(false);

      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(join.error).toMatchObject({ kind: "mfaPending", numberMatch: "47" });

      await vi.advanceTimersByTimeAsync(60000);
      expect(stopped()).toBe(true);
    });

    it("leaves what callers were told alone: the next call is still a sibling or a waiting retry", async () => {
      const runner = new AuthRunner();
      const first = await firstTold(runner);
      const controller = new AbortController();
      const join = track(runner.joinApproval(first, { deadline: inSeconds(50), signal: controller.signal }));
      await vi.advanceTimersByTimeAsync(10000);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(join.settled).toBe(true);

      // Long past the sibling grace: an ordinary retry waits on the sign-in.
      const retry = track(runner.run());
      await vi.advanceTimersByTimeAsync(20000);
      expect(retry.settled).toBe(false);
      child.emit("close", 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(retry.value).toBe(true);
    });
  });

  describe("a caller that can be told the challenge mid-call", () => {
    it("tells the caller the number to enter as soon as the challenge appears", async () => {
      const onChallenge = vi.fn();
      void new AuthRunner().run(onChallenge).catch(() => { });
      child.stdout.write("MFA_NUMBER:47\n");
      await vi.advanceTimersByTimeAsync(0);

      expect(onChallenge).toHaveBeenCalledWith("47");
    });

    it("tells the caller a number-less challenge appeared", async () => {
      const onChallenge = vi.fn();
      void new AuthRunner().run(onChallenge).catch(() => { });
      child.stdout.write("MFA_PENDING\n");
      await vi.advanceTimersByTimeAsync(0);

      expect(onChallenge).toHaveBeenCalledWith(undefined);
    });

    // Claude Desktop sends a progress token but never shows progress
    // messages, so holding the call open after announcing kept the number
    // from the user for up to 45 seconds. The first answer carries it.
    it("still answers the first call with the number at once, even though it announced it", async () => {
      const onChallenge = vi.fn();
      const result = new AuthRunner().run(onChallenge);
      const failure = expect(result).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
      child.stdout.write("MFA_NUMBER:47\n");
      await vi.advanceTimersByTimeAsync(0);
      await failure;

      expect(onChallenge).toHaveBeenCalledWith("47");
      expect(child.kill).not.toHaveBeenCalled();
    });

    it("answers with the number as soon as a late challenge appears", async () => {
      const result = new AuthRunner().run(() => { });
      const failure = expect(result).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
      await vi.advanceTimersByTimeAsync(30000);
      child.stdout.write("MFA_NUMBER:47\n");
      await vi.advanceTimersByTimeAsync(0);
      await failure;
    });

    it("lets the retry wait for the approval and resolve once the sign-in completes", async () => {
      const runner = new AuthRunner();
      const first = expect(runner.run(() => { })).rejects.toMatchObject({ kind: "mfaPending" });
      child.stdout.write("MFA_NUMBER:47\n");
      await vi.advanceTimersByTimeAsync(0);
      await first;
      // A real retry comes after the model has answered, past SIBLING_GRACE_MS.
      await vi.advanceTimersByTimeAsync(2000);

      const retry = runner.run(() => { });
      await vi.advanceTimersByTimeAsync(30000);
      child.emit("close", 0);

      expect(await retry).toBe(true);
    });

    it("gives the retry the sign-in's own failure when it fails while the retry waits", async () => {
      const runner = new AuthRunner();
      const first = expect(runner.run(() => { })).rejects.toMatchObject({ kind: "mfaPending" });
      child.stdout.write("MFA_NUMBER:47\n");
      await vi.advanceTimersByTimeAsync(0);
      await first;
      // A real retry comes after the model has answered, past SIBLING_GRACE_MS.
      await vi.advanceTimersByTimeAsync(2000);

      const retry = expect(runner.run(() => { })).rejects.toMatchObject({ kind: "cooldown" });
      await vi.advanceTimersByTimeAsync(10000);
      child.emit("close", 3);
      await retry;
    });
  });

  describe("busy()", () => {
    it("is false before any sign-in", () => {
      expect(new AuthRunner().busy()).toBe(false);
    });

    it("is true as soon as the child is spawned and false once it exits", async () => {
      const runner = new AuthRunner();
      const result = runner.run();
      const settled = expect(result).resolves.toBe(true);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(runner.busy()).toBe(true);
      child.emit("close", 0);
      await settled;
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.busy()).toBe(false);
    });

    it("stays true while a background child runs after the caller was answered early, then goes false when it exits", async () => {
      const runner = new AuthRunner();
      const failure = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "47" });
      child.stdout.write("MFA_NUMBER:47\n");
      await failure;
      expect(runner.busy()).toBe(true);
      child.emit("close", 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.busy()).toBe(false);
    });

    it("is false again after a failed sign-in", async () => {
      const runner = new AuthRunner();
      const failure = expect(runner.run()).rejects.toMatchObject({ kind: "cooldown" });
      child.emit("close", 3);
      await failure;
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.busy()).toBe(false);
    });
  });

  // sign_out cancels a sign-in a user missed the prompt for, instead of
  // leaving every retry to rejoin it until its 5-minute window runs out.
  describe("cancel()", () => {
    it("does nothing when no sign-in is running", async () => {
      expect(await new AuthRunner().cancel()).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    });

    it("stops a sign-in waiting on MFA, answers the call polling it at once, and lets the next call start a new one", async () => {
      const runner = new AuthRunner();
      const first = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "27" });
      child.stdout.write("MFA_NUMBER:27\n");
      await first;
      await vi.advanceTimersByTimeAsync(2000);
      const retry = track(runner.run());
      await vi.advanceTimersByTimeAsync(1000);
      expect(retry.settled).toBe(false);

      const cancelling = runner.cancel();
      await vi.advanceTimersByTimeAsync(0);
      // SIGKILL, never SIGTERM: a graceful stop would record the MFA cooldown.
      // Windows has no process groups; taskkill /t /f stops the tree instead.
      if (process.platform === "win32") {
        expect(execFileSync).toHaveBeenCalledWith("taskkill", ["/pid", "12345", "/t", "/f"], expect.objectContaining({ windowsHide: true }));
      } else {
        expect(kill).toHaveBeenCalledWith(-12345, "SIGKILL");
        expect(kill).toHaveBeenCalledWith(12346, "SIGKILL");
      }
      expect(kill).not.toHaveBeenCalledWith(expect.anything(), "SIGTERM");
      expect(retry.error).toMatchObject({ kind: "cancelled" });
      child.emit("exit", null, "SIGKILL");
      expect(await cancelling).toBe(true);
      expect(runner.busy()).toBe(false);

      const next = mockChild();
      vi.mocked(spawn).mockReturnValue(next as never);
      const fresh = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "81" });
      next.stdout.write("MFA_NUMBER:81\n");
      await fresh;
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it("answers a call still waiting for the sign-in to reach MFA", async () => {
      const runner = new AuthRunner();
      const waiting = expect(runner.run()).rejects.toMatchObject({ kind: "cancelled" });
      const cancelling = runner.cancel();
      child.emit("exit", null, "SIGKILL");
      await waiting;
      expect(await cancelling).toBe(true);
    });

    it("answers cancelled when another process killed the sign-in child", async () => {
      const runner = new AuthRunner();
      const first = expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending" });
      child.stdout.write("MFA_NUMBER:27\n");
      await first;
      await vi.advanceTimersByTimeAsync(2000);
      const retry = expect(runner.run()).rejects.toMatchObject({ kind: "cancelled" });
      await vi.advanceTimersByTimeAsync(1000);
      child.emit("close", null, "SIGKILL");
      await retry;
    });
  });
  /**
   * sign_in asks for a window when a headless sign-in could not finish: with
   * no saved password there is nothing to type into the school's form. The
   * request must reach the child as D2L_HEADLESS=false, must win over an
   * inherited value, and must not leak into the next sign-in — background
   * recovery opening a browser over the user's work is the thing the default
   * exists to prevent.
   */
  describe("visible browser request", () => {
    const envOf = (call: number) =>
      (vi.mocked(spawn).mock.calls[call][2] as { env: Record<string, string> }).env;

    it("spawns headless by default", async () => {
      const result = new AuthRunner().run();
      child.emit("close", 0);
      expect(await result).toBe(true);
      expect(envOf(0).D2L_HEADLESS).toBe("true");
    });

    it("spawns with a window once asked", async () => {
      const runner = new AuthRunner();
      runner.requestVisibleBrowser();
      const result = runner.run();
      child.emit("close", 0);
      expect(await result).toBe(true);
      expect(envOf(0).D2L_HEADLESS).toBe("false");
    });

    it("wins over an inherited D2L_HEADLESS that would hide the page", async () => {
      vi.stubEnv("D2L_HEADLESS", "true");
      const runner = new AuthRunner();
      runner.requestVisibleBrowser();
      const result = runner.run();
      child.emit("close", 0);
      expect(await result).toBe(true);
      expect(envOf(0).D2L_HEADLESS).toBe("false");
    });

    it("applies to that one child and no later sign-in", async () => {
      const runner = new AuthRunner();
      runner.requestVisibleBrowser();
      const first = runner.run();
      child.emit("close", 0);
      expect(await first).toBe(true);

      child = mockChild();
      vi.mocked(spawn).mockReturnValue(child as never);
      const second = runner.run();
      child.emit("close", 0);
      expect(await second).toBe(true);

      expect(envOf(0).D2L_HEADLESS).toBe("false");
      expect(envOf(1).D2L_HEADLESS).toBe("true");
    });
  });
});
