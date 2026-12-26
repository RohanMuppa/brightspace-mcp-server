import { nextChild, closeChildren, type Child, track } from "./runner-fixture.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setImmediate as realTurn } from "node:timers/promises";
import { spawn, execFileSync } from "node:child_process";
import { AuthRunner } from "../../src/auth/auth-runner.js";
import { lockOps } from "../../src/auth/auth-lock.js";
import { sanitizeError } from "../../src/tools/tool-helpers.js";

/**
 * Two server processes share one session store (Claude Desktop and a terminal
 * session, say). Process A's background sign-in holds the cross-process lock
 * and waits on an Authenticator approval. Process B's child finds the lock,
 * relays A's challenge and exits "busy". That used to answer every retry in B
 * at once with the same number, so a model retrying in a loop made seven calls
 * in thirty seconds and concluded the approval window had closed while A's
 * sign-in was still waiting. A retry in B now waits on A, the way a retry
 * joining a local background child polls it.
 */

/**
 * The relay poll's file calls, answered by their synchronous twins so each one
 * settles in a microtask. Real async file I/O runs on libuv's thread pool,
 * which fake timers can't drive, and `fs.promises.readFile` isn't even listed
 * by process.getActiveResourcesInfo() while it runs. Waiting on it in real
 * time (a fixed pause, then a pending-request check) still let the fake clock
 * move a second ahead of a slow read under a loaded test run, and the poll
 * missed a refreshed number. Done this way, every poll finishes inside the
 * fake-timer step that started it, however busy the machine is. The files are
 * still real: the tests create and inspect them with node:fs directly.
 */
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const sync = await import("node:fs");
  const synchronous = <A extends unknown[], R>(fn: (...args: A) => R) => async (...args: A): Promise<R> => fn(...args);
  const mocked = {
    ...actual,
    access: synchronous(sync.accessSync),
    lstat: synchronous(sync.lstatSync),
    mkdir: synchronous(sync.mkdirSync),
    readFile: synchronous(sync.readFileSync),
    rename: synchronous(sync.renameSync),
    rmdir: synchronous(sync.rmdirSync),
    unlink: synchronous(sync.unlinkSync),
    utimes: synchronous(sync.utimesSync),
    writeFile: synchronous(sync.writeFileSync),
  };
  return { ...mocked, default: mocked };
});
/**
 * Advance the fake clock a second at a time. The poll's file calls settle in
 * microtasks (see the node:fs/promises mock above), so advanceTimersByTimeAsync
 * runs each poll to completion before its next timer is due. The real turn of
 * the event loop lets the mocked children's stdout events through. A pause of
 * a millisecond did too, but on Windows the shortest one takes 15.
 */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1000) {
    await vi.advanceTimersByTimeAsync(Math.min(1000, left));
    await realTurn();
  }
  await realTurn();
}

/** What this process's child prints when it finds another process's sign-in holding the lock. */
async function relay(child: Child, marker: string): Promise<void> {
  child.stdout.write(`AUTH_RELAYED\n${marker}\n`);
  await pass(1);
  child.emit("close", 2);
  await pass(1);
}

function answerText(error: unknown): string {
  return sanitizeError(error).content.map((block) => (block as { text: string }).text).join("\n");
}

let sessionDir: string;
let lockDir: string;
let challengeFile: string;
let runner: AuthRunner;
let child: Child;

const publish = (challenge: object) => fs.writeFileSync(challengeFile, JSON.stringify(challenge));

function setup(phase: "wait" | "starting") {
  vi.useFakeTimers();
  sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), `brightspace-relayed-${phase}-test-`));
  lockDir = path.join(sessionDir, ".auth.lock");
  challengeFile = path.join(lockDir, "challenge.json");
  fs.mkdirSync(lockDir);
  if (phase === "wait") publish({ numberMatch: "72" });
  child = nextChild();
  vi.mocked(execFileSync).mockReturnValue("12345 100\n" as never);
  vi.spyOn(process, "kill").mockReturnValue(true);
  runner = new AuthRunner({ sessionDir });
}

afterEach(() => {
  closeChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(sessionDir, { recursive: true, force: true });
});

function expectBatch(calls: Array<{ settled: boolean; error: unknown }>, size: number) {
  expect(calls.every((call) => call.settled)).toBe(true);
  const texts = calls.map((call) => answerText(call.error));
  expect(texts.filter((text) => text.includes("enter 72"))).toHaveLength(size);
  expect(texts.filter((text) => text.includes("Show the user that number"))).toHaveLength(1);
}

async function expectWaiting(call: { settled: boolean }, ms: number) {
  await pass(ms);
  expect(call.settled).toBe(false);
}

async function releaseLock() {
  fs.rmSync(lockDir, { recursive: true });
  await pass(2_000);
}

async function relayedCall(runner: AuthRunner, marker = "MFA_NUMBER:72") {
  const call = track(runner.run());
  await relay(child, marker);
  return call;
}

describe("a caller whose sign-in found another process holding the lock", () => {
  beforeEach(() => setup("wait"));

  /** The first call: it tells the user the number, which is all it has to do. */
  async function firstCallTold() {
    const first = await relayedCall(runner);
    await pass(10);
    expect(first.settled).toBe(true);
    // A real retry comes after the model has answered, past SIBLING_GRACE_MS.
    await pass(2_000);
    child = nextChild();
    return first;
  }

  it("answers a relayed call queued right behind the one that was told, at once and in full", async () => {
    const first = await relayedCall(runner);
    expect(first.settled).toBe(true);

    child = nextChild();
    const queued = await relayedCall(runner);

    expect(queued.error).toMatchObject({ kind: "mfaPending", numberMatch: "72", duplicate: false });
    expect(answerText(queued.error)).toContain("enter 72");

    // Its answer does not restart the grace: a retry after it still waits.
    await pass(2_000);
    child = nextChild();
    const retry = await relayedCall(runner);
    await expectWaiting(retry, 10_000);
  });

  it("answers a call queued behind a lock check that has not exited yet, without waiting for it", async () => {
    const first = track(runner.run());
    child.stdout.write("AUTH_RELAYED\nMFA_NUMBER:72\n");
    await pass(1);
    expect(first.settled).toBe(true);

    const queued = track(runner.run());
    await pass(1);

    expect(queued.error).toMatchObject({ kind: "mfaPending", numberMatch: "72", duplicate: false });
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it("checks the live number again while a relay child is exiting", async () => {
    const runner = new AuthRunner({ sessionDir });
    const first = track(runner.run());
    child.stdout.write("AUTH_RELAYED\nMFA_NUMBER:72\n");
    await pass(1);
    expect(first.error).toMatchObject({ numberMatch: "72" });
    publish({ numberMatch: "33" });
    const next = track(runner.run());
    await pass(1);
    expect(next.error).toMatchObject({ kind: "mfaPending", numberMatch: "33" });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it.each(["released", "dead"])("discards a lingering relay when the owner is %s", async state => {
    const runner = new AuthRunner({ sessionDir });
    const first = track(runner.run());
    child.stdout.write("AUTH_RELAYED\nMFA_NUMBER:72\n");
    await pass(1);
    expect(first.error).toMatchObject({ numberMatch: "72" });
    if (state === "released") fs.rmSync(lockDir, { recursive: true });
    else {
      fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: 999999, host: "h", nonce: "n", mode: "automatic" }));
      vi.spyOn(lockOps, "isDead").mockReturnValue(true);
    }

    const fresh = nextChild();
    const retries = [track(runner.run()), track(runner.run())];
    await pass(5);
    child.emit("close", 2);
    await pass(5);
    fresh.stdout.write("MFA_NUMBER:33\n");
    await pass(1);
    for (const retry of retries) expect(retry.error).toMatchObject({ kind: "mfaPending", numberMatch: "33" });
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("treats a queued call as a sibling by when it arrived, however slow its lock check was", async () => {
    const first = await relayedCall(runner);
    expect(first.error).toMatchObject({ kind: "mfaPending", numberMatch: "72" });

    child = nextChild();
    const queued = track(runner.run());
    // This call's own lock check takes 3 s before it reports.
    await pass(3_000);
    await relay(child, "MFA_NUMBER:72");

    expect(queued.error).toMatchObject({ kind: "mfaPending", numberMatch: "72" });
  });

  it("cuts a chain of queued relayed calls off after 20 seconds", async () => {
    track(runner.run());
    await relay(child, "MFA_NUMBER:72");
    for (let i = 0; i < 19; i++) {
      await pass(1_000);
      child = nextChild();
      const queued = await relayedCall(runner);
      expect(queued.error).toMatchObject({ kind: "mfaPending" });
    }
    await pass(1_000);
    child = nextChild();
    const late = await relayedCall(runner);
    await expectWaiting(late, 5_000);
  });

  it("answers the first call at once with the owner's number, as before", async () => {
    const first = await firstCallTold();

    expect(first.error).toMatchObject({ kind: "mfaPending", numberMatch: "72" });
  });

  it("does not answer a retry of that challenge while the owner still holds the lock", async () => {
    await firstCallTold();

    const retry = await relayedCall(runner);
    await expectWaiting(retry, 30_000);
  });

  // Issue #229: the owner's number expired and it asked for a new one. The
  // user is approving the old one, so the waiting retry hears it within a poll.
  it("answers the retry with the owner's changed number at once", async () => {
    await firstCallTold();

    const retry = await relayedCall(runner);
    await expectWaiting(retry, 20_000);
    publish({ numberMatch: "15" });
    await pass(1_000);

    expect(retry.settled).toBe(true);
    expect(retry.error).toMatchObject({ kind: "mfaPending", numberMatch: "15" });
    expect(answerText(retry.error)).toContain("15");
  });

  it("resolves the retry as soon as the owner releases the lock", async () => {
    await firstCallTold();

    const retry = await relayedCall(runner);
    await expectWaiting(retry, 8_000);
    await releaseLock();

    expect(retry.settled).toBe(true);
    expect(retry.value).toBe(true);
  });

  async function expectRefreshAfter(ms: number) {
    const longAgo = new Date(Date.now() - 600_000);
    fs.utimesSync(challengeFile, longAgo, longAgo);
    await pass(ms);
    expect(Date.now() - fs.statSync(challengeFile).mtimeMs).toBeLessThan(2_500);
  }

  it("keeps the owner's challenge fresh while the retry waits, so the owner is not abandoned", async () => {
    await firstCallTold();
    const retry = await relayedCall(runner);
    await expectRefreshAfter(5_000);
    expect(retry.settled).toBe(false);
  });

  it("keeps it fresh until the window ends, not just once", async () => {
    await firstCallTold();
    runner.run().catch(() => {});
    await relay(child, "MFA_NUMBER:72");
    await expectRefreshAfter(40_000);
  });

  it("never waits past 55 seconds into the call, however late the relay arrives", async () => {
    await firstCallTold();

    const startedAt = Date.now();
    const retry = track(runner.run());
    await pass(30_000);
    await relay(child, "MFA_NUMBER:72");
    await expectWaiting(retry, 24_000);
    await pass(1_500);

    expect(retry.settled).toBe(true);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(56_500);
    expect(retry.error).toMatchObject({ kind: "mfaPending", numberMatch: "72" });
  });

  it("answers a retry at once when the owner is showing a different number than the one it was told", async () => {
    await firstCallTold();
    publish({ numberMatch: "33" });

    const retry = await relayedCall(runner, "MFA_NUMBER:33");
    await pass(10);

    expect(retry.settled).toBe(true);
    expect(retry.error).toMatchObject({ kind: "mfaPending", numberMatch: "33" });
  });

  it("announces the number to a caller that can be told mid-call, and still answers it at once", async () => {
    const onChallenge = vi.fn();

    const call = track(runner.run(onChallenge));
    await relay(child, "MFA_NUMBER:72");
    await pass(1_000);

    expect(onChallenge).toHaveBeenCalledWith("72");
    expect(call.error).toMatchObject({ kind: "mfaPending", numberMatch: "72" });
  });

  it("waits on an owner that is answering its own verification code, even on the first call", async () => {
    publish({ kind: "automatic" });

    const call = await relayedCall(runner, "AUTH_AUTOMATIC_PENDING");
    await expectWaiting(call, 40_000);
    await pass(6_000);

    expect(call.error).toMatchObject({ kind: "automaticPending" });
  });

  it("gives every call in a parallel batch the number, the full instructions once, and none of the batch waits", async () => {
    const calls = Array.from({ length: 5 }, () => track(runner.run()));
    await relay(child, "MFA_NUMBER:72");
    await pass(10);

    expectBatch(calls, 5);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("leaves a runner without a session directory as it was: every retry is answered at once", async () => {
    const runner = new AuthRunner();
    const first = await relayedCall(runner);
    await pass(10);
    expect(first.settled).toBe(true);
    child = nextChild();

    const retry = await relayedCall(runner);
    await pass(10);

    expect(retry.settled).toBe(true);
    expect(retry.error).toMatchObject({ kind: "mfaPending", numberMatch: "72" });
  });

  it("does not make a child's own challenge, with no relay marker, wait on a lock", async () => {
    await firstCallTold();

    const retry = track(runner.run());
    child.stdout.write("MFA_NUMBER:72\n");
    await pass(10);

    expect(retry.settled).toBe(true);
  });
});

/**
 * The same two processes, a little earlier: A's sign-in holds the lock but is
 * still opening the browser and the login pages, so there is no challenge to
 * relay yet. B used to answer "busy, try again" at once, and a model often
 * gave up there. B now waits on A until a number appears (answered at once),
 * A finishes, or the call budget runs out.
 */
describe("a caller whose sign-in found another process still starting its own", () => {
  beforeEach(() => setup("starting"));

  /** What this process's child prints when the owner has not reached a challenge yet. */
  async function relayStarting(target: Child): Promise<void> {
    target.stdout.write("AUTH_RELAYED_STARTING\n");
    await pass(1);
    target.emit("close", 2);
    await pass(1);
  }

  async function startingCall() {
    const call = track(runner.run());
    await relayStarting(child);
    return call;
  }

  it("waits instead of answering busy", async () => {
    const call = await startingCall();
    await expectWaiting(call, 10_000);
  });

  it("answers with the owner's number as soon as it appears", async () => {
    const call = await startingCall();
    await pass(8_000);
    publish({ numberMatch: "72" });
    await pass(2_000);

    expect(call.error).toMatchObject({ kind: "mfaPending", numberMatch: "72", relayed: true });
    expect(answerText(call.error)).toContain("enter 72");
  });

  it("answers a number-less challenge as soon as it appears", async () => {
    const call = await startingCall();
    await pass(3_000);
    publish({});
    await pass(2_000);

    expect(call.error).toMatchObject({ kind: "mfaPending", relayed: true });
  });

  it("lets a retry of that number wait for the approval, like any relayed retry", async () => {
    const first = track(runner.run());
    await relayStarting(child);
    publish({ numberMatch: "72" });
    await pass(2_000);
    expect(first.error).toMatchObject({ kind: "mfaPending", numberMatch: "72" });
    await pass(2_000);

    child = nextChild();
    const retry = await relayedCall(runner);
    await expectWaiting(retry, 20_000);
    await releaseLock();

    expect(retry.value).toBe(true);
  });

  it("resolves as soon as the owner finishes without ever showing a challenge", async () => {
    const call = await startingCall();
    await pass(5_000);
    await releaseLock();

    expect(call.value).toBe(true);
  });

  it("keeps waiting when the owner turns out to be answering its own code", async () => {
    const call = await startingCall();
    publish({ kind: "automatic" });
    await expectWaiting(call, 20_000);
    await releaseLock();

    expect(call.value).toBe(true);
  });

  it("answers still-signing-in, not busy, when the owner is still starting at the end of the window", async () => {
    const call = await startingCall();
    await expectWaiting(call, 44_000);
    await pass(3_000);

    expect(call.error).toMatchObject({ kind: "inProgress" });
    expect(answerText(call.error)).not.toMatch(/another process/i);
  });

  it("gives a parallel batch one sign-in check, the number in every answer and the full instructions once", async () => {
    const calls = [track(runner.run()), track(runner.run()), track(runner.run())];
    await relayStarting(child);
    await pass(3_000);
    publish({ numberMatch: "72" });
    await pass(2_000);

    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
    expectBatch(calls, 3);
  });

  it("waits on the owner without waiting for its own lock check to exit", async () => {
    const call = track(runner.run());
    // The child lingers after printing (its update check is still running).
    child.stdout.write("AUTH_RELAYED_STARTING\n");
    await pass(3_000);
    publish({ numberMatch: "72" });
    await pass(2_000);

    expect(call.error).toMatchObject({ kind: "mfaPending", numberMatch: "72" });
  });

  it("answers at once when the owner's own-code sign-in turns into a number to approve", async () => {
    const call = await startingCall();
    publish({ kind: "automatic" });
    await expectWaiting(call, 10_000);
    publish({ numberMatch: "72" });
    await pass(2_000);

    expect(call.error).toMatchObject({ kind: "mfaPending", numberMatch: "72" });
  });

  it("stops waiting on an owner that died holding the lock", async () => {
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: 999999, host: "h", nonce: "n", mode: "automatic" }));
    vi.spyOn(lockOps, "isDead").mockReturnValue(true);
    const call = await startingCall();
    await pass(3_000);

    // Cancelled by another app's sign_out, or crashed: over either way.
    expect(call.error).toMatchObject({ kind: "cancelled", relayed: true });
  });

  it("still answers busy when there is no session directory to watch", async () => {
    const call = track(new AuthRunner().run());
    await relayStarting(child);

    expect(call.error).toMatchObject({ kind: "busy" });
  });
});

