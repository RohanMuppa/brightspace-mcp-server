import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "./tool-fixtures.js";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  MAX_TASKS,
  SENSITIVE_KEEP_MS,
  SHUTDOWN_WAIT_MS,
  TASKS_EXTENSION,
  TASK_TTL_MS,
  TaskStore,
  WATCHDOG_GRACE_MS,
  requestAcceptsTasks,
  type TaskRun,
} from "../../src/tools/tasks.js";

/**
 * The task store on its own: no server and no real time (fake timers, which
 * also move the clock). The work of a task is a promise the test settles by hand.
 */

const MINUTE = 60_000;
const answer = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-29T10:00:00.000Z"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A task whose work waits for `finish`, handing the test the run it was given. */
function startHeld(store: TaskStore, maxRunMs?: number) {
  const finish = deferred<CallToolResult>();
  let run!: TaskRun;
  const task = store.create((given) => { run = given; return finish.promise; }, { maxRunMs });
  function complete(result: CallToolResult) {
    finish.resolve(result);
    return settle();
  }
  return { task: task!, finish, run: () => run, complete };
}

function heldTask(maxRunMs?: number) {
  const store = new TaskStore();
  return { store, held: startHeld(store, maxRunMs) };
}

/** Let the store's own promise callbacks run (the clock does not move). */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("TaskStore", () => {
  it("creates a working task the instant it is asked for, findable by its id", () => {
    const store = new TaskStore();
    const { task } = startHeld(store);
    expect(task).toMatchObject({
      resultType: "task",
      status: "working",
      createdAt: "2026-11-29T10:00:00.000Z",
      lastUpdatedAt: "2026-11-29T10:00:00.000Z",
      // The default time limit (2 hours) and the hour a result is kept after that, from creation.
      ttlMs: 3 * 3_600_000,
      pollIntervalMs: 5000,
    });
    expect(TASK_TTL_MS).toBe(3_600_000);
    expect(store.get(task.taskId)).toMatchObject({ resultType: "complete", taskId: task.taskId, status: "working" });
  });

  it("gives ids a client can use: at most 128 printable ASCII characters, no spaces, and never the same twice", () => {
    const store = new TaskStore({ max: 100 });
    const ids = Array.from({ length: 50 }, () => startHeld(store).task.taskId);
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[\x21-\x7e]{1,128}$/);
    for (const id of ids) expect(id.length).toBeGreaterThanOrEqual(32);
  });

  it("shows progress in the status message and moves lastUpdatedAt", () => {
    const { store, held } = heldTask();
    vi.setSystemTime(Date.now() + 3000);
    held.run().progress("14 of 37 files");
    expect(store.get(held.task.taskId)).toMatchObject({
      status: "working",
      statusMessage: "14 of 37 files",
      lastUpdatedAt: "2026-11-29T10:00:03.000Z",
    });
  });

  it("completes with exactly the result the work returned, and stops asking for polls", async () => {
    const { store, held } = heldTask();
    const result = answer("Course 42 saved");
    await held.complete(result);
    const done = store.get(held.task.taskId)!;
    expect(done.status).toBe("completed");
    expect(done.result).toBe(result);
    expect(done.pollIntervalMs).toBeUndefined();
    expect(done.error).toBeUndefined();
  });

  it("keeps a tool error as a completed task, which is what the spec says an isError result is", async () => {
    const { store, held } = heldTask();
    await held.complete({ ...answer("Something failed"), isError: true });
    expect(store.get(held.task.taskId)).toMatchObject({ status: "completed", result: { isError: true } });
  });

  it("fails the task with a JSON-RPC error and no internals when the work throws", async () => {
    const { store, held } = heldTask();
    held.finish.reject(new Error("secret internals /Users/someone/file"));
    await settle();
    const failed = store.get(held.task.taskId)!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toEqual({ code: -32603, message: expect.stringContaining("stopped unexpectedly") });
    expect(JSON.stringify(failed)).not.toContain("secret internals");
    expect(failed.result).toBeUndefined();
  });

  it("survives a listener that throws", async () => {
    const store = new TaskStore();
    store.onActivityChange(() => { throw new Error("boom"); });
    const seen: number[] = [];
    store.onActivityChange((active) => seen.push(active));
    const held = startHeld(store);
    await held.complete(answer("done"));
    expect(seen).toEqual([1, 1]);
    expect(store.get(held.task.taskId)?.status).toBe("completed");
  });
});

describe("ttlMs", () => {
  it("is the time limit plus an hour from creation while working, then the hour from when it finished", async () => {
    const { store, held } = heldTask(30 * MINUTE);
    expect(held.task.ttlMs).toBe(30 * MINUTE + TASK_TTL_MS);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(store.get(held.task.taskId)?.ttlMs).toBe(30 * MINUTE + TASK_TTL_MS);
    await held.complete(answer("done"));
    expect(store.get(held.task.taskId)?.ttlMs).toBe(10 * MINUTE + TASK_TTL_MS);
  });

  it("is ten minutes from when it finished for an answer holding an approval number", async () => {
    const { store, held } = heldTask(30 * MINUTE);
    held.run().markSensitive();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await held.complete(answer("enter 57"));
    expect(store.get(held.task.taskId)?.ttlMs).toBe(5 * MINUTE + SENSITIVE_KEEP_MS);
  });
});

describe("cancel", () => {
  it("acknowledges at once, aborts the work, and reads working (Stopping…) until the work has ended, then cancelled", async () => {
    const { store, held } = heldTask();
    expect(store.cancel(held.task.taskId)).toBe(true);
    expect(held.run().signal.aborted).toBe(true);
    expect(store.get(held.task.taskId)).toMatchObject({ status: "working", statusMessage: "Stopping…", pollIntervalMs: 5000 });
    expect(store.running).toBe(1);

    held.run().progress("a late progress line");
    expect(store.get(held.task.taskId)?.statusMessage).toBe("Stopping…");

    await held.complete(answer("late"));
    const after = store.get(held.task.taskId)!;
    expect(after).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("Cancelled") });
    expect(after.result).toBeUndefined();
    expect(store.running).toBe(0);
  });

  it("is cancelled when the cancel came first, even if the work then returns a result", async () => {
    const { store, held } = heldTask();
    store.cancel(held.task.taskId);
    await held.complete(answer("it finished anyway"));
    expect(store.get(held.task.taskId)?.status).toBe("cancelled");
  });

  it("stays completed when the work finished before the cancel arrived", async () => {
    const { store, held } = heldTask();
    await held.complete(answer("done"));
    expect(store.cancel(held.task.taskId)).toBe(true);
    expect(held.run().signal.aborted).toBe(false);
    expect(store.get(held.task.taskId)).toMatchObject({ status: "completed", result: answer("done") });
  });

  it("is acknowledged again for a task already stopping", () => {
    const { store, held } = heldTask();
    expect(store.cancel(held.task.taskId)).toBe(true);
    expect(store.cancel(held.task.taskId)).toBe(true);
  });

  it("does not know an id it never issued", () => {
    const store = new TaskStore();
    expect(store.get("nope")).toBeUndefined();
    expect(store.cancel("nope")).toBe(false);
    expect(store.has("nope")).toBe(false);
  });
});

describe("keeping results", () => {
  it("keeps a finished task for an hour after it finished, then forgets it without anyone asking", async () => {
    const store = new TaskStore();
    const seen: number[] = [];
    store.onActivityChange((active) => seen.push(active));
    const held = startHeld(store, 4 * 60 * MINUTE);
    await vi.advanceTimersByTimeAsync(90 * MINUTE);
    await held.complete(answer("done"));
    expect(store.active).toBe(1);
    await vi.advanceTimersByTimeAsync(TASK_TTL_MS - 1000);
    expect(store.has(held.task.taskId)).toBe(true);
    expect(store.active).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.has(held.task.taskId)).toBe(false);
    expect(store.active).toBe(0);
    // The listener heard it go with no poll in between.
    expect(seen.at(-1)).toBe(0);
  });

  it("does not expire a working task by the result's time to live", async () => {
    const { store, held } = heldTask(4 * 60 * MINUTE);
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    expect(store.get(held.task.taskId)?.status).toBe("working");
    expect(held.run().signal.aborted).toBe(false);
  });

  it("counts working tasks and tasks with a result kept as activity, and a failed one as none", async () => {
    const store = new TaskStore();
    const a = startHeld(store);
    const b = startHeld(store);
    expect(store.active).toBe(2);
    a.finish.resolve(answer("a"));
    b.finish.reject(new Error("x"));
    await settle();
    expect(store.running).toBe(0);
    expect(store.active).toBe(1);
  });

  it("hands an answer with an approval number over once: dropped after a read that saw it completed", async () => {
    const { store, held } = heldTask();
    held.run().markSensitive();
    await held.complete({ ...answer("Enter 57 in Authenticator"), isError: true });
    expect(store.active).toBe(1);
    const first = store.get(held.task.taskId)!;
    expect(first.status).toBe("completed");
    expect(JSON.stringify(first.result)).toContain("57");
    expect(store.has(held.task.taskId)).toBe(false);
    expect(store.get(held.task.taskId)).toBeUndefined();
    expect(store.active).toBe(0);
  });

  it("drops an unread answer with an approval number after ten minutes", async () => {
    const { store, held } = heldTask();
    held.run().markSensitive();
    await held.complete({ ...answer("Enter 57 in Authenticator"), isError: true });
    await vi.advanceTimersByTimeAsync(SENSITIVE_KEEP_MS - 1000);
    expect(store.has(held.task.taskId)).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.has(held.task.taskId)).toBe(false);
    expect(store.active).toBe(0);
  });

  it("keeps an ordinary answer through reads", async () => {
    const { store, held } = heldTask();
    await held.complete(answer("done"));
    expect(store.get(held.task.taskId)?.status).toBe("completed");
    expect(store.get(held.task.taskId)?.status).toBe("completed");
  });
});

describe("retention clock", () => {
  it.each([
    ["ordinary, backward", false, TASK_TTL_MS, -1],
    ["sensitive, backward", true, SENSITIVE_KEEP_MS, -1],
    ["ordinary, forward", false, TASK_TTL_MS, 1],
    ["sensitive, forward", true, SENSITIVE_KEEP_MS, 1],
  ] as const)("expires at the elapsed retention boundary (%s)", async (_, sensitive, keep, direction) => {
    const store = new TaskStore();
    const seen: number[] = [];
    store.onActivityChange((active) => seen.push(active));
    const held = startHeld(store);
    if (sensitive) held.run().markSensitive();
    await held.complete(answer("synthetic result"));

    const elapsedStart = performance.now();
    const wallAfter = Date.now() + direction * 2 * keep;
    vi.setSystemTime(wallAfter);
    expect(Date.now()).toBe(wallAfter);
    expect(performance.now()).toBe(elapsedStart);
    // No lookup before the deadline in backward cases. The forward cases
    // explicitly exercise lazy expiration without consuming a sensitive answer.
    const keptAfterJump = direction === 1 ? store.has(held.task.taskId) : store.active === 1;

    await vi.advanceTimersByTimeAsync(keep - 1);
    expect(performance.now() - elapsedStart).toBe(keep - 1);
    const justBefore = store.active;
    const seenBefore = [...seen];
    await vi.advanceTimersByTimeAsync(2);
    expect(performance.now() - elapsedStart).toBe(keep + 1);
    // Observe the timer and activity first: has() could lazily prune a result.
    const atExpiry = store.active;
    const seenAtExpiry = [...seen];
    const knownAfter = store.has(held.task.taskId);
    expect(JSON.stringify({ keptAfterJump, justBefore, seenBefore, atExpiry, seenAtExpiry, knownAfter })).toBe(
      JSON.stringify({ keptAfterJump: true, justBefore: 1, seenBefore: [1, 1],
        atExpiry: 0, seenAtExpiry: [1, 1, 0], knownAfter: false }),
    );
  });

  it("rearms a result timer while an injected clock is held still", async () => {
    let clock = Date.now();
    const store = new TaskStore({ now: () => clock });
    const seen: number[] = [];
    store.onActivityChange((active) => seen.push(active));
    const timerBase = vi.getTimerCount();
    const held = startHeld(store);
    await held.complete(answer("synthetic result"));

    await vi.advanceTimersByTimeAsync(TASK_TTL_MS + 1);
    const first = { active: store.active, seen: [...seen], timers: vi.getTimerCount() - timerBase };
    clock += TASK_TTL_MS;
    await vi.advanceTimersByTimeAsync(TASK_TTL_MS + 1);
    const second = { active: store.active, seen: [...seen], timers: vi.getTimerCount() - timerBase };
    const knownAfter = store.has(held.task.taskId);
    expect(JSON.stringify({ first, second, knownAfter })).toBe(JSON.stringify({
      first: { active: 1, seen: [1, 1], timers: 1 },
      second: { active: 0, seen: [1, 1, 0], timers: 0 },
      knownAfter: false,
    }));
  });

  it.each(["sensitive read", "eviction"] as const)("clears a rearmed expiry timer on %s", async (dropBy) => {
    const clock = Date.now();
    const store = new TaskStore({ now: () => clock, max: 1 });
    const seen: number[] = [];
    store.onActivityChange((active) => seen.push(active));
    const timerBase = vi.getTimerCount();
    const held = startHeld(store);
    const sensitive = dropBy === "sensitive read";
    const keep = sensitive ? SENSITIVE_KEEP_MS : TASK_TTL_MS;
    if (sensitive) held.run().markSensitive();
    await held.complete(answer("synthetic result"));

    await vi.advanceTimersByTimeAsync(keep + 1);
    const before = { active: store.active, seen: [...seen], timers: vi.getTimerCount() - timerBase };
    if (sensitive) {
      expect(store.get(held.task.taskId)).toMatchObject({ status: "completed", result: answer("synthetic result") });
    } else {
      const replacement = startHeld(store);
      expect(replacement.task.status).toBe("working");
    }
    const originalKnown = store.has(held.task.taskId);
    const afterDrop = { active: store.active, seen: [...seen], timers: vi.getTimerCount() - timerBase };
    await vi.advanceTimersByTimeAsync(keep + 1);
    const afterWait = { active: store.active, seen: [...seen], timers: vi.getTimerCount() - timerBase };
    const expectedAfter = sensitive
      ? { active: 0, seen: [1, 1, 0], timers: 0 }
      : { active: 1, seen: [1, 1, 1], timers: 1 };
    expect(JSON.stringify({ before, originalKnown, afterDrop, afterWait })).toBe(JSON.stringify({
      before: { active: 1, seen: [1, 1], timers: 1 },
      originalKnown: false, afterDrop: expectedAfter, afterWait: expectedAfter,
    }));
  });
});

describe("bounds", () => {
  it("makes room by dropping the oldest task whose work has ended, never one still running", async () => {
    const store = new TaskStore({ max: 3 });
    const first = startHeld(store);
    const second = startHeld(store);
    const third = startHeld(store);
    second.finish.resolve(answer("2"));
    first.finish.resolve(answer("1"));
    await settle();
    const fourth = startHeld(store);
    expect(store.get(first.task.taskId)).toBeUndefined();
    expect(store.get(second.task.taskId)).toBeDefined();
    expect(store.get(third.task.taskId)?.status).toBe("working");
    expect(store.get(fourth.task.taskId)?.status).toBe("working");
  });

  it("lets a task that was working while another was evicted finish normally afterwards", async () => {
    const store = new TaskStore({ max: 2 });
    const slow = startHeld(store);
    const quick = startHeld(store);
    await quick.complete(answer("quick"));
    const newer = startHeld(store);
    expect(store.has(quick.task.taskId)).toBe(false);
    await slow.complete(answer("slow"));
    expect(store.get(slow.task.taskId)).toMatchObject({ status: "completed", result: answer("slow") });
    expect(store.get(newer.task.taskId)?.status).toBe("working");
  });

  it("says there is no room when every slot holds work still running, so the caller can run the call synchronously", () => {
    const store = new TaskStore({ max: 2 });
    startHeld(store);
    startHeld(store);
    expect(store.create(() => new Promise(() => {}))).toBeUndefined();
    expect(store.running).toBe(2);
  });

  it("holds at most MAX_TASKS by default", () => {
    const store = new TaskStore();
    for (let i = 0; i < MAX_TASKS; i++) expect(store.create(() => new Promise(() => {}))).toBeDefined();
    expect(store.create(() => new Promise(() => {}))).toBeUndefined();
  });

  it("never has more than MAX_TASKS syncs alive, however many are started and cancelled", async () => {
    const store = new TaskStore();
    let live = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const started: string[] = [];
    let refused = 0;
    for (let i = 0; i < 40; i++) {
      const task = store.create(async () => {
        live += 1;
        peak = Math.max(peak, live);
        // Work that takes a while to notice it was cancelled.
        await new Promise<void>((resolve) => gates.push(resolve));
        live -= 1;
        return answer("x");
      });
      if (!task) { refused += 1; continue; }
      started.push(task.taskId);
      store.cancel(task.taskId);
      await settle();
    }
    expect(started).toHaveLength(MAX_TASKS);
    expect(refused).toBe(8);
    expect(live).toBe(MAX_TASKS);
    expect(peak).toBeLessThanOrEqual(MAX_TASKS);
    // Every id is still known while its work runs, so none can be started again unseen.
    for (const id of started) expect(store.get(id)?.status).toBe("working");

    // Work that ends frees its slot.
    gates.splice(0, 5).forEach((open) => open());
    await settle();
    expect(store.create(() => new Promise(() => {}))).toBeDefined();
    expect(live).toBe(MAX_TASKS - 5);
  });
});

describe("the watchdog", () => {
  it("fails a task that outlives its time limit and grace, frees its slot and stops counting it", async () => {
    const store = new TaskStore({ max: 1 });
    const seen: number[] = [];
    store.onActivityChange((active) => seen.push(active));
    const held = startHeld(store, 10 * MINUTE);
    await vi.advanceTimersByTimeAsync(10 * MINUTE + WATCHDOG_GRACE_MS - 1000);
    expect(store.get(held.task.taskId)?.status).toBe("working");
    await vi.advanceTimersByTimeAsync(2000);
    const failed = store.get(held.task.taskId)!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toEqual({ code: -32603, message: "stopped: did not finish within 15 minutes" });
    expect(failed.statusMessage).toBe("stopped: did not finish within 15 minutes");
    expect(held.run().signal.aborted).toBe(true);
    expect(store.running).toBe(0);
    expect(seen.at(-1)).toBe(0);

    // Its slot can be taken, though its work never ended.
    const next = store.create(() => new Promise(() => {}));
    expect(next).toBeDefined();
    expect(store.has(held.task.taskId)).toBe(false);
  });

  it("does not change a task whose work ended in time", async () => {
    const { store, held } = heldTask(10 * MINUTE);
    await held.complete(answer("done"));
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(store.get(held.task.taskId)?.status).toBe("completed");
  });

  it("leaves a failed task failed if its work finally ends later", async () => {
    const { store, held } = heldTask(MINUTE);
    await vi.advanceTimersByTimeAsync(MINUTE + WATCHDOG_GRACE_MS + 1000);
    await held.complete(answer("too late"));
    expect(store.get(held.task.taskId)?.status).toBe("failed");
    expect(store.running).toBe(0);
  });
});

describe("shutdown", () => {
  it("asks every working task to stop and waits until their work has ended", async () => {
    const { store, held } = heldTask();
    let ended = false;
    held.run().signal.addEventListener("abort", () => setTimeout(() => { ended = true; held.finish.resolve(answer("stopped")); }, 100));
    const stopped = store.shutdown();
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    expect(ended).toBe(true);
    expect(store.running).toBe(0);
    expect(store.get(held.task.taskId)?.status).toBe("cancelled");
  });

  it("makes no task once it has begun, so a call during or after it runs synchronously", async () => {
    const { store, held } = heldTask();
    const stopped = store.shutdown();
    expect(store.create(async () => answer("x"))).toBeUndefined();
    held.finish.resolve(answer("done"));
    await vi.advanceTimersByTimeAsync(0);
    await stopped;
    expect(store.create(async () => answer("x"))).toBeUndefined();
  });

  it("gives up waiting for work that never stops after SHUTDOWN_WAIT_MS, and says so", async () => {
    const store = new TaskStore();
    startHeld(store);
    let returned = false;
    const stopped = store.shutdown().then(() => { returned = true; });
    await vi.advanceTimersByTimeAsync(SHUTDOWN_WAIT_MS - 1000);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    await stopped;
    expect(returned).toBe(true);
  });

  it("also waits for work the watchdog gave up on and eviction forgot", async () => {
    const store = new TaskStore({ max: 1 });
    const hung = startHeld(store, MINUTE);
    await vi.advanceTimersByTimeAsync(MINUTE + WATCHDOG_GRACE_MS + 1000);
    store.create(() => new Promise(() => {}));
    expect(store.has(hung.task.taskId)).toBe(false);
    let returned = false;
    void store.shutdown().then(() => { returned = true; });
    await vi.advanceTimersByTimeAsync(SHUTDOWN_WAIT_MS - 1000);
    expect(returned).toBe(false);
    hung.finish.resolve(answer("late"));
  });
});

describe("requestAcceptsTasks", () => {
  const envelope = (capabilities: unknown, version: unknown = "2026-07-28") => ({
    mcpReq: { envelope: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": capabilities } },
  });

  it("is true for a 2026-07-28 request that lists the extension", () => {
    expect(requestAcceptsTasks(envelope({ extensions: { [TASKS_EXTENSION]: {} } }))).toBe(true);
  });

  it.each([
    ["no extensions", {}],
    ["other extensions only", { extensions: { "io.modelcontextprotocol/skills": {} } }],
    ["the extension as null", { extensions: { [TASKS_EXTENSION]: null } }],
    ["the extension as a string", { extensions: { [TASKS_EXTENSION]: "yes" } }],
    ["no capabilities at all", undefined],
  ])("is false with %s", (_name, capabilities) => {
    expect(requestAcceptsTasks(envelope(capabilities))).toBe(false);
  });

  it("is false without the 2026-07-28 envelope, whatever else the request says", () => {
    expect(requestAcceptsTasks(undefined)).toBe(false);
    expect(requestAcceptsTasks({})).toBe(false);
    expect(requestAcceptsTasks({ mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } } } } })).toBe(false);
  });
});
