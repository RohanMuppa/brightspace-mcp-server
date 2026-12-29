import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { SYNC_USAGE, parseSyncArgs, runSync } from "../../src/sync/sync-cli.js";
import { fakeBrightspace, ok, pdf, useDestination, weekOne, type Fake, type Step } from "./harness.js";

describe("parseSyncArgs", () => {
  const ok = (argv: string[]) => {
    const parsed = parseSyncArgs(argv);
    if ("error" in parsed) throw new Error(parsed.error);
    if ("help" in parsed) throw new Error("Unexpected help");
    return parsed;
  };

  it("reads every flag", () => {
    const parsed = ok(["--course", "42", "--dest", "/tmp/x", "--existing", "keep_both", "--module", "7", "--dry-run", "--json", "--max-files", "10"]);
    expect(parsed).toMatchObject({ courseId: 42, destination: path.resolve("/tmp/x"), existing: "keep_both", moduleId: 7, dryRun: true, json: true, maxFiles: 10 });
  });

  it("applies defaults and accepts --flag=value", () => {
    const parsed = ok(["--course=42", "--dest=/tmp/x"]);
    expect(parsed).toMatchObject({ courseId: 42, existing: "skip", dryRun: false, json: false });
    expect(parsed.moduleId).toBeUndefined();
    expect(parsed.maxFiles).toBeUndefined();
  });

  it("resolves a relative destination against the working directory", () => {
    expect(ok(["--course", "1", "--dest", "course"]).destination).toBe(path.resolve("course"));
  });

  it.each([
    [[], /--course/],
    [["--course", "42"], /--dest/],
    [["--dest", "/tmp/x"], /--course/],
    [["--course", "abc", "--dest", "/tmp/x"], /--course/],
    [["--course", "0", "--dest", "/tmp/x"], /--course/],
    [["--course", "1.5", "--dest", "/tmp/x"], /--course/],
    [["--course", "1", "--dest", "/tmp/x", "--existing", "overwrite"], /--existing/],
    [["--course", "1", "--dest", "/tmp/x", "--max-files", "0"], /--max-files/],
    [["--course", "1", "--dest", "/tmp/x", "--max-files", "-3"], /--max-files/],
    [["--course", "1", "--dest", "/tmp/x", "--module", "x"], /--module/],
    [["--course", "1", "--dest", "/tmp/x", "--bogus"], /--bogus/],
    [["--course", "1", "--dest"], /--dest/],
    [["--course", "1", "--dest", "/tmp/x", "stray"], /stray/],
  ])("rejects %j as a usage error", (argv, message) => {
    const parsed = parseSyncArgs(argv);
    expect(parsed).toMatchObject({ error: expect.stringMatching(message) });
  });

  it("recognises --help", () => {
    expect(parseSyncArgs(["--help"])).toEqual({ help: true });
  });
});

describe("runSync", () => {
  const disk = useDestination();
  const toc = weekOne();
  let fake: Fake;
  let out: string;
  let err: string;
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; } };
  beforeEach(() => {
    out = "";
    err = "";
  });

  const args = (...flags: string[]) => ["--course", "42", "--dest", disk.root, ...flags];
  async function go(argv: string[], topics: Record<number, Step> = { 10: ok("a"), 11: ok("b") }) {
    fake = await fakeBrightspace(toc, topics);
    return runSync(argv, io, { createClient: async () => fake.client, sleep: async () => {} });
  }

  it("exits 0 and prints a summary after a full success", async () => {
    expect(await go(args())).toBe(0);
    expect(out).toMatch(/2 downloaded/);
    expect(await fs.readdir(path.join(disk.root, "Week 1"))).toEqual(["A.pdf", "B.pdf"]);
  });

  it("with --json prints only one JSON object on stdout and human lines on stderr", async () => {
    expect(await go(args("--json"))).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed).toMatchObject({ courseId: 42, destination: disk.root, skippedExisting: 0, notAttempted: 0 });
    expect(parsed.downloaded).toEqual([{ path: "Week 1/A.pdf", bytes: pdf("a").length }, { path: "Week 1/B.pdf", bytes: pdf("b").length }]);
    expect(parsed.nonFiles).toEqual({ link: 0, media: 0, broken: 0, other: 0, unavailable: 0 });
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(err).toMatch(/Week 1\/A\.pdf/);
  });

  it.each([
    { contents: { Topics: [] }, partial: false },
    { contents: null, partial: true },
  ])("distinguishes unchecked Content from no new files in JSON and notifications: $partial", async ({ contents, partial }) => {
    const client = (await fakeBrightspace(contents, {})).client;
    const notify = vi.fn(async () => {});
    const code = await runSync(args("--json", "--notify"), io, {
      createClient: async () => client,
      notify,
      wait: async () => {},
    });
    expect(code).toBe(partial ? 1 : 0);
    expect(out.trim().split("\n")).toHaveLength(1);
    const result = JSON.parse(out);
    expect(result).toMatchObject({ downloaded: [], failed: [], notAttempted: 0 });
    if (partial) {
      expect(result.tocUnreadEntries).toBe(1);
      expect(err).toMatch(/could not read the full Content file list/i);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith({
        title: "Brightspace",
        message: "Course 42: could not check everything for new files",
      });
    } else {
      expect(result).not.toHaveProperty("tocUnreadEntries");
      expect(err).not.toMatch(/could not read the full Content file list/i);
      expect(notify).not.toHaveBeenCalled();
    }
  });

  it("keeps the saved bytes and counts when part of the Content list is unreadable", async () => {
    const inventory = weekOne();
    const one = inventory.Modules[0];
    const fixture = { Modules: [{ ...one, Topics: [one.Topics[0], null] }] };
    const fake = await fakeBrightspace(fixture, { 10: ok("a") });
    const notify = vi.fn(async () => {});
    const code = await runSync(args("--json", "--notify"), io, {
      createClient: async () => fake.client,
      notify,
      wait: async () => {},
    });

    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({
      downloaded: [{ path: "Week 1/A.pdf", bytes: pdf("a").length }],
      failed: [],
      notAttempted: 0,
      tocUnreadEntries: 1,
      tocTopicCount: 1,
    });
    expect(fake.requests.get(10)).toBe(1);
    expect(await fs.readFile(path.join(disk.root, "Week 1", "A.pdf"))).toEqual(pdf("a"));
    expect(notify).toHaveBeenCalledWith({
      title: "Brightspace",
      message: "Course 42: 1 new file; some could not be checked",
      openPath: disk.root,
    });
  });

  it("exits 1 when a file failed", async () => {
    expect(await go(args("--json"), { 10: { body: pdf("a") }, 11: { status: 404 } })).toBe(1);
    expect(JSON.parse(out).failed).toHaveLength(1);
  });

  it("exits 1 when files were not attempted", async () => {
    expect(await go(args("--max-files", "1", "--json"))).toBe(1);
    expect(JSON.parse(out).notAttempted).toBe(1);
  });

  it("exits 1 with the sign-in guidance when the session is gone", async () => {
    expect(await go(args(), { 10: { status: 401 } })).toBe(1);
    expect(out + err).toMatch(/auth/i);
  });

  it("exits 0 on a rerun that finds nothing new", async () => {
    await go(args());
    await fake.close();
    out = "";
    expect(await go(args("--json"), {})).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ skippedExisting: 2, downloaded: [] });
  });

  it.each([
    ["ENOSPC", /storage limit is full/, true],
    ["EDQUOT", /storage limit is full/, true],
    ["EACCES", /permission was denied/, true],
    ["EPERM", /permission was denied/, true],
    ["EROFS", /read-only drive/, true],
    ["EBUSY", /another program/i, true],
    ["EIO", /unexpected error/i, true],
    ["EROFS", /read-only drive/, false],
  ] as const)("reports %s (%s) before starting a sync (JSON=%s)", async (code, guidance, json) => {
    const missing = path.join(disk.parent, "new-course");
    const mkdir = vi.spyOn(fs, "mkdir").mockRejectedValueOnce(
      Object.assign(new Error("synthetic raw mkdir detail"), { code, syscall: "mkdir" }),
    );
    const createClient = vi.fn(async () => { throw new Error("client must not start"); });
    const notify = vi.fn(async () => {});
    const argv = ["--course", "42", "--dest", missing, ...(json ? ["--json", "--notify"] : [])];

    expect(await runSync(argv, io, { createClient, notify })).toBe(1);
    expect(mkdir).toHaveBeenCalledTimes(1);
    expect(mkdir).toHaveBeenCalledWith(missing, { recursive: true });
    expect(createClient).not.toHaveBeenCalled();
    expect(err).toMatch(guidance);
    expect(err + out).not.toContain("synthetic raw mkdir detail");
    if (json) {
      expect(out.trimEnd().split("\n")).toHaveLength(1);
      expect(JSON.parse(out)).toEqual({ error: err.trimEnd() });
      expect(notify.mock.calls).toEqual([[
        { title: "Brightspace", message: "Course 42: could not check for new files" },
      ]]);
    } else {
      expect(out).toBe("");
      expect(notify).not.toHaveBeenCalled();
    }
    await expect(fs.lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a dry run exits 0, lists the plan and writes nothing, even to a destination that does not exist yet", async () => {
    const missing = path.join(disk.parent, "later");
    expect(await go(["--course", "42", "--dest", missing, "--dry-run", "--json"], {})).toBe(0);
    expect(JSON.parse(out).planned).toEqual(["Week 1/A.pdf", "Week 1/B.pdf"]);
    await expect(fs.access(missing)).rejects.toThrow();
  });

  it("checks the destination before creating anything: a refused one leaves no folder behind", async () => {
    const os = await import("node:os");
    const fresh = path.join(os.homedir(), `.brightspace-sync-test-${process.pid}-${Date.now()}`, "nested");
    expect(await go(["--course", "42", "--dest", fresh, "--json"], {})).toBe(2);
    expect(JSON.parse(out).error).toMatch(/Cannot save into/);
    await expect(fs.access(path.dirname(fresh))).rejects.toThrow();
    expect(fake.tocReads()).toBe(0);
  });

  it("says a destination that is an existing file is not a directory, exit 2, before mkdir", async () => {
    const file = path.join(disk.parent, "afile");
    await fs.writeFile(file, "x");
    expect(await go(["--course", "42", "--dest", file, "--json"], {})).toBe(2);
    expect(JSON.parse(out).error).toMatch(/not a directory/);
    expect(await fs.readFile(file, "utf8")).toBe("x");
  });

  it("stops cleanly on an interrupt: exit 130, JSON still printed, no lock or partial file left", async () => {
    const controller = new AbortController();
    fake = await fakeBrightspace(toc, { 10: { body: pdf("a") }, 11: { body: pdf("b") } });
    const serve = fake.client.getRaw.getMockImplementation()!;
    fake.client.getRaw.mockImplementation(async (p: string, o: unknown) => {
      controller.abort("cancelled");
      return serve(p, o);
    });
    const code = await runSync(args("--json"), io, { createClient: async () => fake.client, signal: controller.signal });
    expect(code).toBe(130);
    expect(JSON.parse(out).stopped).toBe("cancelled");
    expect(err).toMatch(/Interrupted/);
    expect((await fs.readdir(disk.root)).filter((n) => n.startsWith(".download-") || n.endsWith(".lock"))).toEqual([]);
  });

  it("creates a missing destination for a real run", async () => {
    const fresh = path.join(disk.parent, "fresh", "nested");
    expect(await go(["--course", "42", "--dest", fresh])).toBe(0);
    expect(await fs.readdir(path.join(fresh, "Week 1"))).toHaveLength(2);
  });

  it.each([
    [["--course", "42"], false],
    [["--course", "42", "--dest", "/x", "--bogus", "--json"], true],
  ])("exits 2 on a usage error %j and prints the usage on stderr", async (argv) => {
    fake = await fakeBrightspace(toc, {});
    const create = vi.fn(async () => fake.client);
    expect(await runSync(argv, io, { createClient: create })).toBe(2);
    expect(create).not.toHaveBeenCalled();
    expect(err).toContain("Usage:");
    expect(argv.includes("--json") ? JSON.parse(out) : out).toEqual(argv.includes("--json") ? { error: "Unknown option: --bogus" } : "");
  });

  it("exits 2 for an unknown module and says so as JSON under --json", async () => {
    expect(await go(args("--module", "999", "--json"), {})).toBe(2);
    expect(JSON.parse(out).error).toMatch(/Module 999/);
  });

  it("exits 1 when Brightspace cannot be reached for the contents", async () => {
    fake = await fakeBrightspace(toc, {});
    fake.client.get.mockRejectedValue(new Error("boom"));
    expect(await runSync(args(), io, { createClient: async () => fake.client })).toBe(1);
    expect(err).toMatch(/could not sync the course/i);
  });

  it("does not echo a raw error message: it goes through the tools' wording, one clean short line", async () => {
    fake = await fakeBrightspace(toc, {});
    fake.client.get.mockRejectedValue(new Error(`secret-body \u001b[31mred\u001b[0m ${"x".repeat(2000)}`));
    expect(await runSync(args("--json"), io, { createClient: async () => fake.client })).toBe(1);
    expect(err).not.toContain("secret-body");
    expect(err).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
    expect(JSON.parse(out).error.length).toBeLessThanOrEqual(300);
  });

  it("strips escape characters and truncates a long input error", async () => {
    expect(await go(args("--module", "999"), {})).toBe(2);
    const { cleanLine } = await import("../../src/sync/sync-cli.js");
    expect(cleanLine(`a\u001b[2Jb\nc${"z".repeat(500)}`).length).toBeLessThanOrEqual(300);
    expect(cleanLine("a\u001b[2Jb\nc")).not.toMatch(/[\u0000-\u001f]/);
  });

  it("prints usage on stdout and exits 0 for --help", async () => {
    expect(await runSync(["--help"], io, { createClient: async () => { throw new Error("no"); } })).toBe(0);
    expect(out).toBe(SYNC_USAGE);
  });

  it("documents every flag in the usage", () => {
    for (const flag of ["--course", "--dest", "--existing", "--module", "--dry-run", "--json", "--max-files"]) expect(SYNC_USAGE).toContain(flag);
  });
});
