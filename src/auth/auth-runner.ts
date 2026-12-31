/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { spawn, execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import { log } from "../utils/logger.js";
import { notifyApprovalNumber } from "../utils/notify.js";
import { AuthError } from "../utils/errors.js";
import { AUTH_COMMAND } from "../utils/commands.js";
import { dependencyRepairHint, PLAYWRIGHT_INSTALL_HINT } from "../utils/browser-install.js";
import { currentUsage, devActivity, newRecoveryId, RECOVERY_ID_ENV } from "../utils/dev-activity.js";
import { parsePhaseMarker } from "./auth-phases.js";
import { AUTOMATIC_PENDING_MARKER, MFA_HELD_MARKER, MFA_MAX_WAIT_MS, RELAYED_CHALLENGE_MARKER, RELAYED_STARTING_MARKER, authLockPath, challengeRelayedAt, relayChallenge } from "./mfa-challenge.js";
import { inspectLockOwner, liveAutomaticOwner } from "./auth-lock.js";

/**
 * Timeout for the auth process. It has to outlast the child's own MFA wait,
 * which is up to MFA_MAX_WAIT_MS (15 minutes: five for the first number and five
 * more for each of the two resent ones, see purdue-sso.ts) plus the browser
 * launch and sign-in pages before MFA starts. A shorter parent budget would
 * kill the child in the middle of a sign-in the user was still completing
 * (the 8-minute budget cut a resent number's window short). run() itself usually
 * returns long before this fires — the moment the child reports an MFA
 * challenge — but this timer keeps bounding the background child regardless.
 */
const AUTH_TIMEOUT_MS = MFA_MAX_WAIT_MS + 3 * 60 * 1000;
const KILL_GRACE_MS = 5000;

/**
 * How long a caller keeps waiting for the background sign-in once the
 * challenge is known: long enough to find a phone and approve. Applies to a
 * retry that joins the background child after the answer carrying the
 * challenge (the first answer never waits; see attend). The retry
 * used to wait only 5 s, so on clients that send no progress token (Claude
 * Desktop) every retry re-answered "enter the number" and the model asked
 * the user to confirm by hand instead of the server polling for the approval.
 */
const MFA_POLL_MS = 45000;

/**
 * The latest any caller is answered, counted from when it called run().
 * Browser launch and the SSO pages can take half a minute before the
 * challenge even appears, so the poll is cut short to fit this budget, and a
 * sign-in that has not reached MFA by then answers "still signing in" while
 * it keeps running. It stays under the 60-second request timeout MCP clients
 * commonly apply, so a client that never shows the mid-call notice still gets
 * the number in the answer.
 */
const CALL_BUDGET_MS = 55000;

/**
 * How long a background sign-in past its MFA challenge keeps running once
 * nobody is waiting on it (issue #199). The answer carrying the number can be
 * cancelled, or held in a parallel batch the user never sees; the child then
 * kept its browser and the cross-process lock for the whole 5-minute MFA
 * window, and every server sharing the session was stuck behind it. A user
 * who did see the number calls again, which polls for another MFA_POLL_MS, so
 * the same span without any caller (in this process, or relaying the number
 * from another one) means nobody is approving.
 */
const ABANDON_MS = MFA_POLL_MS;

/**
 * How often a caller waiting on ANOTHER process's sign-in looks at the lock.
 * Each look also touches the challenge file (relayChallenge), which tells that
 * process's abandonment watcher someone still wants its sign-in. It has to
 * stay well under ABANDON_MS.
 */
const RELAY_POLL_MS = 1000;

/**
 * How long a relayed challenge stays "already told to a caller" for the rule
 * that only a RETRY waits on another process's sign-in. One number's MFA window is five
 * minutes (a resent number is a new number with a new window), so a number reported longer ago than that belongs to a sign-in that
 * is over; the same digits showing up again are a new challenge.
 */
const RELAY_TOLD_MS = 5 * 60 * 1000;

/**
 * A call that arrives this soon after another call was answered with an MFA
 * challenge is that call's sibling, not a retry. Claude Code runs tool calls
 * that are not marked read-only one at a time, so a batch the model sent
 * together arrives as a queue: each call lands moments after the previous one
 * answered. Treated as retries, they each waited up to 45 seconds for an
 * approval the user could not give yet, because the model cannot show the
 * number until the whole batch is done. A real retry comes after the model
 * has read the answer and written to the user, which takes longer than this.
 * Measured from when the call arrived, and from the previous answer of either
 * kind, so a queue of siblings chains (see SIBLING_CHAIN_MS).
 */
const SIBLING_GRACE_MS = 1500;

/**
 * How long a chain of sibling answers may run after the last answer that was
 * not a sibling's. A queue of a few tool calls fits easily; a loop of calls
 * that never stops to wait is cut off here and has to wait like a retry.
 */
const SIBLING_CHAIN_MS = 20000;

/** What a call is told when the sign-in it waited on is still short of its challenge. */
const STILL_SIGNING_IN = "Sign-in is still running in the background. Try again.";

/**
 * Calls arriving within this long of a batch's first call count as that batch
 * (issue #212). A client running tool calls in parallel sends them within
 * milliseconds; a model retrying after reading an answer takes a whole round
 * trip, and each call is held up to CALL_BUDGET_MS anyway, so a retry always
 * lands in a fresh batch and gets the number again.
 */
const WAVE_MS = 5000;

/**
 * Milliseconds until a background sign-in counts as abandoned; zero or less
 * means it already is. A caller still waiting keeps it alive outright;
 * otherwise the clock runs from the latest moment anyone attended to it.
 */
function abandonDelayMs(waiting: number, attendedAt: number, now: number, holdUntil = 0): number {
  const normal = waiting > 0 ? ABANDON_MS : attendedAt + ABANDON_MS - now;
  // A parked approval prompt (see AuthRunner.holdApproval) counts as attending until its deadline.
  return Math.max(normal, holdUntil - now);
}

/** How long to poll after a challenge seen elapsedMs into the call. */
function pollWindowMs(elapsedMs: number): number {
  return Math.min(MFA_POLL_MS, CALL_BUDGET_MS - elapsedMs);
}

/**
 * The only two lines auth-cli.ts is allowed to hand back as structured data
 * for a tool response; parsePhaseMarker adds stage timings for the dev
 * activity log only. Deliberately strict (whole line, 1-3 digits or the
 * literal word) so this can never become a channel for arbitrary
 * child-process text to reach a tool response — anything that doesn't match
 * exactly is just another log line.
 */
const MFA_NUMBER_MARKER = /^MFA_NUMBER:(\d{1,3})$/;
const MFA_PENDING_MARKER = /^MFA_PENDING$/;

/** The validated number marker identifies the challenge, not the phone app. */
export function approvalStep(numberMatch: string): string {
  return `Open Microsoft Authenticator or Duo Mobile and enter ${numberMatch}`;
}

/** The mfaPending kind and message, with or without number-match digits. */
function mfaPendingFailureTuple(numberMatch: string | undefined): [AuthFailureKind, string] {
  return numberMatch
    ? ["mfaPending", `${approvalStep(numberMatch)} within 5 minutes, then try again.`]
    : ["mfaPending", "An MFA approval was not completed in time. Try again."];
}

const mfaPendingFailure = (numberMatch: string | undefined, relayed = false): AuthProcessError =>
  new AuthProcessError(...mfaPendingFailureTuple(numberMatch), numberMatch, false, relayed);

const inProgressFailure = (relayed = false): AuthProcessError =>
  new AuthProcessError("inProgress", STILL_SIGNING_IN, undefined, false, relayed);

/**
 * The child is answering its own verification code from the saved
 * authenticator enrollment. Deliberately NOT an mfaPending: there is nothing
 * on anyone's phone to approve, so a caller told "approve the request" would
 * send the user looking for a prompt that will never arrive.
 */
const automaticPendingFailure = (relayed = false): AuthProcessError => new AuthProcessError(
  "automaticPending",
  "Sign-in is entering its own verification code in the background. Try again.",
  undefined,
  false,
  relayed,
);

/** What every caller is told when the school's sign-in page never settled. */
const STUCK_MESSAGE = "Sign-in got stuck on the school's sign-in page and stopped. Call sign_in again.";

/**
 * Stuck failures from a child that never showed the user anything (no number,
 * no automatic-code notice, no held prompt). Only these are retried by
 * themselves: after a prompt reached the user's phone, a second sign-in could
 * send a second one.
 */
const retryableStuck = new WeakSet<AuthProcessError>();

/**
 * Cooldown failures from a background child that was refused before it sent
 * anything. A caller who asked to sign in, and happened to join that child,
 * starts its own instead of repeating the refusal.
 */
const refusedByPause = new WeakSet<AuthProcessError>();

export type AuthFailureKind = "busy" | "cooldown" | "unsupported" | "secureStorage" | "transport" | "timeout" | "failed" | "mfaPending" | "automaticPending" | "inProgress" | "browserInstall" | "dependencyMissing" | "cancelled" | "mfaHeld" | "stuck";

/**
 * Microsoft is refusing a new prompt for the account until an earlier one
 * expires. Nothing is on the user's phone to approve, and calling again does
 * not help sooner, so it is neither "approve now" nor "still starting".
 */
const mfaHeldFailure = (): AuthProcessError => new AuthProcessError(
  "mfaHeld",
  "Microsoft is holding a new prompt until an earlier one expires. Try again in a minute.",
);

/** What every caller of a sign-in that was stopped from outside (sign_out, a kill) is answered. */
const cancelledFailure = (relayed = false): AuthProcessError =>
  new AuthProcessError("cancelled", "The sign-in was cancelled before it finished.", undefined, false, relayed);

export class AuthProcessError extends AuthError {
  constructor(
    public readonly kind: AuthFailureKind,
    message: string,
    /**
     * Entra number-match digits, when the failure is "mfaPending". Crossed
     * the child process boundary as a strictly-matched stdout marker (see
     * MFA_NUMBER_MARKER below) — already bounded to 1-3 digits at the point
     * it was scraped from the page, so it is safe to surface verbatim.
     */
    public readonly numberMatch?: string,
    /**
     * Another call in the same parallel batch already carried this exact
     * challenge to the user (issue #212), so this one should answer briefly
     * instead of repeating the number and the instructions.
     */
    public readonly duplicate: boolean = false,
    /**
     * The challenge belongs to a sign-in in ANOTHER server process that holds
     * the cross-process lock; this process's child only relayed it and
     * exited. There is no local child to join, so a caller that wants to
     * keep waiting watches the lock instead (see AuthRunner.attendRelay).
     */
    public readonly relayed: boolean = false,
  ) {
    super(message);
    this.name = "AuthProcessError";
  }
}

export interface AuthRunnerOptions {
  timeoutMs?: number;
  onProgress?: (line: string) => void;
  /**
   * The account's session directory, shared with other server processes. A
   * caller in another process relaying this sign-in's number marks the
   * challenge there, which keeps the sign-in from being abandoned.
   */
  sessionDir?: string;
}

/**
 * Settle with work's outcome, or with inProgress once CALL_BUDGET_MS has
 * passed since startedAt. Only the caller stops waiting: work carries on.
 */
function withinCallBudget(work: Promise<boolean>, startedAt: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const budgetTimer = setTimeout(() => {
      reject(inProgressFailure());
    }, Math.max(0, CALL_BUDGET_MS - (Date.now() - startedAt)));
    budgetTimer.unref?.();
    work.then(
      (value) => { clearTimeout(budgetTimer); resolve(value); },
      (error) => { clearTimeout(budgetTimer); reject(error); },
    );
  });
}

/** Chromium can lead a separate process group, so a forced stop needs its PID. */
function descendantPids(parentPid: number): number[] {
  const rows = execFileSync("ps", ["-eo", "pid=,ppid="], {
    encoding: "utf8", timeout: 1000,
  }).trim().split("\n").map(line => line.trim().split(/\s+/).map(Number));
  const descendants: number[] = [];
  const visited = new Set([parentPid]);
  const visit = (parent: number) => {
    for (const [pid, ppid] of rows) {
      if (ppid === parent && Number.isInteger(pid) && pid > 1 && !visited.has(pid)) {
        visited.add(pid);
        visit(pid);
        descendants.push(pid);
      }
    }
  };
  visit(parentPid);
  return descendants;
}

/**
 * SIGKILL a sign-in child, its Chromium descendants and its process group.
 * SIGKILL rather than SIGTERM: a graceful stop runs the MFA loop's failure
 * path, which records the cooldown, and the user never had a chance to answer.
 */
function forceStop(pid: number): void {
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", timeout: 5000, windowsHide: true });
    } catch { /* Already exited. */ }
    return;
  }
  try {
    for (const descendant of descendantPids(pid)) {
      try { process.kill(descendant, "SIGKILL"); } catch { /* Already exited. */ }
    }
  } catch { /* Still terminate the owned process group if ps is unavailable. */ }
  try { process.kill(-pid, "SIGKILL"); } catch { /* Not a group leader, or gone. */ }
  try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
}

/** How long a cancel waits for a stopped sign-in to actually exit. */
const CANCEL_WAIT_MS = 5000;

/**
 * Stop a background sign-in that ANOTHER server process on this computer
 * started and that holds the cross-process lock, so sign_out and
 * `auth --logout` can cancel a sign-in whichever app began it. Only an "automatic" owner is stopped (a
 * person's `auth` run in a terminal never is), and only after its command
 * line confirms it is this package's sign-in child: the PID comes from a file,
 * and a PID the system has since reused must never be killed. That check
 * needs ps, so on Windows nothing is stopped and sign_out or `auth --logout`
 * reports the sign-in as one it cannot cancel. Its own server's waiting calls are answered
 * "cancelled" (see the close handler in spawnAuth). The dead owner leaves a
 * stale lock the next lock holder reclaims. Resolves true once it has exited.
 */
/**
 * True when a `ps` command line is this package's background sign-in child:
 * `auth-cli.js` as a whole path segment, followed later by a standalone
 * `--automatic`. The runtime binary is not checked, since an app may run the
 * server on an embedded runtime that isn't named node.
 */
export function isAutomaticSignInCommand(command: string): boolean {
  return /(?:^|[\s/\\])auth-cli\.js\s(?:.*\s)?--automatic(?:\s|$)/.test(command.trim());
}

export async function stopAutomaticSignIn(lockPath: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  const pid = await liveAutomaticOwner(lockPath);
  if (pid === undefined) return false;
  let command = "";
  try {
    command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 1000 });
  } catch {
    return false;
  }
  if (!isAutomaticSignInCommand(command)) return false;
  log("WARN", `Cancelling another app's background sign-in (pid ${pid}) to sign out`);
  forceStop(pid);
  const deadline = Date.now() + CANCEL_WAIT_MS;
  while (Date.now() < deadline) {
    // Only "no such process" means it exited: EPERM is a live process this
    // user cannot signal, which the SIGKILL did not stop either.
    try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * Forward a child stream to the server log, one line at a time.
 *
 * The child writes its progress to stderr, including Entra's number-match
 * digits, which the user cannot complete a sign-in without. Discarding the
 * stream, as this used to, made an auto-reauth impossible to finish.
 */
function forwardLines(
  stream: Readable | null,
  emit: (line: string) => void
): void {
  if (!stream) return;
  let buffered = "";
  stream.setEncoding("utf-8");
  stream.on("data", (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim()) emit(line.trimEnd());
    }
  });
  stream.on("end", () => {
    if (buffered.trim()) emit(buffered.trimEnd());
    buffered = "";
  });
}

/**
 * Launches the brightspace-auth CLI as a child process to
 * re-authenticate when the current session has expired.
 *
 * The child inherits the parent's resolved environment and working directory,
 * so both processes read the same account configuration and .env file. It
 * runs headless unless D2L_HEADLESS is set explicitly.
 *
 * run() settles as soon as the child reports an MFA challenge (with or
 * without a number to display) rather than waiting for the child to exit —
 * a tool call must not block for the whole approval window. The child keeps
 * running in the background; a later run() call joins that background child
 * instead of spawning a second one.
 */
/**
 * The first call in a batch to report a challenge carries it in full; every
 * later call reporting the SAME challenge answers briefly (issue #212).
 *
 * Only calls that joined BEFORE the first report are siblings; joinWave opens
 * a fresh batch for anything after it (see the comment in the body).
 *
 * First-reporter-wins, decided synchronously, rather than "wait for the
 * owner": a caller holding a progress token keeps polling up to 45 s after
 * the challenge, and making the others wait on it would hold them that long.
 * A refreshed number is a different challenge and is reported in full again,
 * so the digits always reach at least one response. Only the report is
 * deduplicated: the challenge relay between processes (mfa-challenge.ts) and
 * its abandonment signal are untouched.
 */
interface Instructions { shown: boolean }
interface Wave { openedAt: number; delivered: Map<string, Instructions>; closed: boolean }

// One API read can feed multiple tools, and an optional read (such as the
// quiz list for a gradebook) can swallow its error. Count messages when a
// tool formats an answer, separately from the runner's retry timing.
const instructions = new WeakMap<AuthProcessError, Instructions>();

// An observation of a locally owned automatic sign-in, not the age of the
// calling tool or of an owner in another process. Do not add data to the error
// object or the relay protocol; only the grade recovery guidance needs it.
const automaticElapsed = new WeakMap<AuthProcessError, number>();

export function automaticPendingElapsedMs(error: AuthProcessError): number | undefined {
  return error.kind === "automaticPending" && !error.relayed ? automaticElapsed.get(error) : undefined;
}

export function claimChallengeInstructions(error: AuthProcessError): boolean {
  const batch = instructions.get(error);
  if (!batch) return !error.duplicate;
  if (batch.shown) return false;
  batch.shown = true;
  return true;
}

function dedupeChallenge(error: unknown, wave: Wave): unknown {
  // automaticPending repeats across a batch exactly as mfaPending did (#212),
  // just without digits: one sign-in, N copies of the same paragraph.
  if (!(error instanceof AuthProcessError) || error.duplicate) return error;
  if (error.kind !== "mfaPending" && error.kind !== "automaticPending") return error;
  const key = relayKey(error.kind, error.numberMatch);
  const existing = wave.delivered.get(key);
  if (!existing) {
    const batch = { shown: false };
    wave.delivered.set(key, batch);
    instructions.set(error, batch);
    // Once a challenge has gone back to the user, the batch is over: every
    // call already in it is a sibling, but a call arriving from now on is a
    // RETRY -- quite possibly because the client hid this very answer -- and
    // must get the digits in full. This is what keeps #201's guarantee.
    wave.closed = true;
    return error;
  }
  const sibling = new AuthProcessError(error.kind, error.message, error.numberMatch, true, error.relayed);
  instructions.set(sibling, existing);
  const elapsed = automaticPendingElapsedMs(error);
  if (elapsed !== undefined) automaticElapsed.set(sibling, elapsed);
  return sibling;
}

/**
 * Answers given to a queued sibling (see SIBLING_GRACE_MS). They extend the
 * chain (Telling.last) but never restart it (Telling.anchor).
 */
const siblingAnswers = new WeakSet<AuthProcessError>();

/**
 * When a challenge was told: `anchor` is the last answer that was not a
 * sibling's, `last` the last answer of either kind.
 */
interface Telling { anchor: number; last: number }

/** Whether a call arriving at arrivedAt is a queued sibling of that telling. */
const isQueuedSibling = (told: Telling | undefined, arrivedAt: number): boolean =>
  told !== undefined && arrivedAt - told.last < SIBLING_GRACE_MS && arrivedAt - told.anchor < SIBLING_CHAIN_MS;

/** Identifies a challenge for "was this already reported to a caller". */
const relayKey = (kind: string, numberMatch: string | undefined): string => `${kind}:${numberMatch ?? ""}`;

export class AuthRunner {
  /**
   * The login this process already started, if one is still running.
   *
   * Every tool call funnels here the moment the saved session is gone, and a
   * stdio MCP server serves tool calls concurrently. Without a latch, two cold
   * calls both see no token and both spawn a login: two browsers racing the
   * same cross-process lock, and at Purdue two Authenticator prompts on the
   * user's phone for one request. Holding the in-flight Promise makes every
   * caller await the same login and read the same outcome.
   */
  private inFlight: Promise<boolean> | null = null;
  /**
   * The child from a login that answered its caller early (an MFA challenge
   * was reported) and is still running in the background. Set for the
   * duration of every spawned child, not just the early-answer case, so a
   * caller who joins after the answer already exists resolves immediately.
   */
  private childDone: Promise<boolean> | null = null;
  // This belongs to one locally owned child, and is set only after its
  // automatic-progress marker confirms the attempt is answering its code.
  private automaticAttempt: { childDone: Promise<boolean>; startedAt: number } | null = null;
  /**
   * The last MFA challenge the current background child reported, if any.
   * Set the moment a marker settles a caller early, cleared alongside
   * childDone. Lets a later joiner re-answer immediately instead of
   * discovering the challenge is stale only after blocking on childDone.
   */
  private pendingChallenge: { kind: "mfaPending" | "automaticPending" | "mfaHeld"; numberMatch?: string } | null = null;
  /** Resolves on the next marker from the current child; null between children. */
  private challengeSignal: Promise<void> | null = null;
  /**
   * Callers polling the current child (awaitBackgroundChild), woken whenever
   * it reports a challenge, so a changed number reaches them at once.
   */
  private readonly challengeWatchers = new Set<() => void>();
  /**
   * The current child's last number-match challenge (relayKey) handed back
   * to a caller here; null until one is. A retry joining the child waits
   * only while the number is still this one (issue #229).
   */
  private challengeToldKey: string | null = null;
  /** Callers inside run() right now. */
  private waiting = 0;
  /** When the last caller left run(). */
  private lastAttendedAt = 0;
  /** Deadlines (epoch ms) of approval prompts parked with the client (see holdApproval). */
  private readonly holds = new Set<{ until: number }>();
  /**
   * The current parallel batch and the challenges already handed to one of
   * its calls (issue #212). The sign-in itself is shared through inFlight and
   * childDone; this only stops every call in the batch repeating the number.
   */
  private wave: Wave | null = null;
  /**
   * Challenges another process's sign-in is showing that a caller here was
   * already told, by relayKey, and when. A retry of one of these waits on
   * that sign-in instead of repeating the answer (see attendRelay).
   */
  private readonly relayTold = new Map<string, Telling>();
  /**
   * When callers here were answered with this process's own pending
   * challenge. A call arriving just after is a queued sibling and is
   * answered at once (see SIBLING_GRACE_MS).
   */
  private challengeTold: (Telling & { instructions?: Instructions }) | null = null;
  /**
   * What the current child reported when it only relayed another process's
   * sign-in. A later call answers from it instead of joining that child,
   * which can linger for seconds after it has said everything it will say.
   */
  private relayProbe: AuthProcessError | null = null;
  /** Stops the current child and resolves once it has exited; null between children. */
  private cancelChild: (() => Promise<void>) | null = null;
  private readonly scriptPath: string;
  private readonly timeoutMs: number;
  private readonly onProgress?: (line: string) => void;
  private readonly sessionDir?: string;
  /**
   * Whether the next child this runner spawns should open a window, set by
   * sign_in and cleared as that child starts. A first sign-in with no saved
   * password cannot finish headlessly: there is nothing to type into the
   * school's form, so it waits and times out. Opt-in and one-shot, because
   * background recovery must never put a browser over the user's work on its
   * own; that is the standing rule the D2L_HEADLESS default encodes.
   */
  private visibleNextChild = false;

  constructor(options: AuthRunnerOptions = {}) {
    // Resolve paths relative to this file's compiled location (build/auth/auth-runner.js)
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    this.scriptPath = path.resolve(thisDir, "..", "auth-cli.js");
    this.timeoutMs = options.timeoutMs ?? AUTH_TIMEOUT_MS;
    this.onProgress = options.onProgress;
    this.sessionDir = options.sessionDir;
  }

  /**
   * Whether this process has a sign-in child running: true from the moment it
   * is spawned (before the child has taken the cross-process sign-in lock, so
   * a lock check alone would miss it) until the child exits, even after the
   * caller that started it was answered early with an MFA challenge. Read-only;
   * sign_out uses it to refuse to delete a session a sign-in is about to write.
   */
  busy(): boolean {
    return this.inFlight !== null || this.childDone !== null;
  }

  /**
   * Ask that the next child this runner spawns sign in with a visible window
   * (see visibleNextChild). Takes effect only for a child this runner starts:
   * a call that joins a sign-in already running inherits that sign-in's mode,
   * so sign_in checks busy() before asking.
   */
  requestVisibleBrowser(): void {
    this.visibleNextChild = true;
  }

  /**
   * Cancel this process's sign-in, if one is running: stop the child at once
   * (no MFA cooldown is recorded, see forceStop) and answer every call waiting
   * on it, here or behind the shared HTTP server, with a "cancelled" error
   * instead of leaving it to time out. The next call starts a new sign-in and
   * sends a new prompt. Resolves true once the child has exited, so the
   * cross-process lock it held is reclaimable; false when nothing was running.
   */
  async cancel(): Promise<boolean> {
    const cancelChild = this.cancelChild;
    if (!cancelChild) return false;
    log("INFO", "Cancelling the background sign-in for sign_out");
    await cancelChild();
    return true;
  }

  /**
   * Authenticate, joining the login this process already started if there is
   * one. Returns true on success and throws a useful error on failure.
   *
   * Without onChallenge, a NEW sign-in answers the caller at once when an MFA
   * challenge appears (an mfaPending error carrying the number to enter: the
   * user cannot see it any other way), and the next call joins the background
   * sign-in and polls it for up to MFA_POLL_MS, never past CALL_BUDGET_MS from
   * that call. With onChallenge, the caller is also handed the challenge
   * mid-call, but is still answered at once: a client may accept progress
   * notices without showing them. An approval within the window completes the caller's original request; past
   * it, the caller gets the same mfaPending answer again and is expected to
   * call once more. No caller waits past CALL_BUDGET_MS: a sign-in still
   * short of its challenge by then answers inProgress and keeps running for
   * the next call to join.
   *
   * userRequested marks a sign-in the student asked for (sign_in). A sign-in
   * it starts ignores the missed-prompt pause; one already running is joined
   * as usual, so no second prompt is sent while one is pending.
   */
  async run(
    onChallenge?: (numberMatch: string | undefined) => void,
    { userRequested = false }: { userRequested?: boolean } = {},
  ): Promise<boolean> {
    const sibling = this.queuedSiblingAnswer(Date.now());
    if (sibling) throw sibling;
    // Synchronous, before any await: calls in one tick cannot split a batch.
    const wave = this.joinWave();
    // Also synchronous: what was already told BEFORE this call, so siblings in
    // one parallel batch are not each other's "retry" (they answer briefly via
    // dedupeChallenge instead of waiting).
    const toldBefore = this.relayChallengesTold();
    this.waiting += 1;
    try {
      return await this.attend(onChallenge, toldBefore, userRequested);
    } catch (error) {
      this.noteRelayReported(error);
      const answer = dedupeChallenge(error, wave);
      if (answer instanceof AuthProcessError && answer.kind === "mfaPending" && !answer.relayed) {
        this.challengeToldKey = relayKey(answer.kind, answer.numberMatch);
        if (!answer.duplicate) {
          const now = Date.now();
          this.challengeTold = { anchor: now, last: now, instructions: instructions.get(answer) };
        }
      }
      throw answer;
    } finally {
      this.waiting -= 1;
      this.lastAttendedAt = Date.now();
    }
  }

  /**
   * Keep the running sign-in alive until `deadline` (epoch ms) for a caller
   * that is not waiting on it: a call on protocol 2026-07-28 that stopped to
   * ask its client to show the approval prompt (see ApprovalRounds). Between
   * that answer and the client's retry nobody is waiting, so without this the
   * abandon watcher (ABANDON_MS) would stop the sign-in under a user who is
   * still approving. Returns the release to call when the hold is no longer
   * needed (the retry took over, or the parked wait expired or was dropped);
   * after that the normal clock applies.
   */
  holdApproval(deadline: number): () => void {
    const hold = { until: deadline };
    this.holds.add(hold);
    return () => { this.holds.delete(hold); };
  }

  /**
   * The approval number a caller here was already told for the sign-in still
   * running, as the answer a retry would get, or undefined. Undefined, too,
   * when a call arriving now is a queued sibling (SIBLING_GRACE_MS), when the
   * number changed since it was told, or when the sign-in is another
   * process's: run() answers those at once. The in-chat approval prompt opens
   * only on a call this returns an answer for (see signInWithApprovalPrompt),
   * so the call that first carries a number is never held on a prompt.
   */
  toldApproval(now = Date.now()): AuthProcessError | undefined {
    const pending = this.pendingChallenge;
    if (!this.childDone || this.relayProbe || pending?.kind !== "mfaPending") return undefined;
    if (this.challengeToldKey !== relayKey(pending.kind, pending.numberMatch)) return undefined;
    if (isQueuedSibling(this.challengeTold ?? undefined, now)) return undefined;
    return mfaPendingFailure(pending.numberMatch);
  }

  private holdUntil(): number {
    let latest = 0;
    for (const { until } of this.holds) latest = Math.max(latest, until);
    return latest;
  }

  /**
   * Keep waiting, for a caller that was just answered with `first` (an
   * mfaPending), on the sign-in that is already running: the one the user is
   * approving right now. Used by the in-chat approval prompt (see
   * signInWithApprovalPrompt), which holds the call open instead of sending
   * the user away with "call again".
   *
   * Unlike run(), this is not a retry. It skips the sibling and wave checks,
   * which would answer a call made this soon after `first` with the same
   * number at once (SIBLING_GRACE_MS), and it never starts a sign-in: with
   * nothing running to wait on it throws `first`. It waits until the sign-in
   * finishes (true), `deadline` (epoch ms) passes, or `signal` aborts. In the
   * last two cases, and when the number changes, it throws the latest
   * mfaPending, as a retry would.
   *
   * While it waits it counts as a caller, so the sign-in is not abandoned
   * under a user who is approving (ABANDON_MS); the moment it stops, it does
   * not. It does not touch the record of what callers were told.
   */
  async joinApproval(first: AuthProcessError, options: { deadline: number; signal?: AbortSignal }): Promise<boolean> {
    const { deadline, signal } = options;
    const windowMs = deadline - Date.now();
    if (first.kind !== "mfaPending" || windowMs <= 0 || signal?.aborted) throw first;
    this.waiting += 1;
    try {
      if (first.relayed) {
        if (!this.sessionDir) throw first;
        return await this.awaitRelayedOwner(first, windowMs, signal);
      }
      const childDone = this.childDone;
      if (!childDone || this.relayProbe) throw first;
      return await this.awaitBackgroundChild(childDone, windowMs, relayKey(first.kind, first.numberMatch), signal);
    } finally {
      this.waiting -= 1;
      this.lastAttendedAt = Date.now();
    }
  }

  /**
   * The answer for a call queued right behind one that was just answered
   * with this process's pending challenge
   * (see SIBLING_GRACE_MS), or null when this call should run normally.
   */
  private queuedSiblingAnswer(arrivedAt: number): AuthProcessError | null {
    const pending = this.pendingChallenge;
    const told = this.challengeTold;
    if (!this.childDone || this.relayProbe || pending?.kind !== "mfaPending" || !told || !isQueuedSibling(told, arrivedAt)) return null;
    told.last = arrivedAt;
    const key = relayKey(pending.kind, pending.numberMatch);
    // Even a queued answer carries the digits. Only shorten its instructions
    // if an earlier response already showed them for this exact challenge.
    if (key !== this.challengeToldKey) told.instructions = { shown: false };
    this.challengeToldKey = key;
    const answer = mfaPendingFailure(pending.numberMatch);
    if (told.instructions) instructions.set(answer, told.instructions);
    return answer;
  }

  /** Relayed challenges already told to a caller here, and when (a snapshot). */
  private relayChallengesTold(): Map<string, Telling> {
    const now = Date.now();
    const told = new Map<string, Telling>();
    for (const [key, at] of this.relayTold) {
      if (now - at.last > RELAY_TOLD_MS) this.relayTold.delete(key);
      else told.set(key, { ...at });
    }
    return told;
  }

  /** A relayed challenge that went back to a caller counts as told. */
  private noteRelayReported(error: unknown): void {
    if (!(error instanceof AuthProcessError) || !error.relayed || error.duplicate) return;
    if (error.kind !== "mfaPending" && error.kind !== "automaticPending") return;
    const key = relayKey(error.kind, error.numberMatch);
    const now = Date.now();
    const told = this.relayTold.get(key);
    // A sibling's answer extends the chain but does not restart it, or a loop
    // of quick calls could keep every one of them from waiting.
    if (told && siblingAnswers.has(error)) told.last = now;
    else this.relayTold.set(key, { anchor: now, last: now });
  }

  private joinWave(): Wave {
    const now = Date.now();
    if (!this.wave || this.wave.closed || now - this.wave.openedAt > WAVE_MS) {
      this.wave = { openedAt: now, delivered: new Map(), closed: false };
    }
    return this.wave;
  }

  private async attend(
    onChallenge: ((numberMatch: string | undefined) => void) | undefined,
    toldBefore: ReadonlyMap<string, Telling>,
    userRequested: boolean,
  ): Promise<boolean> {
    const startedAt = Date.now();
    try {
      return await withinCallBudget(this.runOnce(startedAt, userRequested), startedAt);
    } catch (error) {
      if (this.sessionDir && error instanceof AuthProcessError && error.relayed) {
        return this.attendRelay(error, startedAt, onChallenge, toldBefore);
      }
      const childDone = this.childDone;
      if (!childDone || !(error instanceof AuthProcessError)) throw error;
      // A new challenge always goes back in the answer, announced or not. A
      // progress token says a client CAN receive mid-call notices, not that it
      // shows them: Claude Desktop sends one and displays nothing, so holding
      // the call open after announcing kept the number from the user for up
      // to 45 seconds. The retry is what joins and waits for the approval.
      // An automaticPending asks nothing of anyone, so keep waiting on it,
      // until it turns into a number: this caller was told none yet.
      if (error.kind === "mfaPending") {
        try { onChallenge?.(error.numberMatch); } catch { /* Announcing must not interrupt authentication. */ }
        throw error;
      }
      if (error.kind !== "automaticPending") throw error;
      const windowMs = pollWindowMs(Date.now() - startedAt);
      if (windowMs <= 0) throw error;
      return this.awaitBackgroundChild(childDone, windowMs, null);
    }
  }

  /**
   * The caller's sign-in found ANOTHER process's sign-in holding the lock,
   * and that process is showing a challenge. The local child has already
   * exited, so unlike awaitBackgroundChild there is nothing here to join:
   * the lock is the only thing to watch.
   *
   * The first answer is immediate, because the number is what the user needs and every second
   * before it is a second the other sign-in's window runs down. A RETRY of the
   * same challenge (already reported to a caller in this process) waits, like
   * a retry joining a local child, instead of re-answering at once: answering
   * a loop of retries in milliseconds made a model conclude the approval
   * window had closed while the other sign-in was still waiting. A caller
   * that can be told mid-call is told too, but is answered at once all the
   * same (see attend), and an owner answering its own code has nothing to
   * relay, so every caller waits.
   */
  private attendRelay(
    error: AuthProcessError,
    startedAt: number,
    onChallenge: ((numberMatch: string | undefined) => void) | undefined,
    toldBefore: ReadonlyMap<string, Telling>,
  ): Promise<boolean> {
    const told = toldBefore.get(relayKey(error.kind, error.numberMatch));
    // startedAt is when this call arrived, not when its child finished: a
    // queued call is a sibling however long the lock check took.
    if (error.kind === "mfaPending" && isQueuedSibling(told, startedAt)) {
      // Queued right behind the call that was told (see SIBLING_GRACE_MS):
      // answer in full at once.
      const sibling = new AuthProcessError(error.kind, error.message, error.numberMatch, false, true);
      siblingAnswers.add(sibling);
      throw sibling;
    }
    const retry = told !== undefined;
    if (error.kind === "mfaPending" && onChallenge && !retry) {
      try { onChallenge(error.numberMatch); } catch { /* Announcing must not interrupt authentication. */ }
    }
    // inProgress: the owner has not reached a challenge yet. Wait for one.
    const waits = error.kind === "automaticPending" || error.kind === "inProgress" || (error.kind === "mfaPending" && retry);
    if (!waits) throw error;
    const windowMs = pollWindowMs(Date.now() - startedAt);
    if (windowMs <= 0) throw error;
    return this.awaitRelayedOwner(error, windowMs);
  }

  /**
   * Wait up to windowMs for another process's sign-in to finish, by watching
   * its lock directory about once a second.
   *
   * Each look also relays the challenge, which touches its file: that is the
   * signal the owner's abandonment watcher (ABANDON_MS) reads as "someone is
   * still waiting", so the owner is not killed under a user who is approving.
   * The lock disappearing means the owner is done, and the caller resolves
   * true so the client re-reads the session. If the owner FAILED there is no
   * session, and the client's own "session expired" 401 follows; the next call
   * starts a fresh sign-in and gets the owner's cooldown or error as usual.
   * Spawning another sign-in here instead would risk a second MFA prompt for
   * a login that just succeeded. When the window ends with the lock still
   * held, the caller gets the latest challenge the owner showed.
   */
  private async awaitRelayedOwner(error: AuthProcessError, windowMs: number, signal?: AbortSignal): Promise<boolean> {
    const lockPath = authLockPath(this.sessionDir as string);
    const deadline = Date.now() + windowMs;
    type Seen = { phase: "starting" } | { phase: "automatic" } | { phase: "approval"; numberMatch?: string };
    let latest: Seen = error.kind === "inProgress" ? { phase: "starting" }
      : error.kind === "automaticPending" ? { phase: "automatic" }
        : { phase: "approval", numberMatch: error.numberMatch };
    for (; ;) {
      const held = await fs.access(lockPath).then(() => true, () => false);
      if (!held) {
        this.relayTold.clear();
        return true;
      }
      // The owner died without releasing its lock: cancelled (sign_out) or
      // crashed. Waiting longer only runs the clock down; the next call's
      // sign-in reclaims the dead lock.
      if ((await inspectLockOwner(lockPath))?.gone) throw cancelledFailure(true);
      const relayed = await relayChallenge(lockPath);
      if (relayed) {
        const next: Seen = relayed.kind === "automatic"
          ? { phase: "automatic" }
          : { phase: "approval", numberMatch: relayed.numberMatch ?? (latest.phase === "approval" ? latest.numberMatch : undefined) };
        // A challenge appearing while this caller waited on a sign-in that had
        // none yet, or a changed number (Entra's expired and the owner asked
        // for a new one), is what the user needs right now: answer at once.
        if (next.phase === "approval" && (latest.phase !== "approval" || next.numberMatch !== latest.numberMatch)) {
          throw mfaPendingFailure(next.numberMatch, true);
        }
        latest = next;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0 || signal?.aborted) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(RELAY_POLL_MS, remaining));
        timer.unref?.();
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        }
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    if (latest.phase === "starting") throw inProgressFailure(true);
    if (latest.phase === "automatic") throw automaticPendingFailure(true);
    throw mfaPendingFailure(latest.numberMatch, true);
  }

  // A local child can still be exiting after it relayed another process's
  // number. That owner may already have replaced the number or signed out.
  private async refreshRelay(lockPath: string, child: Promise<boolean>, startedAt: number, userRequested: boolean): Promise<boolean> {
    const challenge = await relayChallenge(lockPath);
    const owner = await inspectLockOwner(lockPath);
    const held = owner ? !owner.gone : await fs.access(lockPath).then(() => true, () => false);
    if (held) {
      if (!challenge) throw new AuthProcessError("inProgress", STILL_SIGNING_IN, undefined, false, true);
      if (challenge.kind === "automatic") throw automaticPendingFailure(true);
      throw new AuthProcessError(...mfaPendingFailureTuple(challenge.numberMatch), challenge.numberMatch, false, true);
    }
    // The probe itself cannot sign in. Let its cleanup finish before the
    // normal single-flight path tries again. The caller's original budget applies.
    this.relayTold.clear();
    await child.catch(() => {});
    return this.runOnce(startedAt, userRequested);
  }

  private runOnce(startedAt: number, userRequested: boolean): Promise<boolean> {
    const outcome = this.joinOrSpawn(startedAt, userRequested);
    if (!userRequested) return outcome;
    return outcome.catch((error: unknown) => {
      if (!(error instanceof AuthProcessError) || !refusedByPause.has(error)) throw error;
      return this.runOnce(startedAt, userRequested);
    });
  }

  private joinOrSpawn(startedAt: number, userRequested: boolean): Promise<boolean> {
    if (this.inFlight) {
      log("DEBUG", "Joining the authentication already in flight");
      return this.inFlight;
    }

    // A caller that answered early is gone, but its child can still be
    // running in the background (waiting on the user's phone). Join it
    // instead of spawning a second child, which would only hit the
    // cross-process lock and return "busy".
    if (this.childDone && this.relayProbe) {
      if (this.sessionDir) return this.refreshRelay(authLockPath(this.sessionDir), this.childDone, startedAt, userRequested);
      const probe = this.relayProbe;
      return Promise.reject(new AuthProcessError(probe.kind, probe.message, probe.numberMatch, false, true));
    }
    if (this.childDone) {
      log("DEBUG", "Joining the background sign-in still running from an earlier call");
      return this.joinBackgroundChild(this.childDone, startedAt);
    }

    // The latch is released by the flow that owns it, as it settles, so a
    // failed login is never replayed: the tool call after a declined MFA
    // prompt starts a fresh attempt rather than inheriting the stale
    // rejection. Ownership is checked because a caller could in principle
    // clear the latch while this flow is still running.
    const flow = this.spawnAuth(userRequested).catch((error: unknown) => {
      // The sign-in page jammed before anything reached the user: one more
      // try, in the same call. Anything else (a number shown, a prompt sent)
      // is reported as it is.
      if (error instanceof AuthProcessError && retryableStuck.has(error)) {
        log("WARN", "Sign-in got stuck before any challenge; trying once more");
        return this.spawnAuth(userRequested);
      }
      throw error;
    }).finally(() => {
      if (this.inFlight === flow) this.inFlight = null;
    });
    this.inFlight = flow;
    return flow;
  }

  /**
   * Join a background child from an earlier early-answered call instead of
   * spawning a new one. A joiner must not simply await childDone: that
   * blocks for whatever is left of the 5-minute approval window, past the
   * client's request timeout.
   *
   * If no challenge has been reported yet (the child hasn't reached MFA),
   * wait for one — or for the child to finish on its own. Once a challenge
   * is known, poll the child for the rest of this call's budget: the user
   * read the number from the previous answer and is approving right now, so
   * this is the call that should carry the result. A still-unapproved
   * sign-in re-answers with the latest challenge and the caller tries again.
   * A number no caller here was told yet (it changed since, or the call that
   * would have carried it gave up first) is answered at once instead.
   */
  private async joinBackgroundChild(childDone: Promise<boolean>, startedAt: number): Promise<boolean> {
    if (!this.pendingChallenge && this.challengeSignal) {
      await Promise.race([childDone.catch(() => { }), this.challengeSignal]);
    }

    if (!this.pendingChallenge) return childDone;
    return this.awaitBackgroundChild(childDone, Math.max(0, pollWindowMs(Date.now() - startedAt)), this.challengeToldKey);
  }

  private observedAutomaticPending(error: AuthProcessError, childDone: Promise<boolean>): AuthProcessError {
    const attempt = this.automaticAttempt;
    if (attempt?.childDone === childDone && this.childDone === childDone &&
        this.pendingChallenge?.kind === "automaticPending" && !this.relayProbe && !error.relayed) {
      const elapsed = performance.now() - attempt.startedAt;
      if (Number.isFinite(elapsed) && elapsed >= 0) automaticElapsed.set(error, elapsed);
    }
    return error;
  }

  /**
   * Race a background child already past its MFA challenge against a wait
   * of graceMs. The child's own outcome wins if it lands in time; otherwise
   * the caller is re-answered with the latest challenge the child reported.
   * A number-match challenge other than toldKey (the one this caller already
   * knows; null for none) answers at once, whether it is already there or
   * arrives during the wait (issue #229): the user is looking at a number
   * that no longer works.
   */
  private awaitBackgroundChild(childDone: Promise<boolean>, graceMs: number, toldKey: string | null, signal?: AbortSignal): Promise<boolean> {
    const challenge = this.pendingChallenge;
    const latestApproval = () => mfaPendingFailure(this.pendingChallenge?.numberMatch ?? challenge?.numberMatch);
    let abortListener: (() => void) | undefined;
    const wait = new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const watchNumber = () => {
        const pending = this.pendingChallenge;
        if (settled || pending?.kind !== "mfaPending" || relayKey(pending.kind, pending.numberMatch) === toldKey) return;
        settled = true;
        clearTimeout(graceTimer);
        this.challengeWatchers.delete(watchNumber);
        reject(mfaPendingFailure(pending.numberMatch));
      };
      const graceTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.challengeWatchers.delete(watchNumber);
        const pending = this.pendingChallenge ?? challenge;
        if (pending?.kind === "automaticPending") {
          return reject(this.observedAutomaticPending(automaticPendingFailure(), childDone));
        }
        if (pending?.kind === "mfaHeld") return reject(mfaHeldFailure());
        reject(latestApproval());
      }, graceMs);
      graceTimer.unref?.();
      // The caller stopped waiting (see joinApproval): leave without a
      // verdict on the sign-in, which carries on for whoever else is waiting.
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        this.challengeWatchers.delete(watchNumber);
        reject(latestApproval());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      abortListener = onAbort;
      this.challengeWatchers.add(watchNumber);
      watchNumber();
      childDone.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(graceTimer);
          this.challengeWatchers.delete(watchNumber);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(graceTimer);
          this.challengeWatchers.delete(watchNumber);
          reject(error);
        },
      );
    });
    return wait.finally(() => { if (abortListener) signal?.removeEventListener("abort", abortListener); });
  }

  /**
   * One child process, start to finish. The returned promise can settle
   * before the child actually exits (see the stdout handler below); the
   * child's real completion is tracked separately on this.childDone.
   */
  private async spawnAuth(userRequested: boolean): Promise<boolean> {
    const started = Date.now();
    // Read and cleared here, so a visible request never outlives the one
    // child it was made for.
    const visible = this.visibleNextChild;
    this.visibleNextChild = false;
    const recoveryId = newRecoveryId();
    const usage = currentUsage();
    let method: "local" | "sso" | "saved" | "unknown" = "unknown";
    devActivity("recovery_started", { recoveryId });
    log("INFO", "Auto-launching brightspace-auth...");

    return await new Promise<boolean>((resolve, reject) => {
      const childStartedAt = performance.now();
      const child = spawn(
        process.execPath, // use the same Node binary
        [this.scriptPath, "--automatic", ...(userRequested ? ["--requested"] : [])],
        {
          cwd: process.cwd(),
          // Background recovery never opens a browser over the user's work
          // unless D2L_HEADLESS explicitly asks for one; the saved
          // visible-browser preference applies to manual sign-in only.
          // The recovery id lets the child's dev activity join this recovery.
          // An explicit sign_in request for a window comes last, so it wins
          // over an inherited D2L_HEADLESS that would hide the one page the
          // user has to finish by hand.
          env: {
            D2L_HEADLESS: "true",
            ...process.env,
            [RECOVERY_ID_ENV]: recoveryId,
            ...(visible ? { D2L_HEADLESS: "false" } : {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        },
      );

      let timedOut = false;
      // Whether the caller-facing promise above (resolve/reject) has
      // settled. Distinct from childFinished: an early MFA answer settles
      // this while the child keeps running.
      let callerSettled = false;
      // Whether the child has actually finished (exited, timed out, or
      // failed to start) and teardown has run. Guards every handler below
      // against double cleanup.
      let childFinished = false;
      let numberMatch: string | undefined;
      let challengeSeen = false;
      /** The child said the challenge it is about to print is another process's. */
      let relayed = false;
      /** The child reported it is answering its own code (see the marker below). */
      let automaticSeen = false;
      /** Microsoft held back a new prompt at some point in this sign-in (MFA_HELD_MARKER). */
      let heldSeen = false;
      /** watchAttention is armed once per child; a second timer could kill a live sign-in. */
      let attentionWatched = false;
      let abandonTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const kill = (signal: NodeJS.Signals) => {
        try {
          if (child.pid && process.platform === "win32") {
            execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
              stdio: "ignore", timeout: 5000, windowsHide: true,
            });
          } else if (child.pid) {
            if (signal === "SIGKILL") {
              try {
                for (const pid of descendantPids(child.pid)) {
                  try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
                }
              } catch { /* Still terminate the owned process group if ps is unavailable. */ }
            }
            process.kill(-child.pid, signal);
          } else child.kill(signal);
        } catch {
          // The child may already have exited between close and cleanup.
        }
      };
      const onExit = () => kill("SIGTERM");
      process.once("exit", onExit);
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));

      const settleCaller = (error?: AuthProcessError) => {
        if (callerSettled) return;
        callerSettled = true;
        if (error) reject(error);
        else resolve(true);
      };

      // Tracks the child to its real end, independent of an early caller
      // answer. Exposed as this.childDone so the next run() call can join
      // it. A dummy catch keeps an unapproved background failure from
      // becoming an unhandled rejection when nobody ever joins it; it does
      // not stop a later `await this.childDone` from seeing the rejection.
      let resolveChildDone!: (value: boolean) => void;
      let rejectChildDone!: (reason?: unknown) => void;
      const completion = new Promise<boolean>((res, rej) => {
        resolveChildDone = res;
        rejectChildDone = rej;
      });
      const trackedCompletion = completion.finally(() => {
        if (this.childDone === trackedCompletion) {
          this.childDone = null;
          this.pendingChallenge = null;
          this.challengeSignal = null;
          this.wave = null;
          this.challengeTold = null;
          this.challengeToldKey = null;
          this.relayProbe = null;
          this.cancelChild = null;
        }
      });
      trackedCompletion.catch(() => { /* see comment above */ });
      this.childDone = trackedCompletion;
      this.cancelChild = async () => {
        if (!childFinished) {
          if (child.pid) forceStop(child.pid);
          else child.kill("SIGKILL");
          finishChild(cancelledFailure());
        }
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, CANCEL_WAIT_MS).unref?.())]);
      };
      this.pendingChallenge = null;
      this.challengeToldKey = null;
      this.relayProbe = null;
      let resolveChallengeSignal!: () => void;
      this.challengeSignal = new Promise<void>((res) => { resolveChallengeSignal = res; });

      // Records the challenge (number or not) and wakes a joiner waiting in
      // joinBackgroundChild. Idempotent on the "already known" question, but
      // a later number still overwrites a numberless pendingChallenge so a
      // fresh joiner sees it — see MFA_PENDING_MARKER's own comment.
      // Once the child is past its challenge, stop it when nobody is waiting
      // on it any more (see ABANDON_MS). SIGKILL rather than SIGTERM: a
      // graceful stop runs the MFA loop's failure path, which records the
      // cooldown, and the user never had a chance to answer. The dead owner
      // leaves a stale lock the next sign-in reclaims.
      const watchAttention = () => {
        if (childFinished) return;
        const relayedAt = this.sessionDir ? challengeRelayedAt(authLockPath(this.sessionDir)) ?? 0 : 0;
        const delayMs = abandonDelayMs(this.waiting, Math.max(this.lastAttendedAt, relayedAt), Date.now(), this.holdUntil());
        if (delayMs > 0) {
          abandonTimer = setTimeout(watchAttention, delayMs);
          abandonTimer.unref?.();
          return;
        }
        log("WARN", "Stopping a background sign-in nobody is waiting on; its MFA prompt went unanswered");
        kill("SIGKILL");
        finishChild(new AuthProcessError("timeout", `The sign-in was stopped because nobody approved its MFA prompt. Try again, or run ${AUTH_COMMAND}.`));
      };

      const startWatching = () => {
        if (attentionWatched) return;
        attentionWatched = true;
        watchAttention();
      };

      const publishChallenge = (matched: string | undefined) => {
        challengeSeen = true;
        // An automatic sign-in that later shows a real approval challenge (it
        // fell back, or Entra changed its mind) must be upgraded, so a joiner
        // is told the number instead of "still working".
        // A hold is replaced by any real challenge, numbered or not.
        const firstChallenge = this.pendingChallenge === null || this.pendingChallenge.kind === "automaticPending" ||
          this.pendingChallenge.kind === "mfaHeld";
        startWatching();
        if (firstChallenge) devActivity("mfa_observed", { elapsedMs: Date.now() - started, recoveryId });
        if (firstChallenge || matched) {
          this.pendingChallenge = { kind: "mfaPending", numberMatch: matched ?? this.pendingChallenge?.numberMatch };
        }
        // A sign-in nobody is watching goes stale: put the number on screen (#424). Fire and forget.
        void notifyApprovalNumber(this.pendingChallenge?.numberMatch);
        if (firstChallenge) resolveChallengeSignal();
        // A caller already polling is answered with a number it was not told
        // (issue #229); the rest keep waiting.
        for (const watch of [...this.challengeWatchers]) watch();
        const answer = mfaPendingFailure(this.pendingChallenge?.numberMatch, relayed);
        if (relayed) this.relayProbe = answer;
        if (!callerSettled) settleCaller(answer);
      };

      /**
       * The child is typing its own verification code. Watched for abandonment
       * exactly like an approval challenge: a sign-in nobody is waiting on
       * still holds the cross-process lock, and every caller is told to retry
       * right away, which keeps it alive (see ABANDON_MS).
       */
      const publishAutomaticProgress = () => {
        automaticSeen = true;
        if (this.pendingChallenge) return;
        this.pendingChallenge = { kind: "automaticPending" };
        startWatching();
        resolveChallengeSignal();
        const answer = automaticPendingFailure(relayed);
        if (relayed) this.relayProbe = answer;
        else if (!childFinished && this.childDone === trackedCompletion) {
          this.automaticAttempt = { childDone: trackedCompletion, startedAt: childStartedAt };
          this.observedAutomaticPending(answer, trackedCompletion);
        }
        settleCaller(answer);
      };

      /**
       * Microsoft refused a new prompt while an earlier one is open. Answer
       * the waiting caller now with the real wait; a number that appears
       * later replaces this (it is published like any challenge).
       */
      const publishHeld = () => {
        heldSeen = true;
        if (this.pendingChallenge?.kind === "mfaPending") return;
        this.pendingChallenge = { kind: "mfaHeld" };
        startWatching();
        resolveChallengeSignal();
        settleCaller(mfaHeldFailure());
      };

      // Runs once the child is actually done. Settles the caller too, if an
      // early answer had not already done so; otherwise this is just the
      // background sign-in finishing, which only childDone's joiner sees.
      const finishChild = (error?: AuthProcessError) => {
        if (childFinished) return;
        childFinished = true;
        if (this.automaticAttempt?.childDone === trackedCompletion) this.automaticAttempt = null;
        const elapsedMs = Date.now() - started;
        const outcome = error ? "error" : "success";
        devActivity("recovery_finished", { outcome, reason: error?.kind, elapsedMs, recoveryId });
        usage?.auth("signIn", outcome, elapsedMs, error?.kind, method);
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (abandonTimer) clearTimeout(abandonTimer);
        process.off("exit", onExit);
        const answeredEarly = callerSettled;
        settleCaller(error);
        if (answeredEarly) {
          if (error) log("WARN", `Background sign-in finished with ${error.kind}: ${error.message}`);
          else log("INFO", "Background sign-in completed successfully after an early MFA response");
        }
        if (error) rejectChildDone(error);
        else resolveChildDone(true);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        kill("SIGTERM");
        killTimer = setTimeout(() => {
          kill("SIGKILL");
          finishChild(new AuthProcessError("timeout", `Authentication timed out. Run ${AUTH_COMMAND} to try again.`));
        }, KILL_GRACE_MS);
      }, this.timeoutMs);

      forwardLines(child.stderr, (line) => {
        log("INFO", line);
        try { this.onProgress?.(line); } catch { /* Logging must not interrupt authentication. */ }
      });
      // Piped and drained rather than ignored: a full stdout pipe would
      // block the child mid-login. The first marker settles the caller
      // immediately, without killing the child — see the class doc comment.
      forwardLines(child.stdout, (line) => {
        const numberMarker = MFA_NUMBER_MARKER.exec(line);
        const phaseMarker = parsePhaseMarker(line);
        if (line === "AUTH_METHOD:local") method = "local";
        else if (line === "AUTH_METHOD:sso") method = "sso";
        else if (line === "AUTH_METHOD:saved") method = "saved";
        else if (phaseMarker) {
          devActivity("auth_phase", { ...phaseMarker, recoveryId });
          usage?.auth(phaseMarker.phase, "unknown", phaseMarker.elapsedMs);
        } else if (numberMarker) {
          numberMatch = numberMarker[1];
          publishChallenge(numberMatch);
        } else if (MFA_PENDING_MARKER.test(line)) {
          publishChallenge(undefined);
        } else if (line === AUTOMATIC_PENDING_MARKER) {
          publishAutomaticProgress();
        } else if (line === MFA_HELD_MARKER) {
          publishHeld();
        } else if (line === RELAYED_CHALLENGE_MARKER) {
          // Recorded as the line is read, so it is set before the challenge
          // marker that follows it settles the caller.
          relayed = true;
        } else if (line === RELAYED_STARTING_MARKER) {
          // Another process's background sign-in holds the lock and has no
          // challenge yet. With a lock to watch, answer now so the caller can
          // wait on it (attendRelay); the child may linger a few seconds more.
          // Without one, the close handler answers "busy" as it always has.
          relayed = true;
          if (this.sessionDir) {
            const answer = inProgressFailure(true);
            this.relayProbe = answer;
            settleCaller(answer);
          }
        } else {
          log("DEBUG", line);
        }
      });

      child.on("error", (error) => {
        if (childFinished) return;
        log("ERROR", "Auto-auth process failed", error.message);
        kill("SIGKILL");
        finishChild(new AuthProcessError("failed", `Could not start authentication. Run ${AUTH_COMMAND} for details.`));
      });

      child.on("close", (code, signal) => {
        if (childFinished) return;
        if (!timedOut && signal === "SIGKILL") {
          // Stopped from outside this process: another app's sign_out (see
          // stopAutomaticSignIn), or someone killed it. Either way it will not
          // finish, and the next call starts a new sign-in.
          finishChild(cancelledFailure());
        } else if (timedOut) {
          kill("SIGKILL");
          finishChild(new AuthProcessError("timeout", `Authentication timed out. Run ${AUTH_COMMAND} to try again.`));
        } else if (code === 0) {
          log("INFO", "Auto-auth completed successfully");
          finishChild();
        } else {
          const failures: Record<number, [AuthFailureKind, string]> = {
            8: ["browserInstall", PLAYWRIGHT_INSTALL_HINT],
            9: ["dependencyMissing", dependencyRepairHint()],
            2: ["busy", `Authentication already in progress in another process. Complete that attempt, then retry, or run \`${AUTH_COMMAND}\` in a terminal to take over that background attempt.`],
            3: ["cooldown", `Automatic MFA is paused after an unsuccessful attempt. Run ${AUTH_COMMAND} to retry immediately.`],
            4: ["unsupported", "This identity provider cannot complete headless authentication. See the authentication logs."],
            5: ["secureStorage", "The native credential store is unavailable or locked. Unlock it and retry."],
            6: ["transport", "Brightspace authentication is temporarily unavailable because of a network or server failure. Your saved session was preserved. Try again later."],
            // The page never settled (BrowserAuthStuckError): Brightspace was
            // reachable, so this is not the network. runOnce retries it once.
            10: ["stuck", STUCK_MESSAGE],
            // The MFA loop gave up (MfaApprovalError) and recorded the
            // cooldown: the number it showed no longer works, so a caller
            // still polling hears what the next call would, not "enter 42".
            7: ["cooldown", `The MFA approval was not completed in time. Automatic MFA is paused; run ${AUTH_COMMAND} to retry immediately.`],
          };
          // Busy, but the owning sign-in's challenge came through: the caller
          // was told what to approve, so answer with that, not "busy".
          if (code === 2 && challengeSeen) failures[2] = ["mfaPending", mfaPendingFailureTuple(numberMatch)[1]];
          // Busy because another process is signing in automatically: there is
          // nothing to approve, so say that rather than "busy".
          else if (code === 2 && automaticSeen) failures[2] = ["automaticPending", automaticPendingFailure().message];
          // Busy because another process's sign-in has not reached a
          // challenge yet: the caller can wait on it (see attendRelay).
          else if (code === 2 && relayed && this.sessionDir) failures[2] = ["inProgress", STILL_SIGNING_IN];
          // Unsupported only because Microsoft held every new prompt until
          // this sign-in ran out of time: the next call starts a fresh one.
          if (code === 4 && heldSeen) failures[4] = ["mfaHeld", mfaHeldFailure().message];
          const [kind, message] = failures[code ?? -1] ?? ["failed", `Authentication failed. Run ${AUTH_COMMAND} to try again.`];
          kill("SIGKILL");
          const challenged = kind === "mfaPending" || kind === "automaticPending" || kind === "inProgress";
          const failure = new AuthProcessError(kind, message, kind === "mfaPending" ? numberMatch : undefined, false, relayed && challenged);
          if (code === 3 && !userRequested) refusedByPause.add(failure);
          if (kind === "stuck" && !challengeSeen && !automaticSeen && !heldSeen && !relayed) retryableStuck.add(failure);
          finishChild(failure);
        }
      });
    });
  }
}
