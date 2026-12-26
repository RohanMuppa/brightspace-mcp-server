import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import fs from "node:fs/promises";
import { fillDisk, holdLockWrite, refuseFirst, tempRoot } from "./harness.js";
import path from "node:path";
import { LOCK_NAME, MANIFEST_NAME, SyncManifest, unchangedSinceSync } from "../../src/sync/manifest.js";
import { STALE_LOCK_MS, acquireSyncLock } from "../../src/sync/lock.js";
import { SyncInputError } from "../../src/sync/errors.js";

let dir: string;
beforeEach(async () => {
  dir = await tempRoot("manifest-lock-");
});

describe("SyncManifest", () => {
  it("starts empty and writes nothing until something changes", async () => {
    const manifest = await SyncManifest.load(dir);
    expect(manifest.get(1, 2)).toBeUndefined();
    await manifest.save();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("round-trips entries keyed by course and topic, written atomically", async () => {
    const manifest = await SyncManifest.load(dir);
    manifest.set(42, 10, { path: "Week 1/A.pdf", bytes: 7 });
    manifest.set(43, 10, { path: "Other/A.pdf", bytes: 8 });
    await manifest.save();
    expect(await fs.readdir(dir)).toEqual([MANIFEST_NAME]);
    const again = await SyncManifest.load(dir);
    expect(again.get(42, 10)).toEqual({ path: "Week 1/A.pdf", bytes: 7 });
    expect(again.get(43, 10)).toEqual({ path: "Other/A.pdf", bytes: 8 });
    expect(again.get(42, 11)).toBeUndefined();
  });

  it("keeps recorded size and modification time, and tells an unchanged file from an edited one", async () => {
    const manifest = await SyncManifest.load(dir);
    manifest.set(1, 2, { path: "a.pdf", bytes: 10, size: 10, mtimeMs: 1000.5 });
    await manifest.save();
    const entry = (await SyncManifest.load(dir)).get(1, 2)!;
    expect(entry).toEqual({ path: "a.pdf", bytes: 10, size: 10, mtimeMs: 1000.5 });
    expect(unchangedSinceSync(entry, { size: 10, mtimeMs: 1000.5 })).toBe(true);
    expect(unchangedSinceSync(entry, { size: 11, mtimeMs: 1000.5 })).toBe(false);
    expect(unchangedSinceSync(entry, { size: 10, mtimeMs: 2000 })).toBe(false);
    expect(unchangedSinceSync({ path: "a.pdf", bytes: 10 }, { size: 10, mtimeMs: 1000.5 })).toBe(false);
  });

  it("finds a path's owner case-insensitively", async () => {
    const manifest = await SyncManifest.load(dir);
    manifest.set(42, 10, { path: "Week 1/Notes.pdf", bytes: 1 });
    expect(manifest.ownerOf(42, "week 1/NOTES.pdf")).toBe(10);
    expect(manifest.ownerOf(42, "Week 1/Other.pdf")).toBeUndefined();
    expect(manifest.ownerOf(99, "Week 1/Notes.pdf")).toBeUndefined();
  });

  it.each([
    "not json",
    "[]",
    JSON.stringify({ courses: [] }),
    JSON.stringify({ courses: { 1: { 2: { path: "../../etc/passwd", bytes: 1 } } } }),
    JSON.stringify({ courses: { 1: { 2: { path: "/abs", bytes: 1 } } } }),
    JSON.stringify({ courses: { 1: { 2: { path: "a\\b", bytes: 1 } } } }),
    JSON.stringify({ courses: { 1: { 2: { path: "a//b", bytes: 1 } } } }),
    JSON.stringify({ courses: { 1: { 2: { path: "ok.pdf", bytes: "x" } } } }),
    JSON.stringify({ courses: { 1: { 2: null } } }),
  ])("ignores a malformed or unsafe manifest: %s", async (content) => {
    await fs.writeFile(path.join(dir, MANIFEST_NAME), content);
    expect((await SyncManifest.load(dir)).get(1, 2)).toBeUndefined();
  });
});

/** The pauses between two looks at a lock pass at once, so a lock that stays unreadable is not waited out. */
function skipPauses(): void {
  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => setImmediate(run)) as never);
  onTestFinished(() => timer.mockRestore());
}

describe("acquireSyncLock", () => {
  it("refuses a second sync while the first runs, then allows one after release", async () => {
    const release = await acquireSyncLock(dir);
    await expect(acquireSyncLock(dir)).rejects.toThrow(SyncInputError);
    await expect(acquireSyncLock(dir)).rejects.toThrow(/already running/);
    await release();
    expect(await fs.readdir(dir)).toEqual([]);
    await (await acquireSyncLock(dir))();
  });

  const lock = (pid: number, offset = 0) => JSON.stringify({ pid, startedAt: Date.now() + offset });
  it.each<[string, () => string]>([
    ["takes over a lock whose process is dead", () => lock(2 ** 31 - 2)],
    ["takes over a lock older than an hour even if the pid is alive", () => lock(process.pid, -STALE_LOCK_MS - 1000)],
    ["treats a lock that claims to start in the future as stale, even for a live pid", () => lock(process.pid, 10 * 24 * 3600_000)],
  ])("%s", async (_, contents) => {
    await fs.writeFile(path.join(dir, LOCK_NAME), contents());
    const release = await acquireSyncLock(dir);
    await release();
  });

  it.each([
    ["an old unreadable", "garbage", -60_000],
    ["an old empty", "", -60_000],
    ["an empty, future-dated", "", 24 * 3600_000],
  ])("takes over %s lock file", async (_, contents, offset) => {
    const file = path.join(dir, LOCK_NAME);
    await fs.writeFile(file, contents);
    const modified = new Date(Date.now() + offset);
    await fs.utimes(file, modified, modified);
    await (await acquireSyncLock(dir))();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("leaves a lock alone while its owner has created it and not written it yet", async () => {
    const held = holdLockWrite(path.join(dir, LOCK_NAME));
    const first = acquireSyncLock(dir);
    await held.created;
    const second = acquireSyncLock(dir);
    await held.retried;
    held.finish();
    const outcomes = await Promise.allSettled([first, second]);
    expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "rejected"]);
    await expect(second).rejects.toThrow(`already running (process ${process.pid})`);
    await (await first)();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("refuses, and removes nothing, when a fresh lock never becomes readable", async () => {
    const file = path.join(dir, LOCK_NAME);
    await fs.writeFile(file, "");
    skipPauses();
    await expect(acquireSyncLock(dir)).rejects.toThrow(/already running/);
    expect(await fs.readdir(dir)).toEqual([LOCK_NAME]);
  });

  it("takes the lock when an empty one is released between the read and the look at its age", async () => {
    const file = path.join(dir, LOCK_NAME);
    await fs.writeFile(file, "");
    const real = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, "readFile").mockImplementationOnce((async (...args: unknown[]) => {
      const content = await real(...args);
      await fs.rm(file);
      return content;
    }) as never);
    try {
      await (await acquireSyncLock(dir))();
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it.each([
    ["now", 0],
    // Two processes' clocks can differ by some milliseconds on Windows.
    ["by a clock that is a little ahead", 2_000],
  ])("does not take over a lock a live process made %s", async (_, offset) => {
    const held = lock(process.pid, offset);
    await fs.writeFile(path.join(dir, LOCK_NAME), held);
    await expect(acquireSyncLock(dir)).rejects.toThrow(/already running/);
    expect(await fs.readFile(path.join(dir, LOCK_NAME), "utf8")).toBe(held);
  });

  it.each(["readFile", "writeFile", "rm"] as const)("takes over a dead owner's lock when Windows refuses each %s once", async (method) => {
    await fs.writeFile(path.join(dir, LOCK_NAME), lock(2 ** 31 - 2));
    const refused = refuseFirst(method, (file) => file.startsWith(path.join(dir, LOCK_NAME)));
    const release = await acquireSyncLock(dir);
    expect(refused.size).toBeGreaterThan(0);
    await release();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("removes its own lock when Windows refuses that once", async () => {
    const release = await acquireSyncLock(dir);
    const refused = refuseFirst("rm", (file) => file === path.join(dir, LOCK_NAME));
    await release();
    expect(refused.size).toBe(1);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("takes the lock when the old owner releases it while Windows refuses to remove it", async () => {
    const file = path.join(dir, LOCK_NAME);
    await fs.writeFile(file, lock(process.pid, -STALE_LOCK_MS - 1000));
    refuseFirst("rm", (target) => target === file, () => fs.rm(file));
    await (await acquireSyncLock(dir))();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it.each(["another sync's old lock", "its own lock"])("while Windows refuses to remove %s, leaves the lock that a third sync makes", async (which) => {
    const file = path.join(dir, LOCK_NAME);
    const third = lock(process.pid);
    const refuse = () => refuseFirst("rm", (target) => target === file, () => fs.writeFile(file, third));
    if (which === "its own lock") {
      const release = await acquireSyncLock(dir);
      refuse();
      await release();
    } else {
      await fs.writeFile(file, lock(process.pid, -STALE_LOCK_MS - 1000));
      refuse();
      await expect(acquireSyncLock(dir)).rejects.toThrow(/already running/);
    }
    expect(await fs.readFile(file, "utf8")).toBe(third);
    expect(await fs.readdir(dir)).toEqual([LOCK_NAME]);
  });

  it.each([
    ["its lock", LOCK_NAME, [], {}],
    ["all of its lock", LOCK_NAME, [], { fits: 10 }],
    ["its lock, and hears of it when closing the file", LOCK_NAME, [], { syscall: "close" }],
    ["the guard of a dead owner's lock", `${LOCK_NAME}.takeover`, [LOCK_NAME], {}],
  ])("reports a full disk every time, not another sync, when it cannot write %s", async (_, name, left, how) => {
    for (const file of left) await fs.writeFile(path.join(dir, file), lock(2 ** 31 - 2));
    fillDisk(path.join(dir, name), how);
    for (const _try of [1, 2]) await expect(acquireSyncLock(dir)).rejects.toThrow("ENOSPC");
    expect(await fs.readdir(dir)).toEqual(left);
  });

  it("reports the full disk when Windows does not let it remove the empty lock either", async () => {
    fillDisk(path.join(dir, LOCK_NAME));
    const refused: Set<string> = refuseFirst("rm", () => true, async () => refused.clear());
    await expect(acquireSyncLock(dir)).rejects.toThrow("ENOSPC");
  });

  it("leaves the lock of a sync that took over before its own write failed", async () => {
    const [file, other, third] = [path.join(dir, LOCK_NAME), path.join(dir, "other"), lock(process.pid)];
    await fs.writeFile(other, third);
    fillDisk(file, { meanwhile: () => fs.rename(other, file) });
    await expect(acquireSyncLock(dir)).rejects.toThrow("ENOSPC");
    expect(await fs.readFile(file, "utf8")).toBe(third);
  });

  it("leaves nothing behind after taking over a stale lock", async () => {
    await fs.writeFile(path.join(dir, LOCK_NAME), lock(2 ** 31 - 2));
    const release = await acquireSyncLock(dir);
    expect((await fs.readdir(dir)).sort()).toEqual([LOCK_NAME]);
    await release();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("lets exactly one of several processes take over a stale lock", async () => {
    await fs.writeFile(path.join(dir, LOCK_NAME), lock(2 ** 31 - 2));
    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => acquireSyncLock(dir)));
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    for (const o of outcomes) if (o.status === "rejected") expect(o.reason).toBeInstanceOf(SyncInputError);
    expect((await fs.readdir(dir)).sort()).toEqual([LOCK_NAME]);
  });

  it("release removes only a lock that still holds its own token", async () => {
    const release = await acquireSyncLock(dir);
    // Another sync took the file over (after judging ours stale): its lock must survive our late release.
    await fs.writeFile(path.join(dir, LOCK_NAME), JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: "someone-else" }));
    await release();
    expect(JSON.parse(await fs.readFile(path.join(dir, LOCK_NAME), "utf8")).token).toBe("someone-else");
  });

  it("release is harmless when the lock is already gone", async () => {
    const release = await acquireSyncLock(dir);
    await fs.rm(path.join(dir, LOCK_NAME));
    await expect(release()).resolves.toBeUndefined();
  });

  it.each([
    ["live", JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: "live" })],
    ["created and not written yet", ""],
  ])("re-reads before removing: a lock that is %s after it was judged stale is left alone", async (_, live) => {
    skipPauses();
    const file = path.join(dir, LOCK_NAME);
    await fs.writeFile(file, live);
    // The first read (the judgement) sees a stale lock; the file itself has an owner by the re-read.
    const staleView = lock(2 ** 31 - 2);
    const real = fs.readFile;
    let first = true;
    const spy = vi.spyOn(fs, "readFile").mockImplementation((async (target: any, ...rest: any[]) => {
      if (first && String(target) === file) {
        first = false;
        return staleView;
      }
      return (real as any)(target, ...rest);
    }) as any);
    try {
      await expect(acquireSyncLock(dir)).rejects.toThrow(/already running/);
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(file, "utf8")).toBe(live);
    expect((await fs.readdir(dir)).sort()).toEqual([LOCK_NAME]);
  });

  describe("with a takeover guard left by a process that died inside it", () => {
    const leave = async (file: string, ago = 120_000) => {
      await fs.writeFile(file, "dead");
      const time = new Date(Date.now() - ago);
      await fs.utimes(file, time, time);
    };
    let guard: string;
    beforeEach(async () => {
      await fs.writeFile(path.join(dir, LOCK_NAME), lock(2 ** 31 - 2));
      guard = path.join(dir, `${LOCK_NAME}.takeover`);
      await leave(guard);
    });

    it("removes it", async () => {
      await (await acquireSyncLock(dir))();
      expect(await fs.readdir(dir)).toEqual([]);
    });

    it("removes it when Windows refuses that once", async () => {
      refuseFirst("rm", (file) => file === guard);
      await (await acquireSyncLock(dir))();
      expect(await fs.readdir(dir)).toEqual([]);
    });

    it("removes one that a clock set wrong has dated ahead", async () => {
      await leave(guard, -24 * 3600_000);
      await (await acquireSyncLock(dir))();
      expect(await fs.readdir(dir)).toEqual([]);
    });

    it("removes it when another process died removing it", async () => {
      await leave(`${guard}.takeover`);
      await (await acquireSyncLock(dir))();
      expect(await fs.readdir(dir)).toEqual([]);
    });

    it("leaves it to the sync that is removing it", async () => {
      skipPauses();
      await fs.writeFile(`${guard}.takeover`, "another sync's");
      await expect(acquireSyncLock(dir)).rejects.toThrow(/already running/);
      expect(await fs.readFile(guard, "utf8")).toBe("dead");
      expect(await fs.readFile(`${guard}.takeover`, "utf8")).toBe("another sync's");
    });

    // Two syncs find the old guard. One removes it and makes its own before the other comes to remove it.
    it.each([
      ["judged it", "writeFile", () => `${guard}.takeover`],
      ["was refused by Windows", "rm", () => guard],
    ] as const)("leaves the guard that another sync has made since this one %s", async (_, method, file) => {
      skipPauses();
      refuseFirst(method, (target) => target === file(), async () => {
        await fs.rm(guard, { force: true });
        await fs.writeFile(guard, "another sync's");
      });
      await expect(acquireSyncLock(dir)).rejects.toThrow(/already running/);
      expect(await fs.readFile(guard, "utf8")).toBe("another sync's");
    });
  });
});

