import { describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { ApiError } from "../../src/api/errors.js";
import * as atomicWrite from "../../src/utils/atomic-write.js";
import { MANIFEST_NAME } from "../../src/sync/manifest.js";
import type { SyncOptions, SyncResult } from "../../src/sync/course-sync.js";
import { summarizeSync } from "../../src/sync/summary.js";
import { expectContains, fileTopic, listTree, ok, pdf, url, type Step } from "./harness.js";
import {
  cancelAfterDownload, fbRoute, folder, FOLDERS, mdPath, news, NEWS, route, status, subFile, submission,
  subsRoute, useCourse, WHOAMI, type Extras,
} from "./extras-harness.js";

const course = useCourse({ includeSubmissions: true });
const { disk, extras, start, sync, run, read, getPaths } = course;
const feedbackPath = () => path.join(disk.root, ...mdPath.split("/"));
const extraReads = () => getPaths().filter((p) => p.includes("/dropbox/") || p.includes("/news/"));

const essay = (over: Record<string, unknown> = {}): Extras => ({
  routes: {
    [FOLDERS]: [folder(5, "Essay 2", { Attachments: [{ FileId: 21, FileName: "Prompt.pdf" }] })],
    [subsRoute(5)]: [submission(3, [{ FileId: 11, FileName: "Essay.docx" }])],
    [fbRoute(5)]: { IsGraded: true, Score: 18, Feedback: { Text: "Good.", Html: "" }, Files: [{ FileId: 31, FileName: "Marked-up.pdf" }] },
    [WHOAMI]: { Identifier: 77 },
    [NEWS]: [news(8, "Slides", [{ FileId: 41, FileName: "Slides.pdf" }])],
    ...over,
  },
  files: {
    [subFile(5, 3, 11)]: ok("sub"),
    [route("/dropbox/folders/5/attachments/21")]: ok("asg"),
    [route("/dropbox/folders/5/feedback/user/77/attachments/31")]: ok("fb"),
    [route("/news/8/attachments/41")]: ok("news"),
  },
});
const twoContent = { toc: { Modules: [], Topics: [fileTopic(10, url("A.pdf")), fileTopic(11, url("B.pdf"))] }, topics: { 10: ok("a"), 11: ok("b") } };
const all = { includeAssignmentFiles: true, includeAnnouncementFiles: true };

describe("H1: a stop before the extras phases is 'not run', never zero", () => {
  const expectNotRun = (result: SyncResult, why: string) => {
    expect(result.assignments).toMatchObject({ notRun: why, folders: 0 });
    expect(result.announcements).toMatchObject({ notRun: why, read: 0 });
    expect(extraReads()).toEqual([]);
    const text = summarizeSync(result);
    expect(text).toContain("Assignments were not checked because the run stopped");
    expect(text).toContain("Announcements were not checked because the run stopped");
    expect(text).toMatch(/run it again/i);
    expect(text).not.toMatch(/Assignments: 0 assignments read/);
    expect(text).not.toMatch(/Announcements: 0 announcements read/);
  };

  it.each([
    { name: "a cancel", why: "cancelled", options: cancelAfterDownload },
    { name: "the time limit", why: "deadline", options: () => ({ deadlineMs: 25 }), setup: { contentDelayMs: 60 }, summary: "time limit" },
    { name: "the byte limit", why: "max_total_bytes", options: () => ({ maxTotalBytes: 1 }) },
    { name: "the file cap", why: "max_files", options: () => ({ maxFiles: 1 }), summary: "file cap" },
    { name: "a lost sign-in", why: "auth", options: () => ({}), setup: { topics: { 10: { status: 401 }, 11: ok("b") } } },
  ])("after $name", async ({ why, options, setup, summary }) => {
    const result = await run({ ...essay(), ...twoContent, ...setup }, { ...all, ...options() });
    if (why !== "max_files" && why !== "cancelled") expect(result.stopped).toBe(why);
    expectNotRun(result, why);
    if (summary) expect(summarizeSync(result)).toContain(summary);
  });

  it("when the stop lands on the list request itself", async () => {
    const controller = new AbortController();
    const setup = essay({
      [FOLDERS]: async () => {
        controller.abort();
        throw controller.signal.reason;
      },
    });
    const result = await run(setup, { ...all, signal: controller.signal });
    expect(result.assignments).toMatchObject({ notRun: "cancelled", folders: 0 });
    expect(result.assignments?.listUnreadable).toBeUndefined();
    expect(result.announcements?.notRun).toBe("cancelled");
    expect(getPaths().filter((p) => p.includes("/news/"))).toEqual([]);
  });

  it("with the phases on and no stop, notRun is absent", async () => {
    const result = await run(essay(), all);
    expect(result.assignments?.notRun).toBeUndefined();
    expect(result.announcements?.notRun).toBeUndefined();
  });
});

describe("H2: a failed fallback feedback read is unknown, not 'not graded yet'", () => {
  it.each([[500, "Brightspace answered 500"], [403, "Brightspace refused the request: 403"]])("user route %s", async (code, reason) => {
    const setup = essay({
      [fbRoute(5)]: status(404),
      [route("/dropbox/folders/5/feedback/user/77")]: status(code),
    });
    const result = await run(setup);
    expect(result.assignments?.unknown).toContainEqual(expect.objectContaining({ what: "feedback", reason: expect.stringContaining(reason) }));
    const md = await read(mdPath);
    expect(md).toContain("- Score: unknown (");
    expect(md).not.toContain("Not graded yet");
    expect(md).not.toContain("not graded yet");
  });

  it("the user lookup failing is unknown too", async () => {
    const result = await run(essay({ [fbRoute(5)]: status(404), [WHOAMI]: status(500) }));
    expect(result.assignments?.unknown).toContainEqual(expect.objectContaining({ what: "feedback" }));
  });

  it("a 404 from the user route is a known absence", async () => {
    const result = await run(essay({ [fbRoute(5)]: status(404), [route("/dropbox/folders/5/feedback/user/77")]: status(404) }));
    expect(result.assignments?.unknown).toEqual([]);
    expect(await read(mdPath)).toContain("- Status: not graded yet");
  });
});

describe("M3: an absent field is unknown, only an empty list is none", () => {
  it("a submission with no usable id is counted unknown, not dropped", async () => {
    const result = await run(essay({ [subsRoute(5)]: [submission(0, [{ FileId: 11, FileName: "Essay.docx" }])] }));
    expect(result.assignments?.unknown).toContainEqual(expect.objectContaining({ what: "submissions" }));
    expect(await read(mdPath)).toContain("- Files: unknown (");
  });

  it("a submission with no Files field is unknown; an empty Files list is none", async () => {
    const noFiles = { ...submission(3, []), Files: undefined };
    const bad = await run(essay({ [subsRoute(5)]: [noFiles] }));
    expect(bad.assignments?.unknown).toContainEqual(expect.objectContaining({ what: "submissions", reason: "Brightspace's answer had no file list" }));
    expect(await read(mdPath)).toContain("- Files: unknown (Brightspace's answer had no file list)");
    await course.fake.close();
    await fs.rm(disk.root, { recursive: true });
    await fs.mkdir(disk.root);
    const empty = await run(essay({ [subsRoute(5)]: [submission(3, [])] }));
    expect(empty.assignments?.unknown).toEqual([]);
    expect(await read(mdPath)).toContain("- Files: none");
  });

  it("a folder with no usable id is counted unknown", async () => {
    const result = await run(essay({ [FOLDERS]: [{ ...folder(5, "Broken"), Id: "x" }] }));
    expect(result.assignments?.unknown).toContainEqual(expect.objectContaining({ name: "Broken", what: "submissions" }));
    expect(result.assignments?.folders).toBe(0);
  });

  it("a folder with no Attachments field is unknown attachments, an empty one is none", async () => {
    const { Attachments: _drop, ...bare } = folder(5, "Essay 2");
    const result = await run(essay({ [FOLDERS]: [bare] }), { includeAssignmentFiles: true });
    expect(result.assignments?.unknown).toContainEqual(expect.objectContaining({ what: "attachments", reason: "Brightspace's answer had no file list" }));
  });

  it("feedback with no Files field is unknown feedbackFiles, and feedback.md says so", async () => {
    const result = await run(essay({ [fbRoute(5)]: { IsGraded: true, Score: 1, Feedback: { Text: "x", Html: "" } } }));
    expect(result.assignments?.unknown).toContainEqual(expect.objectContaining({ what: "feedbackFiles" }));
    expect(await read(mdPath)).toContain("## Feedback files\nunknown (Brightspace's answer had no file list)");
  });

  it("feedback with an empty Files list is none", async () => {
    const result = await run(essay({ [fbRoute(5)]: { IsGraded: true, Score: 1, Feedback: { Text: "x", Html: "" }, Files: [] } }));
    expect(result.assignments?.unknown).toEqual([]);
    expect(await read(mdPath)).not.toContain("## Feedback files");
  });

  it("an announcement with no Attachments field or no usable id is unknown", async () => {
    const { Attachments: _drop, ...bare } = news(8, "Bare", []);
    const result = await run(essay({ [NEWS]: [bare, news(0, "No id", [])] }), { includeSubmissions: false, includeAnnouncementFiles: true });
    expect(result.announcements?.unknown).toEqual([
      expect.objectContaining({ newsId: 8, title: "Bare", reason: "Brightspace's answer had no file list" }),
      expect.objectContaining({ newsId: 0, title: "No id" }),
    ]);
    expect(result.announcements?.withFiles).toBe(0);
  });
});

describe("M4: not-saved counts are per kind", () => {
  it("the submission line counts submission files only, and the feedback section counts its own", async () => {
    const setup = essay({
      [fbRoute(5)]: { IsGraded: true, Score: 1, Feedback: { Text: "x", Html: "" }, Files: [{ FileId: 31, FileName: "A.pdf" }, { FileId: 32, FileName: "B.pdf" }] },
    });
    setup.files[route("/dropbox/folders/5/feedback/user/77/attachments/32")] = { status: 403 };
    const result = await run(setup, { includeAssignmentFiles: true });
    const md = await read(mdPath);
    expect(md).not.toContain("Files not saved");
    expectContains(md, '## Feedback files\n- "feedback files/A.pdf"', "1 listed by Brightspace could not be saved");
    expect(result.failed).toHaveLength(1);
    expect(result.assignments?.unknown).toEqual([]);
  });

  it("a failed submission file shows on the submission line only", async () => {
    const setup = essay();
    setup.files[subFile(5, 3, 11)] = { status: 403 };
    await run(setup, { includeAssignmentFiles: true });
    const md = await read(mdPath);
    expectContains(md, "- Files not saved: 1", '"feedback files/Marked-up.pdf"');
    expect(md).not.toMatch(/## Feedback files[\s\S]*could not be saved/);
  });

  it("a failed assignment file is counted in its own section", async () => {
    const setup = essay();
    setup.files[route("/dropbox/folders/5/attachments/21")] = { status: 404 };
    await run(setup, { includeAssignmentFiles: true });
    const md = await read(mdPath);
    expectContains(md, "## Assignment files", "1 listed by Brightspace could not be saved");
    expect(md).not.toContain("Files not saved");
  });
});

describe("M5: caps stop the phase", () => {
  const folders = (n: number) => {
    const routes: Record<string, unknown> = { [FOLDERS]: Array.from({ length: n }, (_, i) => folder(i + 4, `Work ${i + 4}`)), [WHOAMI]: { Identifier: 77 } };
    const files: Record<string, Step> = {};
    for (let i = 0; i < n; i++) {
      const id = i + 4;
      routes[subsRoute(id)] = [submission(id * 10, [{ FileId: id * 100, FileName: `f${id}.pdf` }, ...(id === 5 ? [{ FileId: 999, FileName: "g.pdf" }] : [])])];
      routes[fbRoute(id)] = status(404);
      files[subFile(id, id * 10, id * 100)] = ok(String(id));
      files[subFile(id, id * 10, 999)] = ok("g");
    }
    return { routes, files };
  };

  it("stops reading further folders at the file cap, and writes no feedback.md for them", async () => {
    const setup = folders(3);
    (setup.routes as any)[subsRoute(5)][0].Files.splice(1, 1);
    const result = await run(setup, { maxFiles: 2 });
    expect(result.assignments).toMatchObject({ folders: 2, foldersNotReached: 1, foldersPartlySaved: 0 });
    const tree = await listTree(disk.root);
    expectContains(tree, "Assignments/Work 4/feedback.md", "Assignments/Work 5/feedback.md");
    expect(tree.some((e) => e.includes("Work 6"))).toBe(false);
    expect(getPaths().some((p) => p.includes("/dropbox/folders/6/"))).toBe(false);
  });

  it("a folder cut short by the cap is partly saved, has no feedback.md, and later folders are not reached", async () => {
    const setup = folders(3);
    const result = await run(setup, { maxFiles: 2 });
    // Work 4 takes one file, Work 5 has two and gets the second slot only.
    expect(result.assignments).toMatchObject({ folders: 1, foldersPartlySaved: 1, foldersNotReached: 1 });
    expect(result.notAttempted).toBe(1);
    const tree = await listTree(disk.root);
    expect(tree).toContain("Assignments/Work 4/feedback.md");
    expect(tree.some((e) => e.endsWith("Work 5/feedback.md") || e.includes("Work 6"))).toBe(false);
    expect(summarizeSync(result)).toContain("partly saved");
  });

  it("does not stop reading when only the cap is not reached", async () => {
    const result = await run(folders(3), { maxFiles: 50 });
    expect(result.assignments).toMatchObject({ folders: 3, foldersNotReached: 0, foldersPartlySaved: 0 });
  });
});

describe("M6: feedback.md in every existing mode", () => {
  const changed = { IsGraded: true, Score: 3, Feedback: { Text: "Again.", Html: "" }, Files: [] };
  const regrade = (existing: SyncOptions["existing"], grade = changed) => {
    extras.routes[fbRoute(5)] = grade;
    return sync({ existing });
  };

  it.each(["skip", "replace", "keep_both"] as const)("refreshes an unedited feedback.md in place under %s", async (existing) => {
    await run(essay());
    const result = await regrade(existing);
    expect(result.assignments?.feedbackRefreshed).toBe(1);
    expect(await read(mdPath)).toContain("> Again.");
    expect((await fs.readdir(path.join(disk.root, "Assignments", "Essay 2"))).filter((n) => n.startsWith("feedback") && n.endsWith(".md"))).toEqual(["feedback.md"]);
  });

  it.each([
    ["EDQUOT", /storage limit is full/],
    ["EIO", /Unexpected error/],
  ] as const)("keeps old feedback and continues when its final rename fails (%s)", async (code, guidance) => {
    await run(essay());
    const file = await fs.realpath(feedbackPath());
    const oldText = await read(mdPath);
    const trackedFeedback = async () => JSON.parse(await read(MANIFEST_NAME)).extras["42"].assignments["5"].feedback;
    const oldEntry = await trackedFeedback();
    expect(oldEntry).toMatchObject({ path: mdPath, hash: expect.stringMatching(/^[a-f0-9]{64}$/) });

    const renameImpl = vi.fn(async (from: string, to: string) => {
      expect(to).toBe(file);
      expect(await fs.readFile(from, "utf8")).toContain("> Again.");
      throw Object.assign(new Error("synthetic feedback rename detail"), { code, syscall: "rename" });
    });
    const realWrite = atomicWrite.writeFileAtomic;
    const write = vi.spyOn(atomicWrite, "writeFileAtomic").mockImplementation((target, data, options) =>
      realWrite(target, data, target === file ? { ...options, renameImpl } : options)
    );
    extras.routes[fbRoute(5)] = changed;
    const result = await sync({ existing: "skip", includeAnnouncementFiles: true }).finally(() => write.mockRestore());

    expect(renameImpl).toHaveBeenCalledTimes(1);
    const tmp = renameImpl.mock.calls[0][0];
    expect(path.dirname(tmp)).toBe(path.dirname(file));
    await expect(fs.lstat(tmp)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.failed).toEqual([{ path: mdPath, error: expect.stringMatching(guidance) }]);
    expect(summarizeSync(result)).toMatch(guidance);
    expect(summarizeSync(result)).not.toContain("synthetic feedback rename detail");
    expect(result.assignments).toMatchObject({ feedbackWritten: 0, feedbackRefreshed: 0 });
    expect(await read(mdPath)).toBe(oldText);
    expect(await trackedFeedback()).toEqual(oldEntry);
    expect(result.announcements?.filesDownloaded).toBe(1);
    expect(result.downloaded).toEqual([{ path: expect.stringMatching(/^Announcements\/.+\/Slides\.pdf$/), bytes: pdf("news").length }]);
    expect(await fs.readFile(path.join(disk.root, ...result.downloaded[0].path.split("/")))).toEqual(pdf("news"));

    const retry = await sync({ existing: "skip" });
    expect(retry.failed).toEqual([]);
    expect(retry.assignments?.feedbackRefreshed).toBe(1);
    expect(await read(mdPath)).toContain("> Again.");
    expect((await trackedFeedback()).hash).not.toBe(oldEntry.hash);
  });

  it.each(["skip", "replace"] as const)("leaves an edited feedback.md alone under %s and reports it", async (existing) => {
    await run(essay());
    await fs.appendFile(feedbackPath(), "\nmine\n");
    const before = await read(mdPath);
    const result = await regrade(existing);
    expect(result.assignments).toMatchObject({ feedbackEditedNotRefreshed: 1, feedbackRefreshed: 0 });
    expect(await read(mdPath)).toBe(before);
  });

  it("under keep_both an edited feedback.md gets the new text in feedback (2).md, which is then refreshed in place", async () => {
    await run(essay());
    await fs.appendFile(feedbackPath(), "\nmine\n");
    const edited = await read(mdPath);
    const first = await regrade("keep_both");
    expect(first.assignments?.feedbackWritten).toBe(1);
    expect(await read(mdPath)).toBe(edited);
    expect(await read("Assignments/Essay 2/feedback (2).md")).toContain("> Again.");
    const second = await regrade("keep_both", { ...changed, Score: 4, Feedback: { Text: "Third.", Html: "" } });
    expect(second.assignments?.feedbackRefreshed).toBe(1);
    expect(await read("Assignments/Essay 2/feedback (2).md")).toContain("> Third.");
    const names = (await fs.readdir(path.join(disk.root, "Assignments", "Essay 2"))).filter((n) => n.startsWith("feedback") && n.endsWith(".md")).sort();
    expect(names).toEqual(["feedback (2).md", "feedback.md"]);
    expect((await sync({ existing: "keep_both" })).assignments?.feedbackUnchanged).toBe(1);
  });
});

describe("L1 to L3", () => {
  it("L1: a stop mid-announcement counts it as partly saved and the rest as not reached", async () => {
    const result = await run(
      essay({ [NEWS]: [news(8, "One", [{ FileId: 41, FileName: "A.pdf" }, { FileId: 42, FileName: "B.pdf" }]), news(9, "Two", [{ FileId: 43, FileName: "C.pdf" }])] }),
      { includeSubmissions: false, includeAnnouncementFiles: true, ...cancelAfterDownload() },
    );
    extras.files[route("/news/8/attachments/42")] = ok("b");
    expect(result.announcements).toMatchObject({ filesDownloaded: 1, partlySaved: 1, notReached: 1 });
    expect(summarizeSync(result)).toContain("partly saved");
  });

  it("L2: feedback that is not released saves no feedback attachments", async () => {
    const result = await run(essay({ [fbRoute(5)]: { IsGraded: false, Score: 1, Feedback: { Text: "draft", Html: "" }, Files: [{ FileId: 31, FileName: "Marked-up.pdf" }] } }));
    expect(course.fake.rawRequests.some((p) => p.includes("/feedback/"))).toBe(false);
    expect(result.assignments?.feedbackFilesDownloaded).toBe(0);
    expect(result.assignments?.unknown).toEqual([]);
    expect(await read(mdPath)).toContain("- Status: not graded yet");
  });

  it("L3: the user lookup for feedback attachments gets the abort signal", async () => {
    await run(essay());
    const call = course.fake.client.get.mock.calls.find((c: unknown[]) => String(c[0]).endsWith("/users/whoami"));
    expect((call![1] as { signal?: AbortSignal }).signal).toBeInstanceOf(AbortSignal);
  });

  it("L5: a missing Files field and a failing fallback together are both unknown", async () => {
    const result = await run(essay({ [fbRoute(5)]: status(404), [route("/dropbox/folders/5/feedback/user/77")]: status(500) }));
    expect(result.assignments?.unknown.map((u) => u.what)).toEqual(["feedback"]);
    expect(ApiError).toBeDefined();
  });
});

describe("M8: Content keeps its names, the extras take the first free root", () => {
  const module_ = (title: string, topics: unknown[]) => ({ ModuleId: 1, Title: title, Topics: topics, Modules: [] });
  const toc = (...topics: unknown[]) => ({ Modules: [module_("Assignments", topics)], Topics: [] });

  it("an existing sync with a module named Assignments keeps its files there when the option is turned on later", async () => {
    await start({ ...essay(), toc: toc(fileTopic(10, url("Intro.pdf"))), topics: { 10: ok("a"), 11: ok("b") } });
    const first = await sync({ includeSubmissions: false });
    expect(await listTree(disk.root)).toEqual(["Assignments/", "Assignments/Intro.pdf"]);
    expect(first.assignments).toBeUndefined();

    // The module gains a file, and the extras are turned on.
    swapToc(toc(fileTopic(10, url("Intro.pdf")), fileTopic(11, url("More.pdf"))));
    const second = await sync({ includeSubmissions: true });
    const tree = await listTree(disk.root);
    expectContains(tree, "Assignments/Intro.pdf", "Assignments/More.pdf", "Assignments (2)/Essay 2/feedback.md");
    expect(tree).not.toContain("Assignments (2)/Intro.pdf");
    expect(second.assignments?.folder).toBe("Assignments (2)");
    expect(summarizeSync(second)).toContain('Saved in the folder "Assignments (2)"');
  });

  it("the chosen root is recorded, so it stays the same on the next run", async () => {
    await run({ ...essay(), toc: toc(fileTopic(10, url("Intro.pdf"))), topics: { 10: ok("a") } });
    // The module is gone from the course now: the recorded root still stands.
    swapToc({ Modules: [], Topics: [] });
    const second = await sync();
    expect(second.assignments?.folder).toBe("Assignments (2)");
    expect(second.assignments?.feedbackUnchanged).toBe(1);
    expect((await manifest()).extras["42"].assignmentsRoot).toBe("Assignments (2)");
  });

  it("without a clash the roots are plain Assignments and Announcements", async () => {
    const result = await run(essay(), { includeAnnouncementFiles: true });
    expect([result.assignments?.folder, result.announcements?.folder]).toEqual(["Assignments", "Announcements"]);
  });

  it("a Content module named Announcements pushes only the announcements root aside", async () => {
    const result = await run({ ...essay(), toc: { Modules: [{ ModuleId: 2, Title: "Announcements", Topics: [fileTopic(10, url("A.pdf"))], Modules: [] }], Topics: [] }, topics: { 10: ok("a") } }, { includeAnnouncementFiles: true });
    expect([result.assignments?.folder, result.announcements?.folder]).toEqual(["Assignments", "Announcements (2)"]);
    const tree = await listTree(disk.root);
    expectContains(tree, "Announcements/A.pdf", "Announcements (2)/2026-10-01 Slides/Slides.pdf");
  });
});

describe("M7: extras names fit the path budget", () => {
  it("shortens folder and file names instead of failing", async () => {
    const budget = 70;
    const long = "A".repeat(200);
    const setup = essay({
      [FOLDERS]: [folder(5, long, { Attachments: [{ FileId: 21, FileName: `${"P".repeat(200)}.pdf` }] })],
      [subsRoute(5)]: [submission(3, [{ FileId: 11, FileName: `${"F".repeat(200)}.docx` }])],
      [NEWS]: [news(8, "T".repeat(200), [{ FileId: 41, FileName: `${"S".repeat(200)}.pdf` }])],
    });
    await start(setup);
    const real = await fs.realpath(disk.root);
    const limit = real.length + budget;
    const result = await sync({ ...all, pathBudget: limit });
    expect(result.failed).toEqual([]);
    const files = (await listTree(disk.root)).filter((e) => !e.endsWith("/"));
    expect(files.filter((f) => f.endsWith(".docx") || f.endsWith(".pdf") || f.endsWith("feedback.md"))).toHaveLength(5);
    for (const rel of files) expect(real.length + 1 + rel.length).toBeLessThanOrEqual(limit);
    expect(files.some((f) => f.endsWith(".pdf") && f.includes("assignment files"))).toBe(true);
    // The extension survives the shortening.
    expect(files.filter((f) => f.includes("my files")).every((f) => f.endsWith(".docx"))).toBe(true);
  });

  it("a budget too small for any name still fails per file, naming the path", async () => {
    const result = await run(essay(), { pathBudget: (await fs.realpath(disk.root)).length + 12 });
    expect(result.failed.length).toBeGreaterThan(0);
    expect(result.failed[0].error).toMatch(/too long/);
  });
});

const manifest = async () => JSON.parse(await read(".brightspace-sync.json"));
async function removeRecordedRoots(...keys: string[]) {
  const state = await manifest();
  for (const key of keys) delete state.extras["42"][key];
  await fs.writeFile(path.join(disk.root, ".brightspace-sync.json"), JSON.stringify(state));
}

describe("a folder made by 5.2.21 re-syncs without loss", () => {
  const withModule = (title: string) => ({ Modules: [{ ModuleId: 1, Title: title, Topics: [fileTopic(10, url("Intro.pdf"))], Modules: [] }], Topics: [] });

  it("re-downloads nothing, moves nothing and still owns the extras", async () => {
    // 5.2.21 saved the module called "Assignments" as "Assignments (2)" and put the extras in "Assignments", with no recorded root.
    await run({ ...essay(), toc: withModule("Assignments (2)"), topics: { 10: ok("a") } });
    await removeRecordedRoots("assignmentsRoot", "announcementsRoot");
    const before = await listTree(disk.root);
    const mdBefore = await read(mdPath);
    const mtime = (await fs.stat(feedbackPath())).mtimeMs;

    // 5.2.22 plans the same module as "Assignments".
    swapToc(withModule("Assignments"));
    const result = await sync({ existing: "skip" });
    expect(result.downloaded).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(await listTree(disk.root)).toEqual(before);
    expect(before).toContain("Assignments (2)/Intro.pdf");
    expect(before).not.toContain("Assignments/Intro.pdf");
    expect(result.assignments).toMatchObject({ folder: "Assignments", feedbackUnchanged: 1, feedbackWritten: 0, unknown: [] });
    expect(await read(mdPath)).toBe(mdBefore);
    expect((await fs.stat(feedbackPath())).mtimeMs).toBe(mtime);
    const after = await manifest();
    expect(after.extras["42"].assignmentsRoot).toBe("Assignments");
    expect(Object.keys(after.extras["42"].assignments["5"].files).sort()).toEqual(["fb:31", "sub:3:11"]);
  });

  it("does not write inferred roots back during a dry run", async () => {
    await run(essay(), all);
    await removeRecordedRoots("assignmentsRoot", "announcementsRoot");
    const before = await read(".brightspace-sync.json");
    await sync({ ...all, dryRun: true });
    expect(await read(".brightspace-sync.json")).toBe(before);
  });

  it.each([1, 2, 3])("a preview cut short by a file cap of %i never says to run it again", async (maxFiles) => {
    const preview = summarizeSync(await run({ ...essay(), ...twoContent }, { ...all, dryRun: true, maxFiles }));
    expect(preview).toMatch(/raise the file cap/i);
    expect(preview).not.toMatch(/(run|call) it again/i);
  });

  it("a later graded run still refreshes that feedback.md", async () => {
    await run(essay());
    await removeRecordedRoots("assignmentsRoot");
    extras.routes[fbRoute(5)] = { IsGraded: true, Score: 19, Feedback: { Text: "Regraded.", Html: "" }, Files: [] };
    const result = await sync();
    expect(result.assignments?.feedbackRefreshed).toBe(1);
    expect(await read(mdPath)).toContain("- Score: 19 / 20");
  });
});

const mkToc = (...modules: Array<[number, string, unknown[]]>) => ({
  Modules: modules.map(([id, title, topics]) => ({ ModuleId: id, Title: title, Topics: topics, Modules: [] })),
  Topics: [],
});
const swapToc = (toc: unknown) =>
  course.fake.client.get.mockImplementation(async (p: string, options?: unknown) => {
    (options as { signal?: AbortSignal } | undefined)?.signal?.throwIfAborted();
    if (p.endsWith("/content/toc")) return toc;
    if (p in extras.routes) {
      const hit = extras.routes[p];
      if (hit instanceof Error) throw hit;
      return hit;
    }
    throw new ApiError(404, p, "not found");
  });

describe("M-a: a stop on the table-of-contents read still marks the extras not run", () => {
  it("after a lost sign-in", async () => {
    await start(essay());
    course.fake.client.get.mockImplementation(async (p: string) => {
      if (p.endsWith("/content/toc")) throw new ApiError(401, p, "expired");
      throw new ApiError(404, p, "x");
    });
    const result = await sync({ ...all });
    expect(result.stopped).toBe("auth");
    expect(result.included).toEqual({ submissions: true, assignmentFiles: true, announcementFiles: true });
    expect(result.assignments).toMatchObject({ notRun: "auth", folders: 0 });
    expect(result.announcements).toMatchObject({ notRun: "auth", read: 0 });
    const text = summarizeSync(result);
    expect(text).toContain("Assignments were not checked because the run stopped");
    expect(text).toContain("Announcements were not checked because the run stopped");
    expect(text).toContain("Content area only");
    expect(extraReads()).toEqual([]);
  });

  it("after the time limit passed during the read", async () => {
    await start(essay());
    course.fake.client.get.mockImplementation(async (p: string, options?: unknown) => {
      if (p.endsWith("/content/toc")) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        (options as { signal?: AbortSignal }).signal!.throwIfAborted();
        return { Modules: [], Topics: [] };
      }
      throw new ApiError(404, p, "x");
    });
    const result = await sync({ includeAssignmentFiles: false, includeAnnouncementFiles: true, deadlineMs: 20 });
    expect(result.stopped).toBe("deadline");
    expect(result.included).toEqual({ submissions: true, assignmentFiles: false, announcementFiles: true });
    expect(result.assignments?.notRun).toBe("deadline");
    expect(result.announcements?.notRun).toBe("deadline");
    expect(summarizeSync(result)).toContain("were not checked because the run stopped (the time limit passed)");
  });

  it("with no option on, a stop on the read adds no extra block", async () => {
    await start(essay());
    course.fake.client.get.mockImplementation(async (p: string) => {
      throw new ApiError(401, p, "expired");
    });
    const result = await sync({ includeSubmissions: false });
    expect(result.included).toBeUndefined();
    expect(result.assignments).toBeUndefined();
  });
});

describe("M-b: a module never shares the extras folder's name", () => {
  const intro = (id: number, name: string) => fileTopic(id, url(name));

  it("(1) a module added later named like the recorded root is saved under the next free name, and nothing moves", async () => {
    await run({ ...essay(), toc: mkToc([1, "Week 1", [intro(10, "A.pdf")]]), topics: { 10: ok("a"), 20: ok("b") } });
    expect(await listTree(disk.root)).toContain("Assignments/Essay 2/feedback.md");
    const before = (await listTree(disk.root)).filter((e) => !e.endsWith("/"));
    swapToc(mkToc([1, "Week 1", [intro(10, "A.pdf")]], [2, "Assignments", [intro(20, "Brief.pdf")]]));
    const result = await sync({ includeSubmissions: false });
    const tree = await listTree(disk.root);
    expect(tree).toContain("Assignments (2)/Brief.pdf");
    expect(tree).not.toContain("Assignments/Brief.pdf");
    for (const file of before) expect(tree).toContain(file);
    expect(result.failed).toEqual([]);
  });

  it("(2) a folder made by 5.2.21: new topics of the module keep going to Assignments (2), even with every option off", async () => {
    await run({ ...essay(), toc: mkToc([1, "Assignments (2)", [intro(10, "Intro.pdf")]]), topics: { 10: ok("a"), 11: ok("b"), 12: ok("t") } });
    await removeRecordedRoots("assignmentsRoot", "announcementsRoot");
    swapToc(mkToc([1, "Assignments", [intro(10, "Intro.pdf"), intro(11, "More.pdf")]]));
    const withOptions = await sync();
    expect(withOptions.failed).toEqual([]);
    expect(await listTree(disk.root)).toContain("Assignments (2)/More.pdf");
    expect(await listTree(disk.root)).not.toContain("Assignments/More.pdf");
    // And later, with the options off, the module still plans under the same folder.
    swapToc(mkToc([1, "Assignments", [intro(10, "Intro.pdf"), intro(11, "More.pdf"), intro(12, "Third.pdf")]]));
    await sync({ includeSubmissions: false });
    expect(await listTree(disk.root)).toContain("Assignments (2)/Third.pdf");
    expect(await listTree(disk.root)).not.toContain("Assignments/Third.pdf");
  });

  it("(3) a module on disk before extras were used keeps its name, and the extras take Assignments (2) for good", async () => {
    await start({ ...essay(), toc: mkToc([1, "Assignments", [intro(10, "Intro.pdf")]]), topics: { 10: ok("a"), 11: ok("b") } });
    await sync({ includeSubmissions: false });
    await sync();
    expect(await listTree(disk.root)).toContain("Assignments/Intro.pdf");
    expect(await listTree(disk.root)).toContain("Assignments (2)/Essay 2/feedback.md");
    swapToc(mkToc([1, "Assignments", [intro(10, "Intro.pdf"), intro(11, "More.pdf")]]));
    await sync({ includeSubmissions: false });
    expect(await listTree(disk.root)).toContain("Assignments/More.pdf");
    expect((await manifest()).extras["42"].assignmentsRoot).toBe("Assignments (2)");
  });

  it("applies with moduleId too", async () => {
    await run({ ...essay(), toc: mkToc([1, "Week 1", [intro(10, "A.pdf")]]), topics: { 10: ok("a"), 20: ok("b") } });
    swapToc(mkToc([1, "Week 1", [intro(10, "A.pdf")]], [2, "Assignments", [intro(20, "Brief.pdf")]]));
    await sync({ includeSubmissions: false, moduleId: 2 });
    expect(await listTree(disk.root)).toContain("Assignments (2)/Brief.pdf");
  });
});

describe("M-c: tracking gaps for feedback.md", () => {
  const regrade = (score: number) => { extras.routes[fbRoute(5)] = { IsGraded: true, Score: score, Feedback: { Text: `Score ${score}`, Html: "" }, Files: [] }; };

  async function keepEditedCopy() {
    await run(essay());
    await fs.appendFile(feedbackPath(), "\nmine\n");
    regrade(3);
    await sync({ existing: "keep_both" });
  }

  it("(1) recreates a deleted tracked feedback.md at the tracked path", async () => {
    await run(essay());
    await fs.rm(feedbackPath());
    const result = await sync();
    expect(result.assignments?.feedbackWritten).toBe(1);
    expect(await read(mdPath)).toContain("- Score: 18 / 20");
  });

  it("(1) recreates a deleted tracked feedback (2).md, never trusting an untracked feedback.md", async () => {
    await keepEditedCopy();
    const copy = "Assignments/Essay 2/feedback (2).md";
    await fs.rm(path.join(disk.root, ...copy.split("/")));
    const result = await sync({ existing: "keep_both" });
    expect(result.assignments?.feedbackWritten).toBe(1);
    expect(await read(copy)).toContain("Score 3");
    expect(await read(mdPath)).toContain("mine");
  });

  it("(2) keep_both with the tracked copy edited leaves it alone, reports it, and makes no further copy", async () => {
    await keepEditedCopy();
    const copy = path.join(disk.root, "Assignments", "Essay 2", "feedback (2).md");
    await fs.appendFile(copy, "\nalso mine\n");
    regrade(4);
    const result = await sync({ existing: "keep_both" });
    expect(result.assignments).toMatchObject({ feedbackEditedNotRefreshed: 1, feedbackWritten: 0, feedbackRefreshed: 0 });
    const names = (await fs.readdir(path.join(disk.root, "Assignments", "Essay 2"))).filter((n) => n.endsWith(".md")).sort();
    expect(names).toEqual(["feedback (2).md", "feedback.md"]);
    expect(await fs.readFile(copy, "utf8")).toContain("also mine");
  });
});

describe("L-d: a size-limit stop on the last file leaves the folder complete", () => {
  it("writes feedback.md and counts the folder as complete", async () => {
    const setup = essay({ [fbRoute(5)]: { IsGraded: true, Score: 1, Feedback: { Text: "x", Html: "" }, Files: [] } });
    const result = await run(setup, { maxTotalBytes: pdf("sub").length });
    expect(result.stopped).toBe("max_total_bytes");
    expect(result.assignments).toMatchObject({ folders: 1, foldersPartlySaved: 0, foldersNotReached: 0 });
    expect(await listTree(disk.root)).toContain("Assignments/Essay 2/feedback.md");
  });

  it("an empty file is described as empty, not as failed", async () => {
    const setup = essay();
    setup.files[subFile(5, 3, 11)] = { body: Buffer.alloc(0) };
    await run(setup);
    const md = await read(mdPath);
    expect(md).toContain("empty on Brightspace (0 bytes)");
    expect(md).not.toContain("could not be saved");
  });
});

describe("L-e: the folder counts add up", () => {
  it.each([1, 2, 3, 4, 5, 6])("with maxFiles %s", async (maxFiles) => {
    const routes: Record<string, unknown> = { [WHOAMI]: { Identifier: 77 } };
    const files: Record<string, Step> = {};
    const list: unknown[] = [folder(4, "Four"), { ...folder(5, "Bad"), Id: "x" }, folder(6, "Six"), folder(7, "Hidden", { IsHidden: true }), folder(8, "Eight"), folder(9, "Nine")];
    for (const id of [4, 6, 8, 9]) {
      routes[subsRoute(id)] = [submission(id * 10, [{ FileId: id, FileName: "a.pdf" }, { FileId: id + 100, FileName: "b.pdf" }])];
      routes[fbRoute(id)] = status(404);
      files[subFile(id, id * 10, id)] = ok(String(id));
      files[subFile(id, id * 10, id + 100)] = ok(`b${id}`);
    }
    routes[FOLDERS] = list;
    const result = await run({ routes, files }, { maxFiles });
    const a = result.assignments!;
    expect(a.foldersListed).toBe(5);
    expect(a.folders + a.foldersPartlySaved + a.foldersNotReached + a.foldersUnusable).toBe(a.foldersListed);
    expect(a.foldersUnusable).toBe(1);
    expect(a.hiddenFoldersSkipped).toBe(1);
  });

  it("also across a cancel after the first file", async () => {
    const routes: Record<string, unknown> = { [FOLDERS]: [folder(4, "Four"), folder(6, "Six")], [WHOAMI]: { Identifier: 77 } };
    const files: Record<string, Step> = {};
    for (const id of [4, 6]) {
      routes[subsRoute(id)] = [submission(id * 10, [{ FileId: id, FileName: "a.pdf" }])];
      routes[fbRoute(id)] = status(404);
      files[subFile(id, id * 10, id)] = ok(String(id));
    }
    const result = await run({ routes, files }, cancelAfterDownload());
    const a = result.assignments!;
    expect(a.folders + a.foldersPartlySaved + a.foldersNotReached + a.foldersUnusable).toBe(a.foldersListed);
    expect(a.foldersListed).toBe(2);
  });
});

describe("saying what is in the way of feedback.md", () => {
  it("names a symbolic link at the tracked path, and a folder", async () => {
    await run(essay());
    const target = feedbackPath();
    await fs.rm(target);
    try {
      await fs.symlink(path.join(disk.parent, "elsewhere.md"), target);
    } catch {
      return; // Creating a link needs a privilege on some systems; nothing to prove there.
    }
    const linked = await sync();
    expect(linked.failed).toEqual([{ path: mdPath, error: expect.stringContaining("symbolic link") }]);
    expect(linked.failed[0].error).not.toContain("folder");
    await fs.rm(target);
    await fs.mkdir(target);
    expect((await sync()).failed).toEqual([{ path: mdPath, error: expect.stringContaining("folder") }]);
  });
});

describe("time zone in feedback.md and the folder for individual and group work", () => {
  it("the zone is passed in; changing it rewrites feedback.md once, then it is unchanged", async () => {
    const first = await run(essay(), { timeZone: "UTC" });
    expect(first.assignments?.feedbackWritten).toBe(1);
    expect(await read(mdPath)).toContain("- Due: 2026-10-02 23:59 (UTC) · 2026-10-02T23:59:00Z");
    const moved = await sync({ timeZone: "Asia/Kolkata" });
    expect(moved.assignments?.feedbackRefreshed).toBe(1);
    expect(await read(mdPath)).toContain("- Due: 2026-10-03 05:29 (Asia/Kolkata) · 2026-10-02T23:59:00Z");
    const same = await sync({ timeZone: "Asia/Kolkata" });
    expect(same.assignments).toMatchObject({ feedbackUnchanged: 1, feedbackRefreshed: 0, feedbackWritten: 0 });
  });

  it("an individual folder saves into my files and a group folder into submission files", async () => {
    const setup = essay();
    setup.routes[FOLDERS] = [folder(5, "Solo"), folder(6, "Team", { GroupTypeId: 9 })];
    setup.routes[subsRoute(6)] = [submission(30, [{ FileId: 60, FileName: "Report.pdf" }], "B. Mate")];
    setup.routes[fbRoute(6)] = status(404);
    setup.files[subFile(6, 30, 60)] = ok("team");
    await run(setup, {});
    const tree = await listTree(disk.root);
    expectContains(tree, "Assignments/Solo/my files/Essay.docx", "Assignments/Team/submission files/Report.pdf");
    expect(tree.some((e) => e.startsWith("Assignments/Team/my files"))).toBe(false);
    expect(tree.some((e) => e.startsWith("Assignments/Solo/submission files"))).toBe(false);
  });
});
