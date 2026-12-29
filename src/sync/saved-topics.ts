/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * Which content topics the student has saved, wherever they put them.
 *
 * `download_file` with a `downloadPath` writes into whatever layout the student
 * keeps, so the manifest of a course sync (which only knows the module-tree
 * layout it wrote) cannot tell what they already have. This ledger is a per-user
 * file, keyed by school, course and topic id, holding the absolute path of each
 * topic `download_file` saved. It also remembers the folders a course sync
 * wrote into, so the sync's own manifests are read in place instead of copied.
 * Why it is shaped this way: docs/internals/downloads.md, "What is already saved".
 *
 * Recording is bookkeeping: it never throws, because a save that worked must
 * not be reported as failed over it.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../utils/atomic-write.js";
import { getConfigStorePath } from "../utils/config-store.js";
import { log } from "../utils/logger.js";
import { isNetworkOrDevicePath } from "../utils/sensitive-paths.js";
import { CLOCK_SLACK_MS, alive, beingWritten, createLock, removeLock, retryTransient, withGuard } from "./lock.js";
import { SavedFileChecks, readFileId } from "./saved-files.js";
import { MANIFEST_NAME, SyncManifest, bare, isRecord } from "./manifest.js";

export const LEDGER_NAME = "saved-topics.json";
/** A damaged ledger is moved to `<ledger>.corrupt-<time>`; readers report any such file until it is removed. */
const ASIDE_MARK = ".corrupt-";

/** Most sync folders remembered per course; the oldest is dropped past this. */
const MAX_SYNC_ROOTS = 20;

export interface SavedTopic {
  /** Absolute path of the file as saved. Absent on a topic the student marked saved without naming a file. */
  path?: string;
  fileId?: string;
  /**
   * Set when the student said "I already have this" (mark_course_files_saved) instead of the server saving it.
   * Without a path the server never saw a file. Kept in the same version-1 shape: an older server skips an
   * entry that has no path (the topic reads as unsaved there), and reads one with a path like any other.
   */
  marked?: true;
  size: number;
  /** ISO 8601 time of the save. */
  savedAt: string;
  /** The topic's own lastModified, when the saver knew it. */
  lastModified?: string;
}

interface SchoolRecord {
  courses: Record<string, Record<string, SavedTopic>>;
  syncRoots: Record<string, string[]>;
}

interface LedgerFile {
  version: 1;
  schools: Record<string, SchoolRecord>;
}

let ledgerFile: string | undefined;

/** Point the ledger at another file (tests), or back at the default with no argument. */
export function useLedgerFile(file?: string): void {
  ledgerFile = file;
}

/** Next to config.json, in the server's own folder in the home directory. */
function ledgerPath(): string {
  return ledgerFile ?? path.join(path.dirname(getConfigStorePath()), LEDGER_NAME);
}

class LedgerUnreadable extends Error {
  /** `corrupt`: the content is not a ledger at all, the only case where it may be set aside. A newer version or a permission error never is. */
  constructor(message: string, readonly corrupt: boolean) {
    super(message);
  }
}

/** A course or topic id as a key: digits only, so "__proto__" and "constructor" are never keys. */
const ID_KEY = /^\d+$/;

function describeReadError(error: unknown): { message: string; corrupt: boolean } {
  if (error instanceof SyntaxError) return { message: "it is not valid JSON", corrupt: true };
  const code = (error as NodeJS.ErrnoException)?.code;
  return { message: typeof code === "string" ? code : "it could not be opened", corrupt: false };
}

const emptyLedger = (): LedgerFile => ({ version: 1, schools: bare() });

/** A record in a readable ledger that could not be read: a whole school's, a whole course's or one topic's. */
interface DamagedRecord {
  origin: string;
  courseId?: string;
  topicId?: string;
  raw: unknown;
}

/** Read the ledger. Records that could not be read are left out of it and added to `damaged`. */
async function readLedgerFile(file: string, damaged: DamagedRecord[] = []): Promise<LedgerFile> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return emptyLedger();
    const { message, corrupt } = describeReadError(error);
    throw new LedgerUnreadable(message, corrupt);
  }
  if (!isRecord(parsed) || !isRecord(parsed.schools)) throw new LedgerUnreadable("it does not hold a ledger", true);
  // A file from another version is not damaged and is not ours to rewrite or move.
  if (parsed.version !== 1) {
    throw new LedgerUnreadable(`it was written by a different version of the server (ledger version ${JSON.stringify(parsed.version) ?? "missing"})`, false);
  }
  const schools = bare<SchoolRecord>();
  for (const [origin, raw] of Object.entries(parsed.schools)) {
    if (!isRecord(raw)) {
      damaged.push({ origin, raw });
      continue;
    }
    const record: SchoolRecord = { courses: bare(), syncRoots: bare() };
    for (const [courseId, topics] of Object.entries(isRecord(raw.courses) ? raw.courses : {})) {
      if (!ID_KEY.test(courseId)) continue;
      if (!isRecord(topics)) {
        damaged.push({ origin, courseId, raw: topics });
        continue;
      }
      for (const [topicId, entry] of Object.entries(topics)) {
        if (!ID_KEY.test(topicId)) continue;
        const { path: saved, marked, size, savedAt, lastModified, fileId } = (isRecord(entry) ? entry : {}) as Partial<SavedTopic>;
        const markedOnly = saved === undefined && marked === true;
        if (!markedOnly && typeof saved !== "string") {
          damaged.push({ origin, courseId, topicId, raw: entry });
          continue;
        }
        // A network or device path is dropped on load: re-statting one on every call would contact that host.
        if (!markedOnly && (typeof saved !== "string" || !path.isAbsolute(saved) || saved.includes("\u0000") || isNetworkOrDevicePath(saved))) continue;
        (record.courses[courseId] ??= bare())[topicId] = {
          ...(markedOnly ? {} : { path: saved, fileId: readFileId(fileId) }),
          ...(marked === true ? { marked: true as const } : {}),
          size: typeof size === "number" && Number.isFinite(size) ? size : 0,
          savedAt: typeof savedAt === "string" ? savedAt : "",
          ...(typeof lastModified === "string" ? { lastModified } : {}),
        };
      }
    }
    for (const [courseId, roots] of Object.entries(isRecord(raw.syncRoots) ? raw.syncRoots : {})) {
      if (ID_KEY.test(courseId) && Array.isArray(roots)) {
        record.syncRoots[courseId] = roots.filter((r): r is string => typeof r === "string" && path.isAbsolute(r) && !isNetworkOrDevicePath(r));
      }
    }
    schools[origin] = record;
  }
  return { version: 1, schools };
}

// Cross-process lock around the ledger's read-modify-write. The queue below only
// orders writers inside one process; two servers (or a server and the sync
// command) would otherwise each read the old file and the later rename would
// drop the other's entry. Same pattern as the sync's folder lock (lock.ts): an
// exclusive create, a random token, and a stale owner (dead process, or too
// old) removed only by the holder of a short-lived guard file.
const LOCK_WAIT_MS = 3000;

/** How a ledger write behaves. `lockWaitMs` is a seam for tests: how long to wait for another process's lock. */
export interface LedgerWriteOptions {
  lockWaitMs?: number;
}
const LOCK_POLL_MS = 20;
/** A write takes milliseconds: a lock this old belongs to a process that died holding it. */
const LOCK_STALE_MS = 30_000;
const GUARD_STALE_MS = 10_000;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function staleLock(lock: string, content: string): Promise<boolean> {
  if (await beingWritten(lock, content, Date.now())) return false;
  try {
    const held = JSON.parse(content) as { pid?: unknown; startedAt?: unknown };
    const age = typeof held.startedAt === "number" ? Date.now() - held.startedAt : Infinity;
    return !(alive(held.pid) && age > -CLOCK_SLACK_MS && age < LOCK_STALE_MS);
  } catch {
    return true; // unreadable and too old to be one its owner is still writing
  }
}

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await retryTransient(() => fs.readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function withLedgerLock<T>(file: string, work: () => Promise<T>, waitMs: number): Promise<T> {
  const lock = `${file}.lock`;
  const token = randomBytes(12).toString("hex");
  const body = JSON.stringify({ pid: process.pid, startedAt: Date.now(), token });
  const deadline = Date.now() + waitMs;

  for (;;) {
    try {
      await createLock(lock, body, 0o600);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows reports EPERM or EACCES, not EEXIST, when the lock was just removed but another handle
      // (our own poll reading it, a virus scanner) still holds it open: the file is pending deletion
      // for a moment. That is the lock being busy, so wait and try again.
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        if (Date.now() >= deadline) throw error;
        await pause(LOCK_POLL_MS);
        continue;
      }
      if (code !== "EEXIST") throw error;
    }
    const held = await readOrNull(lock);
    if (held === null) continue; // released meanwhile: try again
    if (await staleLock(lock, held)) {
      const guarded = await withGuard(lock, GUARD_STALE_MS, Date.now, async () => {
        // Read again under the guard: a live owner that took over meanwhile is left alone.
        const again = await readOrNull(lock);
        if (again !== null && (await staleLock(lock, again))) await removeLock(lock, again);
      });
      if (!guarded) await pause(LOCK_POLL_MS);
      continue;
    }
    if (Date.now() >= deadline) throw new Error("the saved-topic ledger is locked by another process");
    await pause(LOCK_POLL_MS);
  }
  try {
    return await work();
  } finally {
    // Someone else's by now, or not removable: the entry is saved either way.
    await removeLock(lock, body).catch(() => {});
  }
}

/** Writers in this process take turns, so two saves finishing together do not queue on the file lock. */
let queue: Promise<unknown> = Promise.resolve();

/** A change returns false when it left the ledger as it was: then nothing is written. */
type Change = (school: SchoolRecord) => void | boolean | Promise<void | boolean>;

/** Put back what could not be read, unless this change replaced it. Dropping it would also drop the warning about it. */
function keepDamaged(ledger: LedgerFile, damaged: DamagedRecord[]): void {
  for (const { origin, courseId, topicId, raw } of damaged) {
    if (courseId === undefined) ledger.schools[origin] ??= raw as SchoolRecord;
    else if (topicId === undefined) ledger.schools[origin].courses[courseId] ??= raw as Record<string, SavedTopic>;
    else (ledger.schools[origin].courses[courseId] ??= bare())[topicId] ??= raw as SavedTopic;
  }
}

async function update(change: Change, origin: string, options: LedgerWriteOptions = {}): Promise<void> {
  const file = ledgerPath();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await withLedgerLock(file, async () => {
    let ledger: LedgerFile;
    const damaged: DamagedRecord[] = [];
    try {
      ledger = await readLedgerFile(file, damaged);
    } catch (error) {
      // Not a ledger at all: moved aside, never overwritten, then a fresh one starts. Reads report the
      // aside file until the student removes it, because the saves it held are now unknown.
      // Anything else (another version, a permission error) is left exactly as it is, and nothing is written.
      if (!(error instanceof LedgerUnreadable) || !error.corrupt) throw error;
      const aside = `${file}${ASIDE_MARK}${Date.now()}`;
      try {
        await fs.rename(file, aside);
        log("WARN", `Saved-topic ledger was ${error.message}; moved it to ${aside} and started a new one`);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code !== "ENOENT") throw renameError;
      }
      ledger = emptyLedger();
    }
    const unchanged = (await change((ledger.schools[origin] ??= { courses: bare(), syncRoots: bare() }))) === false;
    if (unchanged) return;
    keepDamaged(ledger, damaged);
    await writeFileAtomic(file, `${JSON.stringify(ledger, null, 1)}\n`, { mode: 0o600 });
  }, options.lockWaitMs ?? LOCK_WAIT_MS);
}

/** Run a change under the lock and report a failure to the caller. For writes where the record is the whole point. */
function enqueueStrict(change: Change, origin: string, options?: LedgerWriteOptions): Promise<void> {
  const run = queue.then(() => update(change, origin, options));
  queue = run.catch(() => undefined);
  return run;
}

/** Bookkeeping that follows a save: a failure is logged and swallowed. */
function enqueue(change: Change, origin: string, what: string): Promise<void> {
  return enqueueStrict(change, origin).catch((error) => {
    // The topic then shows as unsaved, which errs toward downloading it again, never toward claiming it is saved.
    log("WARN", `Could not record ${what} in the saved-topic ledger; the download itself is unaffected`, error);
  });
}

/** Why a ledger write failed, in words for the person (no paths). */
export function ledgerFailureReason(error: unknown): string {
  if (error instanceof LedgerUnreadable) return `the saved-topic ledger could not be read (${error.message})`;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (typeof code === "string") return `the saved-topic ledger could not be written (${code})`;
  return error instanceof Error ? error.message : "the saved-topic ledger could not be written";
}

export interface MarkItem {
  topicId: number;
  /** Absolute path of a file that exists, checked by the caller. */
  path?: string;
  size?: number;
  fileId?: string;
}

const isFile = (file: string): Promise<boolean> => fs.stat(file).then((stat) => stat.isFile(), () => false);

/**
 * Record topics the student already has. An existing record that has a path is kept, and reported, when the mark
 * has no path, or when the record was made by a download and its file is still there; a record whose file is gone
 * may be replaced by a mark with a path, and keeps its lastModified. With nothing to mark it does not touch the
 * ledger. Throws if the ledger cannot be written: the caller must say so.
 */
export async function markTopics(
  origin: string,
  courseId: number,
  items: MarkItem[],
  options?: LedgerWriteOptions,
): Promise<{ marked: number[]; keptExisting: Array<{ topicId: number; path: string }> }> {
  const marked: number[] = [];
  const keptExisting: Array<{ topicId: number; path: string }> = [];
  if (items.length === 0) return { marked, keptExisting };
  await enqueueStrict(async (school) => {
    const topics = (school.courses[String(courseId)] ??= bare());
    for (const item of items) {
      const existing = topics[String(item.topicId)];
      if (existing?.path !== undefined && (item.path === undefined || (!existing.marked && (await isFile(existing.path))))) {
        keptExisting.push({ topicId: item.topicId, path: existing.path });
        continue;
      }
      topics[String(item.topicId)] = {
        ...(item.path !== undefined ? { path: path.resolve(item.path), fileId: item.fileId } : {}),
        marked: true,
        size: item.size ?? 0,
        savedAt: new Date().toISOString(),
        ...(existing?.lastModified !== undefined ? { lastModified: existing.lastModified } : {}),
      };
      marked.push(item.topicId);
    }
    return marked.length > 0;
  }, origin, options);
  return { marked, keptExisting };
}

export interface RemovedRecord {
  topicId: number;
  /** A mark the student made, or a record of a file `download_file` saved. */
  was: "mark" | "download";
  path?: string;
}

/**
 * Forget the ledger's record of topics, whoever made it. Never touches a file. A call that finds nothing recorded
 * does not take the lock or write, and never moves a damaged ledger aside. Throws if the ledger cannot be read or written.
 */
export async function unmarkTopics(
  origin: string,
  courseId: number,
  topicIds: number[],
  options?: LedgerWriteOptions,
): Promise<{ removed: RemovedRecord[]; notRecorded: number[] }> {
  const present = (await readLedgerFile(ledgerPath())).schools[origin]?.courses[String(courseId)];
  if (!present || !topicIds.some((id) => present[String(id)] !== undefined)) return { removed: [], notRecorded: [...topicIds] };

  const removed: RemovedRecord[] = [];
  const notRecorded: number[] = [];
  await enqueueStrict((school) => {
    const topics = school.courses[String(courseId)];
    for (const id of topicIds) {
      const entry = topics?.[String(id)];
      if (entry !== undefined) {
        removed.push({ topicId: id, was: entry.marked ? "mark" : "download", ...(entry.path !== undefined ? { path: entry.path } : {}) });
        delete topics![String(id)];
      } else notRecorded.push(id);
    }
    return removed.length > 0;
  }, origin, options);
  return { removed, notRecorded };
}

export interface SavedTopicRecord extends Pick<SavedTopic, "size" | "lastModified"> {
  origin: string;
  courseId: number;
  topicId: number;
  path: string;
}

/** Remember where a topic was saved. Never throws. */
export function recordSavedTopic(record: SavedTopicRecord): Promise<void> {
  const identity = new SavedFileChecks().identity(record.path);
  return enqueue(async (school) => {
    (school.courses[String(record.courseId)] ??= bare())[String(record.topicId)] = {
      path: path.resolve(record.path),
      fileId: await identity,
      size: record.size,
      savedAt: new Date().toISOString(),
      ...(record.lastModified ? { lastModified: record.lastModified } : {}),
    };
  }, record.origin, `topic ${record.topicId}`);
}

/** Remember a folder a course sync wrote into, so its manifest is read later. Never throws. */
export function recordSyncRoot(origin: string, courseId: number, root: string): Promise<void> {
  return enqueue((school) => {
    const roots = (school.syncRoots[String(courseId)] ??= []);
    const resolved = path.resolve(root);
    const next = [...roots.filter((existing) => existing !== resolved), resolved].slice(-MAX_SYNC_ROOTS);
    if (next.length === roots.length && next.every((item, i) => item === roots[i])) return false;
    school.syncRoots[String(courseId)] = next;
  }, origin, `sync folder for course ${courseId}`);
}

/** A path can be absent when a student marks a topic saved without naming a file. */
export interface SavedCandidate extends Partial<Omit<SavedTopic, "lastModified">> {
  source: "download_file" | "download_course_files";
  /** The student said they have it (mark_course_files_saved). */
  marked?: true;
  size?: number;
  savedAt?: string;
  fileId?: string;
  mtimeMs?: number;
}

export interface Unreadable {
  source: "ledger" | "manifest" | "syncFolder";
  where: string;
  reason: string;
  /** Set when saves recorded earlier are gone from the ledger: they are unknown, not absent. */
  lostRecords?: true;
}

export interface SavedState {
  topics: Map<number, SavedCandidate[]>;
  /** Each source of state that exists but could not be read. Never silently empty. */
  unreadable: Unreadable[];
  /**
   * Topics with a record that could not be read. The caller, who knows the course's topics, reports the ones
   * that matter: a topic that left the course, or that another record covers, would warn forever.
   */
  damagedTopics: Array<{ topicId: number; source: Unreadable }>;
}

const UNREADABLE_RECORDS = "one or more saved topic records for this course could not be read";

/**
 * Everything recorded as saved for one course: the ledger, and the manifest of
 * every sync folder it remembers plus `extraRoots`. A source that cannot be
 * read is named in `unreadable`; it is not treated as holding nothing.
 */
export async function readSavedState(origin: string, courseId: number, extraRoots: string[] = [], checks = new SavedFileChecks()): Promise<SavedState> {
  const state: SavedState = { topics: new Map(), unreadable: [], damagedTopics: [] };
  const damage = (source: Unreadable, topicIds: Array<string | undefined>): void => {
    if (topicIds.includes(undefined)) state.unreadable.push(source);
    else for (const topicId of topicIds) state.damagedTopics.push({ topicId: Number(topicId), source });
  };
  const add = (topicId: number, candidate: SavedCandidate): void => {
    checks.record(candidate);
    const list = state.topics.get(topicId) ?? [];
    list.push(candidate);
    state.topics.set(topicId, list);
  };

  const roots = new Set<string>();
  for (const root of extraRoots) {
    if (isNetworkOrDevicePath(root)) state.unreadable.push({ source: "syncFolder", where: root, reason: "a network or device path is never opened" });
    else roots.add(path.resolve(root));
  }
  const file = ledgerPath();
  try {
    const damaged: DamagedRecord[] = [];
    const school = (await readLedgerFile(file, damaged)).schools[origin];
    damage(
      { source: "ledger", where: file, reason: UNREADABLE_RECORDS },
      damaged.filter((record) => record.origin === origin && (record.courseId === undefined || record.courseId === String(courseId))).map((record) => record.topicId),
    );
    for (const [topicId, entry] of Object.entries(school?.courses[String(courseId)] ?? {})) {
      add(Number(topicId), { source: "download_file", path: entry.path, marked: entry.marked, size: entry.size, savedAt: entry.savedAt, fileId: entry.fileId });
    }
    for (const root of school?.syncRoots[String(courseId)] ?? []) roots.add(path.resolve(root));
  } catch (error) {
    const reason = error instanceof LedgerUnreadable ? error.message : describeReadError(error).message;
    log("WARN", `Saved-topic ledger could not be read (${reason})`, error);
    state.unreadable.push({ source: "ledger", where: file, reason });
  }

  // A damaged ledger that was set aside took its saves with it. Say so until the student removes the file.
  try {
    const base = path.basename(file) + ASIDE_MARK;
    for (const name of (await fs.readdir(path.dirname(file))).filter((entry) => entry.startsWith(base)).sort()) {
      state.unreadable.push({
        source: "ledger",
        where: path.join(path.dirname(file), name),
        reason: "an earlier ledger was damaged and set aside in this file, so earlier saves are unknown. Delete this file once you have checked what is saved",
        lostRecords: true,
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      state.unreadable.push({ source: "ledger", where: path.dirname(file), reason: describeReadError(error).message });
    }
  }

  for (const root of roots) {
    // A folder that is not found (moved, deleted, a drive not connected) says nothing about what it held.
    try {
      await checks.requireFolder(root);
      const file = await fs.lstat(path.join(root, MANIFEST_NAME)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!file) continue;
      if (!file.isFile()) {
        state.unreadable.push({ source: "manifest", where: root, reason: "the manifest is not a regular file" });
        continue;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      state.unreadable.push({
        source: "syncFolder",
        where: root,
        reason: code === "ENOENT" ? "the folder was not found (moved, deleted, or its drive is not connected)" : `the folder could not be opened (${code ?? "unknown error"})`,
      });
      continue;
    }
    const manifest = await SyncManifest.load(root);
    if (manifest.unreadable) {
      state.unreadable.push({ source: "manifest", where: root, reason: manifest.unreadable });
      continue;
    }
    damage({ source: "manifest", where: root, reason: UNREADABLE_RECORDS }, manifest.damagedTopicIds(courseId));
    for (const [topicId, entry] of manifest.entries(courseId)) {
      const file = path.join(root, ...entry.path.split("/"));
      add(topicId, { path: file, source: "download_course_files", size: entry.size, mtimeMs: entry.mtimeMs, fileId: entry.fileId });
    }
  }
  return state;
}
