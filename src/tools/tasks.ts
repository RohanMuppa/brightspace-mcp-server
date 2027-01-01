/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { currentUsage } from "../utils/dev-activity.js";
import { resultErrorKind } from "../utils/error-kind.js";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type McpServer,
} from "@modelcontextprotocol/server";
import { log } from "../utils/logger.js";

/** The extension id a client declares, and a server answers with, for Tasks. */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How many tasks the runtime keeps at once, running or finished. */
export const MAX_TASKS = 32;

/**
 * How long a finished task's result is kept, counted from when it finished.
 * Claude Code asks for at least an hour. The `ttlMs` a task reports is counted
 * from its creation (see ttlOf).
 */
export const TASK_TTL_MS = 60 * 60_000;

/**
 * How long the result of a task that ended with a sign-in approval number is
 * kept if nobody reads it. A read that finds it completed drops it at once.
 */
export const SENSITIVE_KEEP_MS = 10 * 60_000;

/** How much longer than its own time limit a task may run before the watchdog gives up on it. */
export const WATCHDOG_GRACE_MS = 5 * 60_000;

/** The longest `shutdown` waits for working tasks to stop. */
export const SHUTDOWN_WAIT_MS = 30_000;

/** The time limit assumed for a task whose creator gave none. */
const DEFAULT_MAX_RUN_MS = 2 * 60 * 60_000;

/** How often a client is asked to poll `tasks/get` while a task is working. */
export const TASK_POLL_INTERVAL_MS = 5_000;

export type TaskStatus = "working" | "completed" | "failed" | "cancelled";

/** What a running task is handed: its own cancel signal and a way to say how far it got. */
export interface TaskRun {
  /** Aborts on `tasks/cancel`, on shutdown and when the watchdog gives up. Not tied to any HTTP request. */
  signal: AbortSignal;
  /** Sets the task's `statusMessage`. */
  progress(message: string): void;
  /** The answer holds a sign-in approval number: keep it only until it has been read once (or 10 minutes). */
  markSensitive(): void;
}

export interface TaskOptions {
  /** The task's own time limit. The watchdog gives up on it WATCHDOG_GRACE_MS after this. */
  maxRunMs?: number;
}

/** The JSON-RPC error a failed task carries. */
export interface TaskError {
  code: number;
  message: string;
}

/** A task as `tasks/get` and a `tools/call` task answer put it on the wire. */
export type WireTask = {
  resultType: "task" | "complete";
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs?: number;
  result?: CallToolResult;
  error?: TaskError;
};

interface TaskRecord {
  id: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: number;
  lastUpdatedAt: number;
  finishedAt?: number;
  /** Elapsed clock instant when result retention started, separate from the wire clock. */
  finishedRetentionAt?: number;
  /** The task's own time limit, from its creation. */
  maxRunMs: number;
  result?: CallToolResult;
  error?: TaskError;
  abort: AbortController;
  /** `tasks/cancel` or a shutdown asked it to stop; it reads `working` until the work has ended. */
  stopping: boolean;
  /** Settles when the work has ended. */
  settled: Promise<void>;
  /** The work has ended (its promise settled). Only then may the record be evicted. */
  done: boolean;
  /** The watchdog gave up on work that never ended. It no longer counts, and may be evicted. */
  abandoned: boolean;
  /** Counted in `running`. */
  counted: boolean;
  sensitive: boolean;
  watchdog?: NodeJS.Timeout;
  expiry?: NodeJS.Timeout;
}

export interface TaskStoreOptions {
  now?: () => number;
  max?: number;
  newId?: () => string;
}

const CANCELLED_MESSAGE = "Cancelled. Files already saved are kept; call download_course_files again to continue.";
const STOPPING_MESSAGE = "Stopping…";
const STOPPED_MESSAGE = "The download stopped unexpectedly. Files already saved are kept; call download_course_files again to continue.";

/**
 * The background work of a 2026-07-28 client that supports Tasks.
 *
 * It lives in the long-lived runtime, not in the per-request MCP server the
 * HTTP handler builds for every request, so a task outlives the request that
 * started it and answers a `tasks/get` that arrives on another connection.
 *
 * - **Unguessable ids.** 192 random bits, never a counter, since an id is all
 *   `tasks/get` needs (the spec treats it as a bearer token).
 * - **Bounded, and never at the cost of a live sync.** At most `max` tasks. A
 *   new one drops expired ones, then the oldest whose work has ended. A
 *   record whose work is still running is never dropped, cancelled or not, so
 *   a cancel loop cannot pile up more live syncs than `max`. When every slot
 *   is live, `create` says so and the caller runs the call synchronously.
 * - **Kept for an hour after it finished** (`ttlMs`), by a lazy check and by
 *   an unref'd timer, so a result neither lingers nor needs a poll to go.
 *   A working task has no such expiry: it ends with its own time limit, and a
 *   watchdog gives up on it a little after that.
 * - **Cancel is cooperative and honest.** `cancel` asks the work to stop; the
 *   task reads `working` ("Stopping…") until the work has ended, and then
 *   `cancelled`, so a client that sees `cancelled` can start the next run.
 * - **Holds the tool's answer.** The text the synchronous call would have
 *   returned. It can hold a sign-in approval number, which is why such an
 *   answer is dropped once read (see `markSensitive`). No credential is in it.
 *
 * Why: #498, phase 3 step 7.
 */
export class TaskStore {
  private readonly tasks = new Map<string, TaskRecord>();
  /** Every record whose work has not ended, including ones the watchdog abandoned and eviction dropped. */
  private readonly unsettled = new Set<TaskRecord>();
  private readonly listeners = new Set<(active: number) => void>();
  private working = 0;
  private closed = false;
  private readonly now: () => number;
  private readonly retentionNow: () => number;
  private readonly max: number;
  private readonly newId: () => string;

  constructor(options: TaskStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    // Keep the injected clock for deterministic callers; production retention measures elapsed time.
    this.retentionNow = options.now ?? (() => Math.floor(performance.now()));
    this.max = options.max ?? MAX_TASKS;
    this.newId = options.newId ?? (() => `bst1.${randomBytes(24).toString("base64url")}`);
  }

  /** How many tasks have work still going. */
  get running(): number {
    return this.working;
  }

  /**
   * What keeps the runtime from idling out: tasks working, plus finished
   * tasks whose result is still kept. At most an hour after the last task
   * finished, and 0 once every result has been read or has expired.
   */
  get active(): number {
    let held = 0;
    for (const record of this.tasks.values()) if (record.status === "completed" && record.result) held += 1;
    return this.working + held;
  }

  /** Tells `listener` whenever `active` changes. Returns the way to stop. */
  onActivityChange(listener: (active: number) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Start `work` in the background and return the task as a `tools/call`
   * answers it, or undefined when there is no room or the store is shutting
   * down (the caller then runs the call synchronously). `work` returns the
   * tool's answer. An error thrown by it fails the task.
   */
  create(work: (run: TaskRun) => Promise<CallToolResult>, options: TaskOptions = {}): WireTask | undefined {
    if (this.closed) return undefined;
    this.prune();
    while (this.tasks.size >= this.max) {
      const evictable = [...this.tasks.values()].find((task) => task.done || task.abandoned);
      if (!evictable) return undefined;
      this.drop(evictable);
    }
    const created = this.now();
    const maxRunMs = options.maxRunMs ?? DEFAULT_MAX_RUN_MS;
    const record: TaskRecord = {
      id: this.newId(),
      status: "working",
      statusMessage: "Starting",
      createdAt: created,
      lastUpdatedAt: created,
      maxRunMs,
      abort: new AbortController(),
      settled: Promise.resolve(),
      stopping: false,
      done: false,
      abandoned: false,
      counted: true,
      sensitive: false,
    };
    // The record is in the map before the work starts, so a tasks/get for the
    // id this returns always finds it (the spec's rule for creating a task).
    this.tasks.set(record.id, record);
    this.unsettled.add(record);
    this.working += 1;
    record.watchdog = setTimeout(() => this.giveUp(record, maxRunMs + WATCHDOG_GRACE_MS), maxRunMs + WATCHDOG_GRACE_MS);
    record.watchdog.unref();
    const run: TaskRun = {
      signal: record.abort.signal,
      progress: (message) => {
        if (record.status !== "working" || record.stopping) return;
        record.statusMessage = message;
        record.lastUpdatedAt = this.now();
      },
      markSensitive: () => { record.sensitive = true; },
    };
    const usage = currentUsage();
    usage?.diagnostic?.accept();
    record.settled = this.execute(record, work, run);
    this.notify();
    return this.wire(record, "task");
  }

  /** The task as `tasks/get` answers it, or undefined when it is unknown or has expired. */
  get(id: string): WireTask | undefined {
    this.prune();
    const record = this.tasks.get(id);
    if (!record) return undefined;
    const task = this.wire(record, "complete");
    // An answer with an approval number is handed over once: the client has it now.
    if (record.sensitive && record.status === "completed") {
      this.drop(record);
      this.notify();
    }
    return task;
  }

  /**
   * Ask a task to stop. False when the id is unknown or expired. A task that
   * already ended is left as it is (the acknowledgement is the same). A
   * working one is asked to stop and reads `working`, "Stopping…", until its
   * work has ended; then it reads `cancelled`.
   */
  cancel(id: string): boolean {
    this.prune();
    const record = this.tasks.get(id);
    if (!record) return false;
    if (this.stop(record, STOPPING_MESSAGE)) {
      // The task ID is a bearer token; do not log it or the tool arguments.
      log("INFO", "Background task cancellation requested by the client");
    }
    return true;
  }

  /**
   * Stop taking new tasks, ask every working one to stop, and wait (at most
   * SHUTDOWN_WAIT_MS) until their work has ended, so their files and manifests
   * are settled. A call that arrives meanwhile runs synchronously.
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    for (const record of this.unsettled) this.stop(record, STOPPING_MESSAGE);
    const pending = [...this.unsettled].map((record) => record.settled);
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), SHUTDOWN_WAIT_MS);
      timer.unref();
    });
    const outcome = await Promise.race([Promise.all(pending).then(() => "stopped" as const), timedOut]);
    clearTimeout(timer);
    if (outcome === "timeout") log("WARN", `${this.unsettled.size} background task(s) did not stop within ${SHUTDOWN_WAIT_MS / 1000}s; shutting down anyway`);
  }

  /** Whether the id is known, without reading (and so without consuming) the task. */
  has(id: string): boolean {
    this.prune();
    return this.tasks.has(id);
  }

  private async execute(record: TaskRecord, work: (run: TaskRun) => Promise<CallToolResult>, run: TaskRun): Promise<void> {
    {
      let outcome: { result: CallToolResult } | { error: unknown };
      try {
        outcome = { result: await work(run) };
      } catch (error) {
        log("ERROR", "A background task stopped unexpectedly", error);
        outcome = { error };
      }
      record.done = true;
      this.unsettled.delete(record);
      clearTimeout(record.watchdog);
      this.uncount(record);
      if (!record.abandoned) {
        if (record.stopping) this.finish(record, "cancelled", { statusMessage: CANCELLED_MESSAGE });
        else if ("result" in outcome) this.finish(record, "completed", { result: outcome.result });
        else this.finish(record, "failed", { error: { code: -32603, message: STOPPED_MESSAGE }, statusMessage: STOPPED_MESSAGE });
      }
      this.notify();
    }
  }

  /** Work that never ended by its deadline: fail the task, free its slot and the runtime's idle timer. */
  private giveUp(record: TaskRecord, afterMs: number): void {
    if (record.done || record.abandoned) return;
    const message = `stopped: did not finish within ${Math.ceil(afterMs / 60_000)} minutes`;
    log("WARN", `A background task ${message}`);
    record.abandoned = true;
    record.abort.abort("watchdog");
    this.uncount(record);
    this.finish(record, "failed", { error: { code: -32603, message }, statusMessage: message });
    this.notify();
  }

  private stop(record: TaskRecord, message: string): boolean {
    if (record.status !== "working" || record.stopping || record.done) return false;
    record.stopping = true;
    record.statusMessage = message;
    record.lastUpdatedAt = this.now();
    record.abort.abort("cancelled");
    return true;
  }

  private finish(record: TaskRecord, status: Exclude<TaskStatus, "working">, fields: { result?: CallToolResult; error?: TaskError; statusMessage?: string }): void {
    const trace = currentUsage()?.diagnostic;
    if (trace) {
      if (status !== "completed") {
        trace.step("task");
        trace.fail(status === "cancelled" ? "cancelled" : record.abandoned ? "timeout" : "failed");
      }
      trace.finish(status === "completed" && !fields.result?.isError ? "success" : "error",
        resultErrorKind(fields.result), "completion");
    }
    record.status = status;
    record.finishedAt = this.now();
    const finishedRetentionAt = this.retentionNow();
    record.finishedRetentionAt = finishedRetentionAt;
    record.lastUpdatedAt = record.finishedAt;
    if (fields.result) record.result = fields.result;
    if (fields.error) record.error = fields.error;
    // A finished task's status message describes how it ended, never the last progress line.
    record.statusMessage = fields.statusMessage ?? (status === "completed" ? "Finished" : record.statusMessage);
    // Gone an hour after it finished (ten minutes, for an answer holding an approval number),
    // even if no one asks again.
    this.armExpiry(record, finishedRetentionAt, this.keepMs(record) + 1);
  }

  private armExpiry(record: TaskRecord, finishedRetentionAt: number, delayMs: number): void {
    clearTimeout(record.expiry);
    record.expiry = setTimeout(() => {
      if (this.tasks.get(record.id) !== record) return;
      const activeBefore = this.active;
      this.prune();
      if (this.tasks.get(record.id) === record) {
        // A clock injected by a caller may not have advanced with the timer.
        // Keep the same result scheduled, without spinning or rearming a dropped record.
        const keep = this.keepMs(record);
        const remaining = keep - (this.retentionNow() - finishedRetentionAt);
        this.armExpiry(record, finishedRetentionAt, Math.min(keep + 1, Math.max(1, remaining + 1)));
        if (this.active !== activeBefore) this.notify();
      } else {
        this.notify();
      }
    }, delayMs);
    record.expiry.unref();
  }

  /**
   * `ttlMs` as the spec counts it: from the task's creation. While it works, its time limit plus
   * the hour its result will be kept after that. Once it has finished, the hour from when it did.
   */
  private ttlOf(record: TaskRecord): number {
    return record.finishedAt === undefined
      ? record.maxRunMs + TASK_TTL_MS
      : record.finishedAt + this.keepMs(record) - record.createdAt;
  }

  private keepMs(record: TaskRecord): number {
    return record.sensitive ? SENSITIVE_KEEP_MS : TASK_TTL_MS;
  }

  /** Forget a record. Its work, if it has not ended, stays in `unsettled` until it does. */
  private drop(record: TaskRecord): void {
    clearTimeout(record.expiry);
    this.tasks.delete(record.id);
  }

  /** Forget results that have been kept long enough. Never a record whose work is still running. */
  private prune(): void {
    const now = this.retentionNow();
    for (const record of [...this.tasks.values()]) {
      if (record.finishedRetentionAt === undefined || !(record.done || record.abandoned)) continue;
      if (now - record.finishedRetentionAt >= this.keepMs(record)) this.drop(record);
    }
  }

  private uncount(record: TaskRecord): void {
    if (!record.counted) return;
    record.counted = false;
    this.working -= 1;
  }

  private notify(): void {
    const active = this.active;
    for (const listener of this.listeners) {
      try {
        listener(active);
      } catch (error) {
        log("ERROR", "A task listener failed", error);
      }
    }
  }

  private wire(record: TaskRecord, resultType: "task" | "complete"): WireTask {
    const task: WireTask = {
      resultType,
      taskId: record.id,
      status: record.status,
      ...(record.statusMessage === undefined ? {} : { statusMessage: record.statusMessage }),
      createdAt: new Date(record.createdAt).toISOString(),
      lastUpdatedAt: new Date(record.lastUpdatedAt).toISOString(),
      ttlMs: this.ttlOf(record),
    };
    if (record.status === "working") task.pollIntervalMs = TASK_POLL_INTERVAL_MS;
    if (record.status === "completed" && record.result) task.result = record.result;
    if (record.status === "failed" && record.error) task.error = record.error;
    return task;
  }
}

/**
 * Whether this tool call may be answered with a task: it is a 2026-07-28
 * request (it carries that revision's envelope) and its own `_meta` lists the
 * Tasks extension. Read from the request, never from a connection: modern
 * requests are stateless. `ctx` is the SDK's request context.
 */
export function requestAcceptsTasks(ctx: any): boolean {
  const envelope = ctx?.mcpReq?.envelope;
  if (envelope?.[PROTOCOL_VERSION_META_KEY] === undefined) return false;
  return declaresTasks(envelope[CLIENT_CAPABILITIES_META_KEY]);
}

function declaresTasks(capabilities: unknown): boolean {
  const declared = (capabilities as { extensions?: Record<string, unknown> } | undefined)?.extensions?.[TASKS_EXTENSION];
  return declared !== null && typeof declared === "object" && !Array.isArray(declared);
}

const TaskIdParams = z.looseObject({ taskId: z.string().min(1).max(512) });

/**
 * Serve `tasks/get`, `tasks/cancel` and `tasks/update` on a server built for a
 * 2026-07-28 request, and declare the Tasks extension. Never called for an
 * older client, whose `initialize` answer must stay what it was.
 *
 * The spec's rules, which the tests pin:
 * - a client that did not declare the extension on this request gets -32021
 *   (Missing Required Client Capability);
 * - an unknown or expired id is -32602 (Invalid params);
 * - `tasks/cancel` and `tasks/update` are acknowledged with an empty result.
 *   No task here ever asks its client for input, so no `inputResponses` key is
 *   ever outstanding, and the spec says to ignore responses to those.
 */
export function attachTaskMethods(mcp: McpServer, store: TaskStore): void {
  const server = mcp.server;
  const requireDeclared = (ctx: any): void => {
    if (declaresTasks(ctx?.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META_KEY])) return;
    throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
  };
  const unknown = (): ProtocolError => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

  server.setRequestHandler("tasks/get", { params: TaskIdParams }, (params: { taskId: string }, ctx: unknown) => {
    requireDeclared(ctx);
    const task = store.get(params.taskId);
    if (!task) throw unknown();
    return task;
  });
  server.setRequestHandler("tasks/cancel", { params: TaskIdParams }, (params: { taskId: string }, ctx: unknown) => {
    requireDeclared(ctx);
    if (!store.cancel(params.taskId)) throw unknown();
    return { resultType: "complete" };
  });
  server.setRequestHandler("tasks/update", { params: TaskIdParams }, (params: { taskId: string }, ctx: unknown) => {
    requireDeclared(ctx);
    if (!store.has(params.taskId)) throw unknown();
    return { resultType: "complete" };
  });
  server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
}
