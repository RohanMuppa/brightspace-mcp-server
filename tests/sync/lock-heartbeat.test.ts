import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import { tempRoot } from "./harness.js";
import path from "node:path";
import { LOCK_HEARTBEAT_MS, STALE_LOCK_MS, acquireSyncLock } from "../../src/sync/lock.js";
import { LOCK_NAME } from "../../src/sync/manifest.js";

/**
 * Lets a test hold the heartbeat's write open, to release the lock while a beat is in the middle of it,
 * and tells it when a write has landed, so it counts beats without polling the disk against a timeout.
 */
const write = vi.hoisted(() => ({
  gate: undefined as undefined | Promise<void>,
  delayMs: 0,
  entered: undefined as undefined | (() => void),
  landed: undefined as undefined | (() => void),
}));
vi.mock("../../src/utils/atomic-write.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/utils/atomic-write.js")>();
  return {
    ...original,
    writeFileAtomic: async (...args: Parameters<typeof original.writeFileAtomic>) => {
      write.entered?.();
      await write.gate;
      if (write.delayMs) await new Promise((resolve) => setTimeout(resolve, write.delayMs));
      try {
        return await original.writeFileAtomic(...args);
      } finally {
        write.landed?.();
      }
    },
  };
});

/**
 * A sync into one folder may run for two hours, longer than the age at which
 * a lock counts as stale. The owner renews the lock's start time while it
 * runs. Only the interval is faked; the clock is a variable.
 */

let root: string;
let clock: number;
const now = () => clock;
const MINUTE = 60_000;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  root = await tempRoot("bs-lock-");
  clock = Date.parse("2026-11-29T10:00:00.000Z");
});
afterEach(() => { vi.useRealTimers(); write.delayMs = 0; });

const startedAt = async (): Promise<number> => JSON.parse(await fs.readFile(path.join(root, LOCK_NAME), "utf8")).startedAt;

/**
 * Move the clock and the interval on by one beat, and wait for that beat's renewal to land on disk.
 * It waits on the write itself, not on a poll of the file: a poll has a deadline, and vi.waitFor also
 * moves the fake interval on at every poll. A beat that never writes leaves the test to its own timeout.
 */
async function beat(): Promise<void> {
  clock += LOCK_HEARTBEAT_MS;
  const landed = new Promise<void>((resolve) => { write.landed = resolve; });
  await vi.advanceTimersByTimeAsync(LOCK_HEARTBEAT_MS);
  await landed;
  write.landed = undefined;
  // The beat clears its in-flight mark a moment after the write: let it, or the next tick would be skipped.
  await new Promise((resolve) => setImmediate(resolve));
  expect(await startedAt()).toBe(clock);
}

describe("the sync lock of a long run", () => {
  it("keeps its lock for 90 minutes, and a second sync into the folder is refused at 61", async () => {
    const release = await acquireSyncLock(root, now);
    for (let elapsed = LOCK_HEARTBEAT_MS; elapsed <= 90 * MINUTE; elapsed += LOCK_HEARTBEAT_MS) {
      await beat();
      if (elapsed === 65 * MINUTE) {
        expect(clock - Date.parse("2026-11-29T10:00:00.000Z")).toBeGreaterThan(STALE_LOCK_MS);
        await expect(acquireSyncLock(root, now)).rejects.toThrow(/already running/);
      }
    }
    await expect(acquireSyncLock(root, now)).rejects.toThrow(/already running/);
    await release();
    await expect(fs.stat(path.join(root, LOCK_NAME))).rejects.toThrow();
    // Free again.
    await (await acquireSyncLock(root, now))();
  });

  it("counts a renewal however long its write takes, as a slow disk on Windows CI makes it", async () => {
    // A poll of the lock file gives up after one second; waiting on the write itself does not.
    write.delayMs = 1200;
    const release = await acquireSyncLock(root, now);
    await beat();
    write.delayMs = 0;
    await beat();
    await release();
  });

  it("is what keeps the lock: without a renewal, a lock over an hour old is taken over", async () => {
    await acquireSyncLock(root, now, 24 * 60 * MINUTE);
    clock += STALE_LOCK_MS + MINUTE;
    const second = await acquireSyncLock(root, now);
    await second();
  });

  it("stops renewing once released, and leaves no temporary file", async () => {
    const release = await acquireSyncLock(root, now);
    await beat();
    await release();
    clock += LOCK_HEARTBEAT_MS;
    await vi.advanceTimersByTimeAsync(LOCK_HEARTBEAT_MS * 3);
    expect(vi.getTimerCount()).toBe(0);
    expect((await fs.readdir(root)).filter((name) => name.includes(LOCK_NAME))).toEqual([]);
  });
});

describe("releasing a lock", () => {
  it("never leaves a lock behind when a heartbeat is in the middle of its write", async () => {
    const release = await acquireSyncLock(root, now);
    let open!: () => void;
    write.gate = new Promise<void>((resolve) => { open = resolve; });
    const inside = new Promise<void>((resolve) => { write.entered = resolve; });
    clock += LOCK_HEARTBEAT_MS;
    await vi.advanceTimersByTimeAsync(LOCK_HEARTBEAT_MS);
    await inside;

    let released = false;
    const done = release().then(() => { released = true; });
    // The release waits for the beat instead of racing it.
    await new Promise((resolve) => setImmediate(resolve));
    expect(released).toBe(false);
    open();
    await done;
    write.gate = undefined;
    write.entered = undefined;
    expect(await fs.readdir(root)).toEqual([]);
    // The next sync into the folder starts at once.
    await (await acquireSyncLock(root, now))();
  });

  it("removes a staging file a killed run left, on the next acquire, and keeps its name a dot file of the lock's", async () => {
    const leftover = path.join(root, `${LOCK_NAME}.tmp-0a1b2c3d4e5f`);
    await fs.writeFile(leftover, "{}");
    expect(path.basename(leftover).startsWith(".")).toBe(true);
    const release = await acquireSyncLock(root, now);
    expect(await fs.readdir(root)).toEqual([LOCK_NAME]);
    await release();
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("says another sync is running, not a raw EPERM, when the lock cannot be read for a moment", async () => {
    const release = await acquireSyncLock(root, now);
    const real = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, "readFile").mockImplementation(((target: unknown, ...rest: unknown[]) =>
      String(target).endsWith(LOCK_NAME)
        ? Promise.reject(Object.assign(new Error("operation not permitted"), { code: "EPERM" }))
        : (real as (...args: unknown[]) => unknown)(target, ...rest)) as never);
    await expect(acquireSyncLock(root, now)).rejects.toThrow(/already running/);
    spy.mockRestore();
    await release();
  });
});
