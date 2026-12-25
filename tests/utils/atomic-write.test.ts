import { describe, it, expect, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFileAtomic, writeFileAtomicSync } from "../../src/utils/atomic-write.js";

/**
 * A crash or a second writer mid-write must never leave a truncated
 * session or config file. Stage to a sibling temp file, then rename.
 */

async function targetFile(name: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bmcp-atomic-"));
  return path.join(dir, name);
}

async function expectNoStaging(target: string) {
  const files = await fs.readdir(path.dirname(target));
  expect(files.filter((name) => name.includes(".tmp-"))).toEqual([]);
}
const isWindows = process.platform === "win32";

describe("writeFileAtomic", () => {
  it("writes the content and leaves no temp file behind", async () => {
    const target = await targetFile("session.json");
    await writeFileAtomic(target, '{"a":1}');
    expect(await fs.readFile(target, "utf-8")).toBe('{"a":1}');
    await expectNoStaging(target);
  });

  it("replaces an existing file completely", async () => {
    const target = await targetFile("config.json");
    await writeFileAtomic(target, "a much longer first payload that must vanish");
    await writeFileAtomic(target, "short");
    expect(await fs.readFile(target, "utf-8")).toBe("short");
  });

  it("removes the old file before the rename when asked to discard it", async () => {
    const target = await targetFile("address.json");
    await writeFileAtomic(target, "old");
    const seen: Array<string | null> = [];
    const renameImpl = async (from: string, to: string) => {
      seen.push(await fs.readFile(to, "utf-8").catch(() => null));
      await fs.rename(from, to);
    };
    await writeFileAtomic(target, "new", { discardExisting: true, renameImpl });
    expect(seen).toEqual([null]);
    expect(await fs.readFile(target, "utf-8")).toBe("new");
    await expectNoStaging(target);
  });

  it("keeps the old file when it is not asked to discard it", async () => {
    const target = await targetFile("keeps.json");
    await writeFileAtomic(target, "old");
    const seen: Array<string | null> = [];
    const renameImpl = async (from: string, to: string) => {
      seen.push(await fs.readFile(to, "utf-8").catch(() => null));
      await fs.rename(from, to);
    };
    await writeFileAtomic(target, "new", { renameImpl });
    expect(seen).toEqual(["old"]);
  });

  it.skipIf(isWindows)("applies the requested mode", async () => {
    const target = await targetFile("secret");
    await writeFileAtomic(target, "x", { mode: 0o600 });
    const mode = (await fs.stat(target)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("retries a rename that fails transiently", async () => {
    const target = await targetFile("retry.json");
    let calls = 0;
    const renameImpl = vi.fn(async (from: string, to: string) => {
      calls++;
      if (calls === 1) {
        throw Object.assign(new Error("busy"), { code: "EPERM" });
      }
      await fs.rename(from, to);
    });
    await writeFileAtomic(target, "ok", { renameImpl, sleep: async () => {} });
    expect(renameImpl).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(target, "utf-8")).toBe("ok");
  });

  it("gives up after repeated failures and cleans up the temp file", async () => {
    const target = await targetFile("never.json");
    const renameImpl = vi.fn(async () => {
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    });
    await expect(
      writeFileAtomic(target, "x", { renameImpl, sleep: async () => {} })
    ).rejects.toThrow("locked");
    await expectNoStaging(target);
    expect(fsSync.existsSync(target)).toBe(false);
  });

  it("cleans up the staged file when the write itself fails", async () => {
    // A write that dies partway — ENOSPC, EIO — used to leave its temp file
    // behind, and the names are random, so every failure orphaned another
    // copy next to the config or session file it was staging.
    const target = await targetFile("session.json");
    async function* dyingSource() {
      yield "half of an encrypted record";
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    }

    await expect(
      writeFileAtomic(target, dyingSource() as unknown as string, { mode: 0o600 })
    ).rejects.toThrow("no space left on device");

    await expectNoStaging(target);
    expect(fsSync.existsSync(target)).toBe(false);
  });

  it("does not retry a non-transient error", async () => {
    const target = await targetFile("enoent.json");
    const renameImpl = vi.fn(async () => {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    });
    await expect(
      writeFileAtomic(target, "x", { renameImpl, sleep: async () => {} })
    ).rejects.toThrow("gone");
    expect(renameImpl).toHaveBeenCalledTimes(1);
  });
});

describe("writeFileAtomicSync", () => {
  it("writes the content and leaves no temp file behind", async () => {
    const target = await targetFile("config.json");
    writeFileAtomicSync(target, "{}\n", { mode: 0o600 });
    expect(fsSync.readFileSync(target, "utf-8")).toBe("{}\n");
    const leftovers = fsSync.readdirSync(path.dirname(target)).filter((n) => n.includes(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  it("cleans up the staged file when the write itself fails", async () => {
    const target = await targetFile("config.json");

    expect(() =>
      writeFileAtomicSync(target, { not: "writable" } as unknown as string, { mode: 0o600 })
    ).toThrow();

    const leftovers = fsSync.readdirSync(path.dirname(target)).filter((n) => n.includes(".tmp-"));
    expect(leftovers).toEqual([]);
    expect(fsSync.existsSync(target)).toBe(false);
  });
});
