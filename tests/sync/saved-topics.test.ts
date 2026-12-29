import { beforeEach, describe, expect, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { registerDownloadCourseFiles } from "../../src/tools/download-course-files.js";
import { settleSavedTopicRecords } from "../../src/tools/download-file.js";
import { registerGetCourseContent } from "../../src/tools/get-course-content.js";
import { FIND_NEW_FILES_GUIDANCE } from "../../src/tools/tool-helpers.js";
import { markTopics, readSavedState, recordSyncRoot, useLedgerFile } from "../../src/sync/saved-topics.js";
import { SyncManifest } from "../../src/sync/manifest.js";
import { ApiError } from "../../src/api/errors.js";
import { fileTopic, fillDisk, holdLockWrite, module_, pdf, refuseFirst } from "./harness.js";
import { COURSE, deepModule, json, ledgerCourse, ORIGIN, setupLedger, withHomework, type LedgerCourse } from "./ledger-harness.js";

let dir: string;
let ledger: string;
beforeEach(async () => {
  ({ dir, ledger } = await setupLedger());
});

const { test: it, toc, bodies } = withHomework(2);
const syncRoots = async () => JSON.parse(await fs.readFile(ledger, "utf8")).schools[ORIGIN].syncRoots[String(COURSE)];

async function makeDir(name: string) {
  const folder = path.join(dir, name);
  await fs.mkdir(folder);
  return folder;
}

/** A student saves into their own layout, under their own name. */
async function saveOwnLayout(course: LedgerCourse, topicId: number, folder: string, name: string) {
  const target = path.join(dir, folder);
  await fs.mkdir(target, { recursive: true });
  const response = await course.downloadFile().call({ courseId: COURSE, topicId, downloadPath: target, customFilename: name });
  expect(response.isError).toBeUndefined();
  return json(response).filePath as string;
}

describe("download_file records the topic it saves", () => {
  it("records a content topic saved with downloadPath and customFilename into the student's own layout", async ({ course }) => {
    const saved = await saveOwnLayout(course, 12, "ECE 20002/homework/HW12", "HW12 - Problems.pdf");
    expect(path.basename(saved)).toBe("HW12 - Problems.pdf");

    const state = await readSavedState(ORIGIN, COURSE);
    expect(state.unreadable).toEqual([]);
    const [entry] = state.topics.get(12)!;
    expect(entry.path).toBe(saved);
    expect(entry.size).toBe(pdf("b").length);
    expect(Number.isNaN(Date.parse(entry.savedAt!))).toBe(false);
    expect(state.topics.has(10)).toBe(false);
  });

  it("does not record an inline read, which saves nothing", async ({ course }) => {
    await course.downloadFile().call({ courseId: COURSE, topicId: 12 });
    expect((await readSavedState(ORIGIN, COURSE)).topics.size).toBe(0);
  });

  it("still reports a successful download when the ledger cannot be written", async ({ course }) => {
    // The ledger's folder is a file, so every write fails.
    await fs.writeFile(path.join(dir, "blocker"), "x");
    useLedgerFile(path.join(dir, "blocker", "saved-topics.json"));
    const target = await makeDir("out");
    const response = await course.downloadFile().call({ courseId: COURSE, topicId: 12, downloadPath: target });
    expect(response.isError).toBeUndefined();
    expect(json(response).success).toBe(true);
    expect((await fs.readdir(target)).length).toBe(1);
  });
});

describe("get_whats_new", () => {
  it("is read-only, and its description sends the agent here instead of to modifiedSince", async ({ course }) => {
    const { config } = course.unsaved();
    expect(config.annotations?.readOnlyHint).toBe(true);
    expect(config.description).toContain(FIND_NEW_FILES_GUIDANCE);
  });

  it("lists a topic that was never saved", async ({ course }) => {
    const result = await course.diff();
    expect(result.complete).toBe(true);
    expect(result.unsaved.map((t: any) => t.topicId)).toEqual([10, 12]);
    expect(result.unsaved[1]).toMatchObject({ topicId: 12, fileName: "HW12.pdf", modulePath: ["Homework"] });
    expect(result.savedCount).toBe(0);
    expect(result.notice).toBeUndefined();
  });

  it("omits a topic that download_file saved into the student's own layout", async ({ course }) => {
    await saveOwnLayout(course, 12, "ECE 20002/homework/HW12", "HW12 - Problems.pdf");
    const result = await course.diff();
    expect(result.unsaved.map((t: any) => t.topicId)).toEqual([10]);
    expect(result.savedCount).toBe(1);
    expect(result.savedFileMissing).toEqual([]);
  });

  it("flags a saved topic whose file was deleted, and counts it as not saved", async ({ course }) => {
    const saved = await saveOwnLayout(course, 12, "ECE 20002/homework/HW12", "HW12 - Problems.pdf");
    await fs.rm(saved);
    const result = await course.diff();
    expect(result.unsaved.map((t: any) => t.topicId)).toEqual([10]);
    expect(result.savedFileMissing).toEqual([expect.objectContaining({ topicId: 12, savedTo: saved })]);
    expect(result.savedCount).toBe(0);
    expect(result.notice).toMatch(/savedFileMissing/);
  });

  it("treats files saved by download_course_files as saved", async ({ course }) => {
    const sync = course.tool(registerDownloadCourseFiles);
    const root = await makeDir("course");
    await sync.call({ courseId: COURSE, downloadPath: root, existing: "skip", maxFiles: 300, maxMinutes: 8, maxTotalMB: 100 });
    const result = await course.diff();
    expect(result.unsaved).toEqual([]);
    expect(result.savedCount).toBe(2);
    await fs.rm(path.join(root, "Homework", "HW11.pdf"));
    expect((await course.diff()).savedFileMissing.map((t: any) => t.topicId)).toEqual([10]);
  });

  it("reads the manifest in downloadPath, for a sync that ran before the ledger existed", async ({ course }) => {
    const root = path.join(dir, "old-sync");
    await fs.mkdir(path.join(root, "Homework"), { recursive: true });
    await fs.writeFile(path.join(root, "Homework", "HW11.pdf"), pdf("a"));
    await fs.writeFile(path.join(root, ".brightspace-sync.json"), JSON.stringify({ version: 1, courses: { [COURSE]: { 10: { path: "Homework/HW11.pdf", bytes: 1 } } } }));
    expect((await course.diff()).unsaved.map((t: any) => t.topicId)).toEqual([10, 12]);
    expect((await course.diff({ syncFolder: root })).unsaved.map((t: any) => t.topicId)).toEqual([12]);
  });

  it("keeps one school's saves from hiding another's topic with the same ids", async ({ course }) => {
    await saveOwnLayout(course, 12, "mine", "HW12.pdf");
    course.fake.client.origin = "https://other.brightspace.test";
    expect((await course.diff()).unsaved.map((t: any) => t.topicId)).toEqual([10, 12]);
  });

  it("limits the answer to one module", async () => {
    const two = { Modules: [module_(1, "A", [fileTopic(10, "/content/enforced/42-C/a.pdf")]), module_(2, "B", [fileTopic(12, "/content/enforced/42-C/b.pdf")])] };
    const course = await ledgerCourse(two, bodies);
    expect((await course.diff({ moduleId: 2 })).unsaved.map((t: any) => t.topicId)).toEqual([12]);
    expect((await course.unsaved().call({ courseId: COURSE, moduleId: 99 })).isError).toBe(true);
  });

  it("says so, and does not claim nothing is new, when the ledger is unreadable", async ({ course }) => {
    await fs.writeFile(ledger, "{ not json");
    const result = await course.diff();
    expect(result.complete).toBe(false);
    expect(result.stateUnreadable).toEqual([expect.objectContaining({ source: "ledger" })]);
    expect(result.notice).toMatch(/could not be read/i);
    expect(result.notice).toMatch(/may already be saved/i);
    // The topics with no record are still listed, never an empty "nothing new".
    expect(result.unsaved.map((t: any) => t.topicId)).toEqual([10, 12]);
  });

  it("says so when a sync folder's manifest is unreadable", async ({ course }) => {
    const root = await makeDir("broken");
    await fs.writeFile(path.join(root, ".brightspace-sync.json"), "{ not json");
    const result = await course.diff({ syncFolder: root });
    expect(result.complete).toBe(false);
    expect(result.stateUnreadable).toEqual([expect.objectContaining({ source: "manifest" })]);
    expect(result.notice).toMatch(/could not be read/i);
  });

  it("does not turn an unreadable course tree into an empty list", async ({ course }) => {
    course.fake.client.get.mockRejectedValue(new ApiError(500, "/content/toc", "boom"));
    const response = await course.unsaved().call({ courseId: COURSE });
    expect(response.isError).toBe(true);
    expect(response.content[0].text).not.toContain('"unsaved"');
  });

  it("flags a table of contents that was cut off", async () => {
    // Deeper than the sync reads (32 levels): the plan is cut off and says so.
    const course = await ledgerCourse({ Modules: [deepModule()] }, bodies);
    const result = await course.diff();
    expect(result.tocTruncated).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.notice).toMatch(/cut off/i);
  });
});

describe("agent-facing descriptions", () => {
  it("tell the agent to diff by topic id and never to infer absence from modifiedSince", async ({ course }) => {
    for (const config of [course.tool(registerGetCourseContent).config, course.downloadFile().config, course.tool(registerDownloadCourseFiles).config]) {
      expect(config.description).toContain("get_whats_new");
      expect(config.description).toMatch(/never conclude a file is absent/i);
    }
  });
});

const syncArgs = { existing: "skip", maxFiles: 300, maxMinutes: 8, maxTotalMB: 100 };

describe("a damaged ledger stays visible (review item 1)", () => {
  it("reports the set-aside ledger as unreadable state until the student removes it", async ({ course }) => {
    await saveOwnLayout(course, 12, "mine", "HW12.pdf");
    await fs.writeFile(ledger, "{ not json");
    await saveOwnLayout(course, 10, "mine", "HW11.pdf");

    const result = await course.diff();
    expect(result.complete).toBe(false);
    const aside = result.stateUnreadable.find((s: any) => s.where.includes(".corrupt-"));
    expect(aside).toMatchObject({ source: "ledger" });
    expect(aside.reason).toMatch(/earlier saves are unknown/i);
    expect(result.notice).toMatch(/earlier saves are unknown/i);
    expect(result.unsaved.map((t: any) => t.topicId)).toEqual([12]);

    await fs.rm(aside.where);
    const cleared = await course.diff();
    expect(cleared.complete).toBe(true);
    expect(cleared.stateUnreadable).toBeUndefined();
  });

  it("leaves a ledger from a newer version alone, and reports it, without moving it aside", async ({ course }) => {
    const future = JSON.stringify({ version: 2, schools: {} });
    await fs.writeFile(ledger, future);
    const target = await makeDir("out");
    await course.downloadFile().call({ courseId: COURSE, topicId: 12, downloadPath: target });
    expect(await fs.readFile(ledger, "utf8")).toBe(future);
    expect((await fs.readdir(path.dirname(ledger))).filter((n) => n.includes(".corrupt-"))).toEqual([]);
    const result = await course.diff();
    expect(result.complete).toBe(false);
    expect(result.stateUnreadable).toEqual([expect.objectContaining({ source: "ledger", reason: expect.stringMatching(/version/) })]);
  });
});

describe("several writers keep every entry (review item 2)", () => {
  /** Independent copies of the module, all writing this test's ledger. */
  async function copies(count: number) {
    const all: Array<typeof import("../../src/sync/saved-topics.js")> = [];
    for (let i = 0; i < count; i++) {
      vi.resetModules();
      const copy = await import("../../src/sync/saved-topics.js");
      copy.useLedgerFile(ledger);
      all.push(copy);
    }
    return all;
  }
  const topic = (topicId: number) => ({ origin: ORIGIN, courseId: COURSE, topicId, path: path.join(dir, `f${topicId}.pdf`), size: 1 });

  it("loses nothing when many independent copies of the module write at once", async () => {
    // Each fresh import has its own in-process queue, as a separate server process would.
    const writers = await copies(12);
    // A writer gives up after 3 seconds, which is too short for 12 of them while the disk of a CI machine stalls.
    // Unlike recordSavedTopic, markTopics can wait longer, and it says why a write failed.
    await Promise.all(writers.map((w, i) => w.markTopics(ORIGIN, COURSE, [{ topicId: 100 + i, path: path.join(dir, `f${i}.pdf`), size: i }], { lockWaitMs: 10_000 })));
    const state = await readSavedState(ORIGIN, COURSE);
    expect([...state.topics.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => 100 + i));
  }, 15_000);

  it("takes over a lock left by a process that died", async () => {
    await fs.writeFile(`${ledger}.lock`, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now(), token: "dead" }));
    vi.resetModules();
    const { recordSavedTopic, useLedgerFile: use } = await import("../../src/sync/saved-topics.js");
    use(ledger);
    await recordSavedTopic({ origin: ORIGIN, courseId: COURSE, topicId: 5, path: path.join(dir, "a.pdf"), size: 1 });
    expect((await readSavedState(ORIGIN, COURSE)).topics.has(5)).toBe(true);
  });

  // Two processes' clocks can differ by some milliseconds on Windows, so a new lock can look dated ahead.
  it("leaves the lock of a live process alone when its clock is a little ahead", async () => {
    const lock = JSON.stringify({ pid: process.pid, startedAt: Date.now() + 2_000, token: "live" });
    await fs.writeFile(`${ledger}.lock`, lock);
    await expect(markTopics(ORIGIN, COURSE, [{ topicId: 5 }], { lockWaitMs: 50 })).rejects.toThrow(/locked by another process/);
    expect(await fs.readFile(`${ledger}.lock`, "utf8")).toBe(lock);
  });

  it.each(["readFile", "writeFile", "rm"] as const)("keeps the entry and leaves no lock behind when Windows refuses a %s for a moment", async (method) => {
    const [lock, guard] = [`${ledger}.lock`, `${ledger}.lock.takeover`];
    await fs.writeFile(lock, JSON.stringify({ pid: 2 ** 31 - 2, startedAt: Date.now(), token: "dead" }));
    const refused = refuseFirst(method, (file) => file === guard || (file === lock && method !== "writeFile"));
    await markTopics(ORIGIN, COURSE, [{ topicId: 5 }]);
    expect(refused.size).toBeGreaterThan(0);
    expect((await readSavedState(ORIGIN, COURSE)).topics.has(5)).toBe(true);
    expect(await fs.readdir(path.dirname(ledger))).toEqual(["saved-topics.json"]);
  });

  it("removes its own lock when Windows refuses that once", async () => {
    const refused = refuseFirst("rm", (file) => file === `${ledger}.lock`);
    await markTopics(ORIGIN, COURSE, [{ topicId: 5 }]);
    expect(refused.size).toBe(1);
    expect(await fs.readdir(path.dirname(ledger))).toEqual(["saved-topics.json"]);
  });

  it("keeps the entry when Windows never lets it remove its own lock", async () => {
    // Each refusal is forgotten at once, so every try is refused.
    const refused: Set<string> = refuseFirst("rm", (file) => file === `${ledger}.lock`, async () => refused.clear());
    await markTopics(ORIGIN, COURSE, [{ topicId: 5 }]);
    expect((await readSavedState(ORIGIN, COURSE)).topics.has(5)).toBe(true);
  });

  it("removes a guard left by a process that died inside a takeover, when Windows refuses that once", async () => {
    await fs.writeFile(`${ledger}.lock`, JSON.stringify({ pid: 2 ** 31 - 2, startedAt: Date.now(), token: "dead" }));
    const guard = `${ledger}.lock.takeover`;
    await fs.writeFile(guard, "dead");
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(guard, old, old);
    const refused = refuseFirst("rm", (file) => file === guard);
    await markTopics(ORIGIN, COURSE, [{ topicId: 5 }]);
    expect(refused.size).toBe(1);
    expect(await fs.readdir(path.dirname(ledger))).toEqual(["saved-topics.json"]);
  });

  it.each(["another writer's old lock", "its own lock"])("while Windows refuses to remove %s, leaves the lock that a third writer makes", async (which) => {
    const lock = `${ledger}.lock`;
    const third = JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: "third" });
    if (which !== "its own lock") await fs.writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 60_000, token: "old" }));
    refuseFirst("rm", (file) => file === lock, () => fs.writeFile(lock, third));
    const saved = markTopics(ORIGIN, COURSE, [{ topicId: 5 }], { lockWaitMs: 50 });
    if (which === "its own lock") await saved;
    else await expect(saved).rejects.toThrow(/locked by another process/);
    expect(await fs.readFile(lock, "utf8")).toBe(third);
  });

  it("reports a full disk every time, not another process, when it cannot write its lock", async () => {
    fillDisk(`${ledger}.lock`);
    for (const _try of [1, 2]) await expect(markTopics(ORIGIN, COURSE, [{ topicId: 5 }], { lockWaitMs: 50 })).rejects.toThrow("ENOSPC");
    expect(await fs.readdir(path.dirname(ledger))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("makes a lock that only the user can read", async () => {
    const held = holdLockWrite(`${ledger}.lock`);
    const saved = markTopics(ORIGIN, COURSE, [{ topicId: 5 }]);
    await held.created;
    expect((await fs.stat(`${ledger}.lock`)).mode & 0o777).toBe(0o600);
    held.finish();
    await saved;
  });

  it("takes over a lock dated days ahead, even for a live pid", async () => {
    await fs.writeFile(`${ledger}.lock`, JSON.stringify({ pid: process.pid, startedAt: Date.now() + 5 * 24 * 3600_000, token: "ahead" }));
    await markTopics(ORIGIN, COURSE, [{ topicId: 5 }], { lockWaitMs: 50 });
    expect((await readSavedState(ORIGIN, COURSE)).topics.has(5)).toBe(true);
  });

  it("leaves a lock alone while its owner has created it and not written it yet", async () => {
    const [first, second] = await copies(2);
    const held = holdLockWrite(`${ledger}.lock`);
    // If the second writer gets in while the first holds the lock, it keeps the ledger it read until the
    // first has saved: its own save then drops the first's entry every time, not once in many runs.
    const firstSaved = Promise.withResolvers<void>();
    const enteredEarly = Promise.withResolvers<void>();
    let firstWaiting = true;
    const realRead = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs, "readFile").mockImplementation((async (file: unknown, ...rest: unknown[]) => {
      const early = firstWaiting && String(file) === ledger;
      try {
        return await realRead(file, ...rest);
      } finally {
        if (early) {
          enteredEarly.resolve();
          await firstSaved.promise;
        }
      }
    }) as never);

    const one = first.recordSavedTopic(topic(1)).finally(firstSaved.resolve);
    await held.created;
    const two = second.recordSavedTopic(topic(2));
    await held.retried;
    // A second create that worked means the lock was taken over: let that writer read the ledger first.
    if ((await fs.readFile(`${ledger}.lock`, "utf8")) !== "") await enteredEarly.promise;
    firstWaiting = false;
    held.finish();
    await Promise.all([one, two]);
    expect([...(await readSavedState(ORIGIN, COURSE)).topics.keys()].sort()).toEqual([1, 2]);
  });

  it("looks again under the takeover guard: a lock that is empty by then is left alone", async () => {
    const lock = `${ledger}.lock`;
    await fs.writeFile(lock, "");
    const realRead = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    let first = true;
    vi.spyOn(fs, "readFile").mockImplementation((async (file: unknown, ...rest: unknown[]) => {
      if (first && String(file) === lock) {
        first = false;
        return JSON.stringify({ pid: 2 ** 31 - 2, startedAt: Date.now(), token: "dead" });
      }
      return realRead(file, ...rest);
    }) as never);
    await expect(markTopics(ORIGIN, COURSE, [{ topicId: 5 }], { lockWaitMs: 50 })).rejects.toThrow(/locked by another process/);
    expect(await fs.readdir(path.dirname(ledger))).toEqual(["saved-topics.json.lock"]);
  });

  it.each([
    ["old", -60_000],
    ["future-dated", 24 * 3600_000],
  ])("takes over an empty, %s lock left by a process that died before writing it", async (_, offset) => {
    const lock = `${ledger}.lock`;
    await fs.writeFile(lock, "");
    const modified = new Date(Date.now() + offset);
    await fs.utimes(lock, modified, modified);
    await markTopics(ORIGIN, COURSE, [{ topicId: 5 }]);
    expect((await readSavedState(ORIGIN, COURSE)).topics.has(5)).toBe(true);
  });
});

describe("a folder that is not there is not a deleted file (review item 3)", () => {
  it("reports a remembered sync folder that is gone as unreadable state", async ({ course }) => {
    const root = await makeDir("course");
    await course.tool(registerDownloadCourseFiles).call({ courseId: COURSE, downloadPath: root, ...syncArgs });
    await fs.rm(root, { recursive: true });
    const result = await course.diff();
    expect(result.complete).toBe(false);
    expect(result.stateUnreadable).toEqual([expect.objectContaining({ source: "syncFolder", where: expect.stringMatching(/course$/) })]);
  });

  it("refuses a syncFolder that does not exist", async ({ course }) => {
    const response = await course.unsaved().call({ courseId: COURSE, syncFolder: path.join(dir, "nope") });
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toMatch(/syncFolder/);
  });

  it("puts a saved file whose folder is gone in couldNotCheck, not savedFileMissing", async ({ course }) => {
    await saveOwnLayout(course, 12, "usb/ECE", "HW12.pdf");
    await fs.rm(path.join(dir, "usb"), { recursive: true });
    const result = await course.diff();
    expect(result.savedFileMissing).toEqual([]);
    expect(result.couldNotCheck).toEqual([expect.objectContaining({ topicId: 12 })]);
    expect(result.complete).toBe(false);
  });
});

describe("keys from a file on disk cannot reach Object.prototype (review item 4)", () => {
  it("ignores __proto__ course, topic and sync-folder keys in the ledger", async () => {
    const entry = JSON.stringify({ path: path.join(dir, "x.pdf"), size: 1, savedAt: "2026-01-01T00:00:00Z" });
    // JSON.stringify would drop a literal __proto__ key, so the text is written raw.
    await fs.writeFile(ledger, `{"version":1,"schools":{"${ORIGIN}":{"courses":{"__proto__":{"7":${entry}},"${COURSE}":{"__proto__":${entry}}},"syncRoots":{"__proto__":[${JSON.stringify(dir)}]}}}}`);
    const state = await readSavedState(ORIGIN, COURSE);
    expect(state.unreadable).toEqual([]);
    expect(({} as any)[7]).toBeUndefined();
    expect(({} as any).path).toBeUndefined();
    expect(state.topics.size).toBe(0);
  });

  it("ignores __proto__ keys in a manifest", async () => {
    await fs.writeFile(path.join(dir, ".brightspace-sync.json"), '{"version":1,"courses":{"__proto__":{"7":{"path":"a.pdf","bytes":1}},"42":{"__proto__":{"path":"a.pdf","bytes":1}}}}');
    const manifest = await SyncManifest.load(dir);
    expect(({} as any)[7]).toBeUndefined();
    expect(({} as any).path).toBeUndefined();
    expect(manifest.entries(42)).toEqual([]);
  });
});

describe("a manifest of the wrong shape is unreadable, not empty (review item 5)", () => {
  it.each(["{}", "[]", "null", '{"courses":[]}', '{"courses":"x"}', '"text"'])("flags %s", async (text) => {
    await fs.writeFile(path.join(dir, ".brightspace-sync.json"), text);
    expect((await SyncManifest.load(dir)).unreadable).toBeTruthy();
  });

  it("does not flag an empty or missing one", async () => {
    expect((await SyncManifest.load(dir)).unreadable).toBeUndefined();
    await fs.writeFile(path.join(dir, ".brightspace-sync.json"), '{"version":1,"courses":{}}');
    expect((await SyncManifest.load(dir)).unreadable).toBeUndefined();
  });
});

describe("what the tool tells the agent (review items 7 and 8)", () => {
  it("says what unsaved means, and carries no always-zero unavailable count", async ({ course }) => {
    const { config, call } = course.unsaved();
    expect(config.description).toMatch(/no record of saving/i);
    expect(config.description).toMatch(/browser|manual copy/i);
    expect(config.description).toMatch(/not be open yet/i);
    const result = json(await call({ courseId: COURSE }));
    expect(result.unsavedNote).toMatch(/no record of saving/i);
    expect(result.unsavedNote).toMatch(/ask before downloading everything again/i);
    expect(config.description).toMatch(/Content area only, not the whole course/);
    expect(config.description).toMatch(/does not mean the whole course is saved/);
    expect(result.unsavedNote).toMatch(/Content area only/);
    expect(result.notCovered.map((n: any) => n.tool).join(" ")).toMatch(/get_assignments.*get_assignment_files.*get_announcement_files.*get_syllabus/);
    expect(result.nonFileCounts).not.toHaveProperty("unavailable");
    expect(result.nonFileCounts.link).toBe(1);
  });

  it("lists a file the sync skipped because it was already on disk, which no record claims", async ({ course }) => {
    const root = path.join(dir, "course");
    await fs.mkdir(path.join(root, "Homework"), { recursive: true });
    await fs.writeFile(path.join(root, "Homework", "HW11.pdf"), "mine");
    await course.tool(registerDownloadCourseFiles).call({ courseId: COURSE, downloadPath: root, ...syncArgs });
    const result = await course.diff();
    expect(result.unsaved.map((t: any) => t.topicId)).toEqual([10]);
    expect(result.savedCount).toBe(1);
  });
});

describe("sync folders in the ledger (review item 10)", () => {
  it("records no folder for a dry run", async ({ course }) => {
    const root = await makeDir("course");
    await course.tool(registerDownloadCourseFiles).call({ courseId: COURSE, downloadPath: root, dryRun: true, ...syncArgs });
    await expect(fs.stat(ledger)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves the ledger untouched for the current folder, but promotes an older one", async () => {
    const first = path.join(dir, "first");
    const second = path.join(dir, "second");
    await recordSyncRoot(ORIGIN, COURSE, first);
    await recordSyncRoot(ORIGIN, COURSE, second);
    const prior = new Date("2020-01-01T00:00:00Z");
    await fs.utimes(ledger, prior, prior);
    await recordSyncRoot(ORIGIN, COURSE, second);
    expect((await fs.stat(ledger)).mtimeMs).toBe(prior.getTime());
    await recordSyncRoot(ORIGIN, COURSE, first);
    expect(await syncRoots()).toEqual([second, first]);
  });

  it("keeps the 20 most recent folders per course", async () => {
    for (let i = 0; i < 25; i++) await recordSyncRoot(ORIGIN, COURSE, path.join(dir, `r${i}`));
    const roots = await syncRoots();
    expect(roots).toHaveLength(20);
    expect(roots[0]).toBe(path.join(dir, "r5"));
    expect(roots[19]).toBe(path.join(dir, "r24"));
  });
});

/** A course-sync module whose ledger is this test's file (earlier tests reset the module registry). */
async function freshSync() {
  vi.resetModules();
  (await import("../../src/sync/saved-topics.js")).useLedgerFile(ledger);
  return import("../../src/sync/course-sync.js");
}

describe("recording a sync folder never delays the sync (release fix)", () => {
  it("downloads before a blocked ledger lock is released, and records the folder afterwards", async ({ course }) => {
    const served = course.fake.client.getRaw.getMockImplementation()!;
    // Another process holds the ledger lock (a live owner, so it is not taken over).
    // It lets go only once both files have been downloaded, so no timing decides
    // whether the lock was still held: recording the folder before the first
    // download would wait on it (up to its 3 s limit) past the deadline, and
    // nothing would be downloaded.
    const lock = `${ledger}.lock`;
    await fs.writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: "other" }));
    let requests = 0;
    course.fake.client.getRaw.mockImplementation(async (p: string) => {
      const response = await served(p);
      requests += 1;
      if (requests === 2) await fs.rm(lock, { force: true });
      return response;
    });
    const root = await makeDir("course");

    const { syncCourse } = await freshSync();
    // Longer than the setup and two downloads by a wide margin, shorter than the ledger's 3 s wait.
    const result = await syncCourse(course.fake.client, { courseId: COURSE, destination: root, deadlineMs: 2500 });
    expect(result.stopped).toBeUndefined();
    expect(result.downloaded).toHaveLength(2);
    expect(await syncRoots()).toHaveLength(1);
  });

  it("does not remember a folder where nothing was saved", async () => {
    const course = await ledgerCourse(toc, {});
    const root = await makeDir("empty");
    const { syncCourse } = await freshSync();
    const result = await syncCourse(course.fake.client, { courseId: COURSE, destination: root, retryDelaysMs: [], sleep: async () => {} });
    expect(result.downloaded).toEqual([]);
    await expect(fs.stat(ledger)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("remembers the folder when a cancel stops the run", async ({ course }) => {
    const root = await makeDir("course");
    const controller = new AbortController();
    const { syncCourse } = await freshSync();
    await syncCourse(course.fake.client, { courseId: COURSE, destination: root, signal: controller.signal, onProgress: (e) => { if (e.done === 1) controller.abort(); } });
    expect(await syncRoots()).toHaveLength(1);
  });
});

describe("recording a download_file save never holds up the answer", () => {
  it("answers while the ledger lock is held, and records once it is free", async ({ course }) => {
    // The lock stays held until the test lets go, so the answer cannot have waited for it. Nothing here
    // reads a clock: how long the download itself takes (slow on Windows CI) does not matter.
    const lock = `${ledger}.lock`;
    await fs.writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: "other" }));
    const target = await makeDir("out");
    const response = await course.downloadFile().callRaw({ courseId: COURSE, topicId: 12, downloadPath: target });
    expect(json(response).success).toBe(true);
    expect((await fs.readdir(target)).length).toBe(1);

    const stillWriting = await Promise.race([
      settleSavedTopicRecords().then(() => false),
      new Promise<boolean>((resolve) => setImmediate(() => resolve(true))),
    ]);
    expect(stillWriting).toBe(true);
    expect((await readSavedState(ORIGIN, COURSE)).topics.has(12)).toBe(false);

    await fs.rm(lock);
    await settleSavedTopicRecords();
    expect((await readSavedState(ORIGIN, COURSE)).topics.has(12)).toBe(true);
  });
});

describe("the ledger lock on Windows", () => {
  it("waits and retries when creating the lock fails with EPERM because it is pending deletion", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const realWrite = fs.writeFile.bind(fs);
      let refused = 0;
      vi.spyOn(fs, "writeFile").mockImplementation(((file: any, ...rest: any[]) => {
        if (String(file).endsWith(".lock") && refused < 3) {
          refused++;
          return Promise.reject(Object.assign(new Error("EPERM: operation not permitted, open"), { code: "EPERM", syscall: "open" }));
        }
        return (realWrite as any)(file, ...rest);
      }) as never);
      await recordSyncRoot(ORIGIN, COURSE, path.join(dir, "course"));
      expect(refused).toBe(3);
      expect(await syncRoots()).toHaveLength(1);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});
