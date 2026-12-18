import { describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { registerDownloadCourseFiles } from "../../src/tools/download-course-files.js";
import { runSync } from "../../src/sync/sync-cli.js";
import { LOCK_NAME } from "../../src/sync/manifest.js";
import { fakeBrightspace, registerTool, useDestination, weekOne } from "./harness.js";

describe("destination lock write failures", () => {
  const disk = useDestination();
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
});
