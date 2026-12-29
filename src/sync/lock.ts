/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * One sync at a time per destination: two running together would plan the
 * same names and race each other's writes and manifest.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { LOCK_NAME } from "./manifest.js";
import { SyncInputError } from "./errors.js";
import { diskWriteFailure } from "../utils/download-errors.js";
import { writeFileAtomic } from "../utils/atomic-write.js";

/** A lock older than this is a sync that died without cleaning up. */
export const STALE_LOCK_MS = 60 * 60 * 1000;

/**
 * How often a running sync renews its lock's start time. A run may last two
 * hours (maxMinutes), longer than STALE_LOCK_MS, and a lock whose owner is
 * alive but old would be taken over by a second sync into the same folder.
 */
export const LOCK_HEARTBEAT_MS = 5 * 60 * 1000;

export function alive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but is not ours.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Errors Windows gives while antivirus or an indexer holds a file for a moment. */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
const isTransient = (error: unknown): boolean => TRANSIENT.has((error as NodeJS.ErrnoException)?.code ?? "");

/** Run `attempt` again a few times, briefly apart, while it fails with a transient error. */
export async function retryTransient<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried++) {
    try {
      return await attempt();
    } catch (error) {
      if (!isTransient(error) || tried >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * tried));
    }
  }
}

/**
 * Create a lock or guard file, or fail with EEXIST. On a full disk the file is made, but not all of its text can
 * be written. Then it is removed again: left there, it would look like the lock of another process for a while.
 */
export async function createLock(file: string, content: string, mode?: number): Promise<void> {
  try {
    await fs.writeFile(file, content, { flag: "wx", mode });
  } catch (error) {
    // Any error but one from opening the file comes after this process made it.
    if ((error as NodeJS.ErrnoException).syscall !== "open") {
      const written = await fs.readFile(file, "utf8").catch(() => null);
      if (written !== null && content.startsWith(written)) await removeLock(file, written).catch(() => {});
    }
    throw error;
  }
}

/**
 * Remove a lock or guard file while it still holds `content`. Looked at before every try: until Windows
 * allows the removal, the file's owner can release it and another process can create its own.
 */
export const removeLock = (file: string, content: string): Promise<void> =>
  retryTransient(async () => {
    try {
      if ((await fs.readFile(file, "utf8")) === content) await fs.rm(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; // gone: nothing to remove
    }
  });

/**
 * Run `remove` as the only process that does so now: while holding the guard of `file`, `<file>.takeover`.
 * False when another process holds the guard: pause, then look at `file` again.
 *
 * A guard older than `staleMs` was left by a process that died while holding it. It is removed in the same way,
 * under a guard of its own. Without that, two processes find the same old guard, and the slower one removes the
 * new guard that the faster one has made by then.
 */
export async function withGuard(file: string, staleMs: number, now: () => number, remove: () => Promise<void>): Promise<boolean> {
  const guard = `${file}.takeover`;
  const token = randomBytes(12).toString("hex");
  try {
    await retryTransient(() => createLock(guard, token));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const abandoned = async (): Promise<boolean> => {
      const stat = await fs.stat(guard).catch(() => null);
      return stat !== null && Math.abs(now() - stat.mtimeMs) > staleMs;
    };
    // Looked at again under its own guard, and before every try, for the same reason as in removeLock.
    const removeAbandoned = () => retryTransient(async () => { if (await abandoned()) await fs.rm(guard, { force: true }); });
    if (await abandoned()) await withGuard(guard, staleMs, now, removeAbandoned);
    return false;
  }
  try {
    await remove();
    return true;
  } finally {
    await removeLock(guard, token);
  }
}

/**
 * How far in the future a lock's times may lie. Two processes that read the clock at the same moment
 * can differ by some milliseconds on Windows. Further ahead is a damaged or planted lock, or one left
 * by a crash while the clock was wrong.
 */
export const CLOCK_SLACK_MS = 10_000;

const alreadyRunning = (pid?: unknown): SyncInputError =>
  new SyncInputError(
    `Another sync into this folder is already running${typeof pid === "number" ? ` (process ${pid})` : ""}. Wait for it to finish, or choose a different folder.`,
  );

/** Whether a lock file's content is a dead or too old owner's (an unreadable one counts as dead: ask beingWritten first), and its pid. */
function judge(content: string, now: number): { stale: boolean; pid?: unknown } {
  let held: { pid?: unknown; startedAt?: unknown } = {};
  try {
    held = JSON.parse(content);
  } catch {
    // Unreadable or half-written: judged like a dead owner's.
  }
  const age = typeof held.startedAt === "number" ? now - held.startedAt : Infinity;
  return { stale: !(alive(held.pid) && age > -CLOCK_SLACK_MS && age < STALE_LOCK_MS), pid: held.pid };
}

/**
 * Remove the staging files a heartbeat left behind when its process was killed
 * between writing and renaming. Called only by the holder of the lock, so no
 * live owner's file is taken. Their names start with the lock's own, so they
 * are dot files in the sync folder, never course files.
 */
async function sweepStaging(root: string): Promise<void> {
  try {
    for (const name of await fs.readdir(root)) {
      if (name.startsWith(`${LOCK_NAME}.tmp-`)) await fs.rm(path.join(root, name), { force: true }).catch(() => {});
    }
  } catch {
    // The folder's own problems are reported by the sync.
  }
}

/** An unreadable lock older than this was left by a process that died before writing it. */
const UNWRITTEN_STALE_MS = 10_000;

/**
 * Whether a lock that cannot be parsed may still get its content. Creating the file and writing it
 * are two steps, so a reader in between sees an empty or half-written lock whose owner is alive.
 * A file that is gone by now was released: also not one to remove, only to look at again.
 */
export async function beingWritten(file: string, content: string, now: number): Promise<boolean> {
  try {
    JSON.parse(content);
    return false;
  } catch {
    const stat = await fs.stat(file).catch(() => null);
    // Either way from now: a clock that was ahead at a crash must not keep an empty lock held until it is right.
    return !stat || Math.abs(now - stat.mtimeMs) <= UNWRITTEN_STALE_MS;
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** A takeover in progress that has outlived this is a process that died inside it. */
const TAKEOVER_STALE_MS = 30_000;

/**
 * Take the destination's lock, or throw a SyncInputError saying who holds it.
 * Returns the release function.
 *
 * The lock carries a random token, and release removes the file only while it
 * still holds ours. A stale lock is removed only by the one process holding
 * the short-lived takeover guard, which re-reads the lock first and leaves a
 * live one alone, so two processes cannot both discard it and both believe
 * they hold the lock.
 */
export async function acquireSyncLock(
  root: string,
  now: () => number = Date.now,
  heartbeatMs: number = LOCK_HEARTBEAT_MS,
): Promise<() => Promise<void>> {
  const file = path.join(root, LOCK_NAME);
  const token = randomBytes(12).toString("hex");
  const body = JSON.stringify({ pid: process.pid, startedAt: now(), token });

  const create = async (): Promise<(() => Promise<void>) | null> => {
    try {
      await retryTransient(() => createLock(file, body));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw diskWriteFailure(error) ?? error;
    }
    // Renew the start time while the sync runs. The age rule stays in force (it is what ends a
    // lock whose owner's pid was reused by an unrelated process), so the owner must keep proving
    // it is alive. The file is replaced by rename, so a reader never sees half of it.
    let released = false;
    let inFlight: Promise<void> | undefined;
    const beat = async (): Promise<void> => {
      try {
        const held = JSON.parse(await retryTransient(() => fs.readFile(file, "utf8")));
        if (released || held.token !== token) return;
        await writeFileAtomic(file, JSON.stringify({ pid: process.pid, startedAt: now(), token }));
      } catch {
        // Gone or unreadable: the next beat, or the release, finds out.
      }
    };
    const heartbeat = setInterval(() => {
      if (inFlight || released) return;
      inFlight = beat().finally(() => { inFlight = undefined; });
    }, heartbeatMs);
    heartbeat.unref();
    await sweepStaging(root);
    return async () => {
      released = true;
      clearInterval(heartbeat);
      // A beat in the middle of its write must end first: its rename would otherwise put the
      // lock back, with a fresh start time and a live pid, after this removed it.
      await inFlight;
      try {
        const held = await retryTransient(() => fs.readFile(file, "utf8"));
        if (JSON.parse(held).token === token) await removeLock(file, held);
      } catch {
        // Already gone, or someone else's now: not ours to remove.
      }
    };
  };

  for (let attempt = 0; attempt < 60; attempt++) {
    const release = await create();
    if (release) return release;

    let judged: string;
    try {
      judged = await retryTransient(() => fs.readFile(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // released meanwhile: try to create it
      // Held open by the owner's own rewrite (Windows): the owner is alive, so say so, not a raw EPERM.
      if (isTransient(error)) throw alreadyRunning();
      throw error;
    }
    if (await beingWritten(file, judged, now())) {
      await pause(25);
      continue;
    }
    const verdict = judge(judged, now());
    if (!verdict.stale) throw alreadyRunning(verdict.pid);

    // Stale: only the holder of the guard may remove it, after reading it again.
    const guarded = await withGuard(file, TAKEOVER_STALE_MS, now, async () => {
      const again = await retryTransient(() => fs.readFile(file, "utf8")).catch(() => null);
      if (again === null || (await beingWritten(file, again, now()))) return;
      const recheck = judge(again, now());
      if (!recheck.stale) throw alreadyRunning(recheck.pid);
      await removeLock(file, again);
    }).catch((error: unknown) => { throw diskWriteFailure(error) ?? error; });
    if (!guarded) await pause(25);
  }
  throw alreadyRunning();
}
