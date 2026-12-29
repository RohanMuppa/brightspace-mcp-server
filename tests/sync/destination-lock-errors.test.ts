import { describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { registerDownloadCourseFiles } from "../../src/tools/download-course-files.js";
import { runSync } from "../../src/sync/sync-cli.js";
import { LOCK_NAME } from "../../src/sync/manifest.js";
import { fakeBrightspace, registerTool, useDestination, weekOne } from "./harness.js";

describe("destination lock write failures", () => {
  const disk = useDestination();

  it("sync says so when --dest runs through a file, and exits 2 without asking Brightspace", async () => {
    await fs.writeFile(path.join(disk.root, "notes.txt"), "mine");
    const createClient = vi.fn();
    let cli = "";
    const io = { stdout: () => {}, stderr: (s: string) => { cli += s; } };
    expect(await runSync(["--course", "42", "--dest", path.join(disk.root, "notes.txt", "course")], io, { createClient })).toBe(2);
    expect(cli).toContain("Part of the --dest path is not a directory.");
    expect(createClient).not.toHaveBeenCalled();
  });

  it.each([
    ["ENOSPC", false, /storage limit is full/],
    ["EDQUOT", true, /storage limit is full/],
    ["EROFS", false, /read-only drive/],
    ["EBUSY", true, /another program/i],
    ["EACCES", false, /permission was denied/],
    ["EPERM", true, /permission was denied/],
    ["EIO", false, /unexpected error/i],
    ["EIO", true, /unexpected error/i],
  ] as const)("reports %s while creating the lock or takeover guard (stale=%s), before fetching files", async (code, stale, guidance) => {
    const lock = path.join(await fs.realpath(disk.root), LOCK_NAME);
    if (stale) await fs.writeFile(lock, "{}");
    const failed = stale ? lock + ".takeover" : lock;
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      if (String(args[0]) === failed) throw Object.assign(new Error("raw synthetic filesystem detail"), { code, syscall: "write" });
      return write(...args);
    });
    const fake = await fakeBrightspace(weekOne(), {});
    const { call } = registerTool(fake, registerDownloadCourseFiles);
    const response = await call({ courseId: 42, downloadPath: disk.root });
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toMatch(guidance);
    expect(response.content[0].text).not.toContain("raw synthetic");
    let cli = "";
    const io = { stdout: (s: string) => { cli += s; }, stderr: (s: string) => { cli += s; } };
    expect(await runSync(["--course", "42", "--dest", disk.root], io, { createClient: async () => fake.client })).toBe(1);
    expect(cli).toMatch(guidance);
    expect(cli).not.toContain("raw synthetic");
    expect(fake.tocReads()).toBe(0);
    expect(fake.requests.size).toBe(0);
    // A failed takeover must not delete an earlier owner's record.
    expect(await fs.readdir(disk.root)).toEqual(stale ? [LOCK_NAME] : []);
  });

  // A full disk makes the file and then cannot fill it. Left behind, it would turn the next answers into "already running".
  it.each([[false], [true]])("names the full disk every time when the lock or guard is made but cannot be filled (stale=%s)", async (stale) => {
    const lock = path.join(await fs.realpath(disk.root), LOCK_NAME);
    if (stale) await fs.writeFile(lock, "{}");
    const failed = stale ? lock + ".takeover" : lock;
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      if (String(args[0]) !== failed) return write(...args);
      await write(args[0], "", args[2]);
      throw Object.assign(new Error("raw synthetic filesystem detail"), { code: "ENOSPC", syscall: "write" });
    });
    const { call } = registerTool(await fakeBrightspace(weekOne(), {}), registerDownloadCourseFiles);
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await call({ courseId: 42, downloadPath: disk.root });
      expect(response.content[0].text).toMatch(/storage limit is full/);
      expect(await fs.readdir(disk.root)).toEqual(stale ? [LOCK_NAME] : []);
    }
  });
});
