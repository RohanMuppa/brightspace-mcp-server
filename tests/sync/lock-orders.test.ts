import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";

/**
 * The sync's lock on a pretend disk. A scheduler picks which process does its next file operation, which one
 * dies, and when Windows refuses. So a second of this tries orders that real processes meet once in thousands
 * of runs, and a seed always gives the same one. The code of 8.3.8 let two processes in at seed 16.
 * After a change to src/sync/lock.ts, try more: LOCK_SEEDS=20000 npx vitest run tests/sync/lock-orders.test.ts
 */
const SEEDS = Number(process.env.LOCK_SEEDS ?? 100);

const disk = vi.hoisted(() => ({}) as Record<string, (...args: never[]) => Promise<unknown>>);
vi.mock("node:fs/promises", () => ({ default: disk }));

interface Worker { pid: number; dead?: boolean; holds?: boolean }
interface Step { by: Worker; run: () => void; waits?: number }

const current = new AsyncLocalStorage<Worker>();
const files = new Map<string, { content: string; mtimeMs: number }>();
let workers: Worker[], steps: Step[], clock: number, refusals: number, random: () => number;

const failure = (code: string) => Object.assign(new Error(code), { code, syscall: "open" });
const existing = (file: string) => files.get(file) ?? (() => { throw failure("ENOENT"); })();
/** What a process does next. The scheduler runs it, now or later. */
const step = <T>(act: () => T, waits?: number) =>
  new Promise<T>((resolve, reject) => {
    const run = () => { try { resolve(act()); } catch (error) { reject(error); } };
    steps.push({ by: current.getStore()!, run, waits });
  });
const onDisk = <T>(act: () => T) => step(() => { if (random() < refusals) throw failure("EPERM"); return act(); });
const sleep = (ms: number) => step(() => { clock += ms; }, ms);

Object.assign(disk, {
  // Creating a file and writing it are two steps, as on a real disk.
  async writeFile(file: string, content: string) {
    const made = await onDisk(() => {
      if (files.has(file)) throw failure("EEXIST");
      files.set(file, { content: "", mtimeMs: clock });
      return existing(file);
    });
    await step(() => Object.assign(made, { content, mtimeMs: clock }));
  },
  readFile: (file: string) => onDisk(() => existing(file).content),
  stat: (file: string) => step(() => ({ mtimeMs: existing(file).mtimeMs })),
  rm: (file: string) => onDisk(() => { existing(file); files.delete(file); }),
  readdir: () => step(() => []),
});
vi.stubGlobal("setTimeout", (done: () => void, ms: number) => void sleep(ms).then(done));
Object.defineProperty(process, "pid", { get: () => current.getStore()?.pid });
vi.spyOn(process, "kill").mockImplementation((pid) => {
  if (!workers.some((one) => one.pid === pid && !one.dead)) throw failure("ESRCH");
  return true;
});

const { acquireSyncLock } = await import("../../src/sync/lock.js");
const lock = () => acquireSyncLock("/", () => clock, 2 ** 30);
const promisesSettle = () => new Promise((resolve) => setImmediate(resolve));

/** Always the same numbers for the same seed (mulberry32). */
const numbers = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/** Three to five processes sync into one folder, a few times each. How many held the lock at once, at most? */
async function syncTogether(seed: number): Promise<number> {
  random = numbers(seed);
  [workers, steps, clock] = [[], [], Date.UTC(2026, 11, 25)];
  files.clear();
  refusals = random() < 0.3 ? 0.05 : 0;
  const [deathRate, turns] = [random() < 0.3 ? 0 : 0.05 * random(), 2 + Math.floor(2 * random())];
  let [deaths, most] = [0, 0];

  const start = () => {
    const self: Worker = { pid: 1000 + workers.length };
    workers.push(self);
    void current.run(self, async () => {
      for (let turn = 0; turn < turns; turn++) {
        const release = await lock().catch(() => null);
        if (release) {
          self.holds = true;
          most = Math.max(most, workers.filter((one) => one.holds && !one.dead).length);
          await sleep(1);
          self.holds = false;
          await release();
        }
        await sleep(1);
      }
    });
  };
  // Half of the time one has died in the middle of a takeover, a minute ago.
  if (random() < 0.5) {
    files.set("/.brightspace-sync.lock", { content: "{}", mtimeMs: clock - 60_000 });
    files.set("/.brightspace-sync.lock.takeover", { content: "dead", mtimeMs: clock - 60_000 });
  }
  for (let i = 3 + Math.floor(3 * random()); i > 0; i--) start();

  for (;;) {
    await promisesSettle();
    steps = steps.filter((one) => !one.by.dead);
    if (steps.length === 0) return most;
    // Half a minute may pass while everyone only waits. In the middle of a takeover its process would count as dead.
    if (random() < 0.2 && steps.every((one) => one.waits === 1 || one.waits === 25)) clock += 31_000;
    const [next] = steps.splice(Math.floor(random() * steps.length), 1);
    if (random() < deathRate && deaths++ < 10) {
      next.by.dead = true;
      start();
    } else next.run();
  }
}

/** Every process has died. Does a new one get the lock a minute later? */
async function lockAfterDeaths(): Promise<boolean> {
  for (const one of workers) one.dead = true;
  [steps, refusals, clock] = [[], 0, clock + 61_000];
  const last: Worker = { pid: 1 };
  workers.push(last);
  let got = false;
  void current.run(last, () => lock().then(() => { got = true; }, () => {}));
  for (await promisesSettle(); steps.length > 0; await promisesSettle()) steps.shift()!.run();
  return got;
}

it("lets one process at a time hold the lock, and never stays locked, in any order of file operations", { timeout: SEEDS * 200 }, async () => {
  expect(SEEDS, "LOCK_SEEDS").toBeGreaterThan(0);
  for (let seed = 1; seed <= SEEDS; seed++) {
    expect(await syncTogether(seed), `seed ${seed}: processes that held the lock at once`).toBeLessThan(2);
    expect(await lockAfterDeaths(), `seed ${seed}: a new process got the lock`).toBe(true);
  }
});
