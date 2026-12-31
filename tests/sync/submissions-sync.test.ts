import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import type { SyncOptions } from "../../src/sync/course-sync.js";
import { SyncManifest } from "../../src/sync/manifest.js";
import { summarizeSync } from "../../src/sync/summary.js";
import { expectContains, fileTopic, listTree, module_, ok, url } from "./harness.js";
import {
  cancelAfterDownload, fbRoute, folder, FOLDERS, markManifestTime, mdPath, route, status, subFile, submission,
  subsRoute, useCourse, WHOAMI, type Extras,
} from "./extras-harness.js";

const course = useCourse({ includeSubmissions: true });
const { disk, extras, run, sync, read } = course;
const attFile = (folderId: number, fileId: number) => route(`/dropbox/folders/${folderId}/attachments/${fileId}`);

/** One assignment with a submission, an instructor attachment and graded feedback with a feedback file. */
const essay = (): Extras => ({
  routes: {
    [FOLDERS]: [folder(5, "Essay 2", { Attachments: [{ FileId: 21, FileName: "Prompt.pdf", Size: 10 }] })],
    [subsRoute(5)]: [submission(3, [{ FileId: 11, FileName: "Essay.docx" }])],
    [fbRoute(5)]: { IsGraded: true, Score: 18, Feedback: { Text: "Good thesis.", Html: "" }, Files: [{ FileId: 31, FileName: "Marked-up.pdf", Size: 10 }] },
    [WHOAMI]: { Identifier: 77 },
  },
  files: {
    [subFile(5, 3, 11)]: ok("sub"),
    [attFile(5, 21)]: ok("prompt"),
    [route("/dropbox/folders/5/feedback/user/77/attachments/31")]: ok("fb"),
  },
});

describe("full course pull: assignments", () => {
  it("saves submissions, feedback.md, feedback files and assignment files in the documented layout", async () => {
    const result = await run(essay(), { includeAssignmentFiles: true });
    expect(await listTree(disk.root)).toEqual([
      "Assignments/",
      "Assignments/Essay 2/",
      "Assignments/Essay 2/assignment files/",
      "Assignments/Essay 2/assignment files/Prompt.pdf",
      "Assignments/Essay 2/feedback files/",
      "Assignments/Essay 2/feedback files/Marked-up.pdf",
      mdPath,
      "Assignments/Essay 2/my files/",
      "Assignments/Essay 2/my files/Essay.docx",
    ]);
    expect(result.assignments).toMatchObject({
      folders: 1, submissionFilesDownloaded: 1, assignmentFilesDownloaded: 1, feedbackFilesDownloaded: 1,
      feedbackWritten: 1, notSubmitted: 0, unknown: [],
    });
    expect(result.failed).toEqual([]);
    expect(result.downloaded.map((f) => f.path)).toContain(mdPath);
    const md = await read(mdPath);
    expect(md).toContain('# "Essay 2" (assignment 5)');
    expect(md).toContain("- Score: 18 / 20");
    expect(md).toContain('- Files: "my files/Essay.docx"');
    expect(md).toContain("> Good thesis.");
    expect(md).toContain('- "feedback files/Marked-up.pdf"');
    const record = (await SyncManifest.load(disk.root)).findAssignment(42, 5)!;
    expect(record.dir).toBe("Assignments/Essay 2");
    expect(Object.keys(record.files).sort()).toEqual(["asg:21", "fb:31", "sub:3:11"]);
    expect(record.feedback?.path).toBe(mdPath);
  });

  it("with includeAssignmentFiles alone saves only the instructor's files and reads no submissions or feedback", async () => {
    const result = await run(essay(), { includeSubmissions: false, includeAssignmentFiles: true });
    expect(await listTree(disk.root)).toEqual(["Assignments/", "Assignments/Essay 2/", "Assignments/Essay 2/assignment files/", "Assignments/Essay 2/assignment files/Prompt.pdf"]);
    expect(result.assignments?.assignmentFilesDownloaded).toBe(1);
    expect(course.getPaths().some((p) => p.includes("mysubmissions") || p.includes("feedback"))).toBe(false);
  });

  it("with every option off, touches no extra route and leaves the result without extra blocks", async () => {
    const result = await run(essay(), { includeSubmissions: false });
    expect(result.assignments).toBeUndefined();
    expect(result.announcements).toBeUndefined();
    expect(await listTree(disk.root)).toEqual([]);
    expect(course.getPaths().some((p) => p.includes("/dropbox/") || p.includes("/news/"))).toBe(false);
    expect(course.fake.rawRequests).toEqual([]);
  });

  it("never renames a Content module called Assignments: the extras take Assignments (2)", async () => {
    const toc = { Modules: [module_(1, "Assignments", [fileTopic(10, url("Intro.pdf"))])], Topics: [] };
    await run({ ...essay(), toc, topics: { 10: ok("c") } });
    const tree = await listTree(disk.root);
    expectContains(tree, "Assignments/Intro.pdf", "Assignments (2)/Essay 2/feedback.md");
    await fs.rm(disk.root, { recursive: true });
    await fs.mkdir(disk.root);
    await course.fake.close();
    await run({ ...essay(), toc, topics: { 10: ok("c") } }, { includeSubmissions: false });
    expect(await listTree(disk.root)).toEqual(["Assignments/", "Assignments/Intro.pdf"]);
  });

  it("makes hostile names safe and unique", async () => {
    const long = "L".repeat(300);
    const setup: Extras = {
      routes: {
        [FOLDERS]: [folder(1, "../x"), folder(2, "CON"), folder(3, "\\\\host\\share"), folder(4, long), folder(5, "Same"), folder(6, "same"), folder(7, "Same")],
        [WHOAMI]: { Identifier: 77 },
      },
      files: {},
    };
    for (let id = 1; id <= 7; id++) setup.routes[subsRoute(id)] = status(404);
    await run(setup);
    const dirs = (await listTree(disk.root)).filter((entry) => entry.split("/").length === 3 && entry.endsWith("/"));
    const names = dirs.map((d) => d.split("/")[1]);
    expect(names).toHaveLength(7);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(7);
    for (const name of names) {
      expect(name).not.toMatch(/[\\/:]/);
      expect(name.startsWith(".")).toBe(false);
      expect(Array.from(name).length).toBeLessThanOrEqual(150);
    }
    expectContains(names, "Same", "same (2)", "Same (3)");
    expect(names.some((n) => n.toUpperCase() === "CON")).toBe(false);
    // Nothing escaped the destination.
    expect(await fs.readdir(disk.parent)).toEqual(["dest"]);
  });

  it("numbers a resubmission with the same file name", async () => {
    const setup = essay();
    setup.routes[subsRoute(5)] = [
      submission(3, [{ FileId: 11, FileName: "Essay.docx" }], "A. Student", "2026-10-01T00:00:00Z"),
      submission(4, [{ FileId: 12, FileName: "Essay.docx" }], "A. Student", "2026-10-02T00:00:00Z"),
    ];
    setup.files[subFile(5, 4, 12)] = ok("second");
    await run(setup);
    const tree = await listTree(disk.root);
    expectContains(tree, "Assignments/Essay 2/my files/Essay.docx", "Assignments/Essay 2/my files/Essay (2).docx");
  });

  it("reads EntityDropbox submissions and their embedded feedback", async () => {
    const setup = essay();
    delete setup.routes[fbRoute(5)];
    setup.routes[subsRoute(5)] = [{ Entity: {}, Feedback: { IsGraded: true, Score: 7, Feedback: { Text: "Embedded", Html: "" } }, Submissions: [submission(3, [{ FileId: 11, FileName: "Essay.docx" }])] }];
    await run(setup);
    const md = await read(mdPath);
    expectContains(md, "- Score: 7 / 20", "> Embedded");
  });
});

describe("full course pull: unknown is never none", () => {
  it("an unreadable assignment list is reported, Content still syncs, and nothing says there are no assignments", async () => {
    const toc = { Modules: [], Topics: [fileTopic(10, url("A.pdf"))] };
    const result = await run({ toc, topics: { 10: ok("a") }, routes: { [FOLDERS]: status(403) } });
    expect(result.assignments?.listUnreadable).toContain("403");
    expect(result.assignments?.folders).toBe(0);
    expect(await listTree(disk.root)).toEqual(["A.pdf"]);
  });

  it("a 404 on the assignment list is a course without the tool, not unreadable", async () => {
    const result = await run({ routes: { [FOLDERS]: status(404) } });
    expect(result.assignments?.listUnreadable).toBeUndefined();
  });

  it("does not save an assignment with a non-scalar id and continues with a valid assignment", async () => {
    const result = await run({
      routes: { [FOLDERS]: [
        folder(5, "Unreadable", { Id: [5] }),
        folder(6, "Known", { Id: "6", Attachments: [{ FileId: "21", FileName: "Prompt.pdf" }] }),
      ] },
      files: { [attFile(6, 21)]: ok("attachment") },
    }, { includeSubmissions: false, includeAssignmentFiles: true });

    expect(result.assignments).toMatchObject({
      foldersListed: 2, folders: 1, foldersUnusable: 1, assignmentFilesDownloaded: 1,
      unknown: [expect.objectContaining({ folderId: 0, name: "Unreadable", reason: expect.stringContaining("no usable id") })],
    });
    const manifest = await SyncManifest.load(disk.root);
    expect(manifest.findAssignment(42, 5)).toBeUndefined();
    expect(manifest.findAssignment(42, 6)?.files["asg:21"]?.path).toBe("Assignments/Known/assignment files/Prompt.pdf");
    expect(course.fake.rawRequests).toEqual([attFile(6, 21)]);
  });

  it("a 404 on mysubmissions is a known not-submitted, written as such", async () => {
    const result = await run({ routes: { [FOLDERS]: [folder(5, "Essay 2")], [subsRoute(5)]: status(404), [fbRoute(5)]: status(404) } });
    expect(result.assignments).toMatchObject({ notSubmitted: 1, unknown: [] });
    const md = await read(mdPath);
    expectContains(md, "- Submitted: not submitted", "- Status: not graded yet", "- Files: none");
  });

  it("a 403 on mysubmissions is unknown, and feedback.md still says so", async () => {
    const result = await run({ routes: { [FOLDERS]: [folder(5, "Essay 2")], [subsRoute(5)]: status(403), [fbRoute(5)]: status(404) } });
    expect(result.assignments?.notSubmitted).toBe(0);
    expect(result.assignments?.unknown).toContainEqual(expect.objectContaining({ folderId: 5, name: "Essay 2", what: "submissions", reason: expect.stringContaining("403") }));
    const md = await read(mdPath);
    expect(md).toContain("- Submitted: unknown (");
    expect(md).not.toContain("not submitted");
  });

  it("does not count unreadable own submission lists as not submitted in the shared sync", async () => {
    const result = await run({
      routes: {
        [FOLDERS]: [folder(5, "Missing"), folder(6, "Null list"), folder(7, "Empty"), folder(8, "Wrapped empty")],
        [subsRoute(5)]: {}, [fbRoute(5)]: status(404),
        [subsRoute(6)]: { Objects: null }, [fbRoute(6)]: status(404),
        [subsRoute(7)]: [], [fbRoute(7)]: status(404),
        [subsRoute(8)]: { Objects: [] }, [fbRoute(8)]: status(404),
      },
    });
    expect(result.assignments?.folders).toBe(4);
    expect(result.assignments?.submissionFilesDownloaded).toBe(0);
    expect(course.fake.rawRequests).toEqual([]);
    expect(course.getPaths().filter((p) => p.includes("/dropbox/folders/"))).toEqual([
      FOLDERS, subsRoute(5), fbRoute(5), subsRoute(6), fbRoute(6),
      subsRoute(7), fbRoute(7), subsRoute(8), fbRoute(8),
    ]);
    const reason = "Brightspace could not be reached or answered unexpectedly";
    const feedbackReason = "the submission list could not be read, so the other feedback routes were not tried";
    const lines = async (name: string) => (await read(`Assignments/${name}/feedback.md`))
      .split("\n").filter((line) => /^- (?:Status|Score|Submitted|Files):/.test(line));
    const summary = summarizeSync(result);
    expect([
      result.assignments?.notSubmitted, result.assignments?.unknown,
      await lines("Missing"), await lines("Null list"), await lines("Empty"), await lines("Wrapped empty"),
      summary.includes("2 assignments had nothing submitted (Brightspace said so)."),
      summary.includes("Not fully saved: some of this course could not be read"),
    ]).toEqual([
      2, [
        { folderId: 5, name: "Missing", what: "submissions", reason },
        { folderId: 5, name: "Missing", what: "feedback", reason: feedbackReason },
        { folderId: 6, name: "Null list", what: "submissions", reason },
        { folderId: 6, name: "Null list", what: "feedback", reason: feedbackReason },
      ],
      [`- Status: unknown (${feedbackReason})`, `- Score: unknown (${feedbackReason})`,
        `- Submitted: unknown (${reason})`, `- Files: unknown (${reason})`],
      [`- Status: unknown (${feedbackReason})`, `- Score: unknown (${feedbackReason})`,
        `- Submitted: unknown (${reason})`, `- Files: unknown (${reason})`],
      ["- Status: not graded yet", "- Score: not graded yet", "- Submitted: not submitted", "- Files: none"],
      ["- Status: not graded yet", "- Score: not graded yet", "- Submitted: not submitted", "- Files: none"],
      true, true,
    ]);
  });

  it("a 403 on feedback is unknown; a 404 is known not graded", async () => {
    const result = await run({
      routes: {
        [FOLDERS]: [folder(5, "Restricted"), folder(6, "Ungraded")],
        [subsRoute(5)]: [], [fbRoute(5)]: status(403),
        [subsRoute(6)]: [], [fbRoute(6)]: status(404),
      },
    });
    expect(result.assignments?.unknown).toEqual([expect.objectContaining({ folderId: 5, what: "feedback" })]);
    expect(await read("Assignments/Restricted/feedback.md")).toContain("- Score: unknown (");
    expect(await read("Assignments/Ungraded/feedback.md")).toContain("- Score: not graded yet");
  });

  it("skips a hidden folder and counts it", async () => {
    const result = await run({ routes: { [FOLDERS]: [folder(5, "Hidden", { IsHidden: true })] } });
    expect(result.assignments).toMatchObject({ hiddenFoldersSkipped: 1, folders: 0 });
    expect(await listTree(disk.root)).toEqual([]);
  });

  it.each([
    ["comment", { Feedback: { Html: { unexpected: true }, Text: 42 } }, "## Feedback\nunknown (Brightspace sent a comment"],
    ["comment that is a list", { Feedback: ["Good thesis"] }, "## Feedback\nunknown (Brightspace sent a comment"],
    ["comment that is only a string", { Feedback: "Good thesis" }, "## Feedback\nunknown (Brightspace sent a comment"],
    ["rubric criterion comment", { RubricAssessments: [{ RubricId: 1, CriteriaOutcome: [{ CriterionId: 2, Score: 4, Feedback: { Html: 7, Text: null } }] }] }, "| 4 | unknown (Brightspace sent a comment"],
    ["overall rubric comment", { RubricAssessments: [{ RubricId: 1, OverallScore: 4, OverallFeedback: { Html: ["x"], Text: "" } }] }, "> unknown (Brightspace sent a comment"],
  ])("a %s in a shape that cannot be read is unknown, and the rest of the feedback is kept", async (_, fields, shown) => {
    const setup = essay();
    setup.routes[fbRoute(5)] = { ...(setup.routes[fbRoute(5)] as object), ...fields };
    const result = await run(setup);
    expect(result.assignments?.unknown).toEqual([expect.objectContaining({ folderId: 5, what: "feedback", reason: expect.stringContaining("shape") })]);
    expect(result.assignments?.feedbackFilesDownloaded).toBe(1);
    const md = await read(mdPath);
    expect(md).toContain("- Score: 18 / 20");
    expect(md).toContain(shown);
    expect(md).not.toContain("No written feedback");
  });

  it.each([
    ["criteria that are not a list", [{ RubricId: 1, OverallScore: 4, CriteriaOutcome: {} }]],
    ["an empty criterion row", [{ RubricId: 1, OverallScore: 4, CriteriaOutcome: [null] }]],
    ["an empty rubric row", [null, { RubricId: 1, OverallScore: 4 }]],
  ])("a rubric with %s costs nothing else", async (_, RubricAssessments) => {
    const setup = essay();
    setup.routes[fbRoute(5)] = { ...(setup.routes[fbRoute(5)] as object), RubricAssessments };
    const result = await run(setup);
    expect(result.assignments).toMatchObject({ submissionFilesDownloaded: 1, feedbackFilesDownloaded: 1, feedbackWritten: 1, unknown: [] });
    expect(await read(mdPath)).toContain("> Overall: score 4");
  });

  it("an empty comment is still no written feedback", async () => {
    const setup = essay();
    setup.routes[fbRoute(5)] = { IsGraded: true, Score: 18, Feedback: { Html: "", Text: "" }, Files: [] };
    const result = await run(setup);
    expect(result.assignments?.unknown).toEqual([]);
    expect(await read(mdPath)).toContain("No written feedback");
  });

  it("a group folder saves files, names the submitter, and marks the skipped student feedback route as unknown", async () => {
    const setup = essay();
    setup.routes[FOLDERS] = [folder(5, "Group project", { GroupTypeId: 9 })];
    delete setup.routes[fbRoute(5)];
    setup.routes[subsRoute(5)] = [submission(3, [{ FileId: 11, FileName: "Report.pdf" }], "B. Groupmate")];
    const result = await run(setup);
    expect(result.assignments).toMatchObject({ groupFolders: 1, submissionFilesDownloaded: 1 });
    expect(result.assignments?.unknown).toEqual([expect.objectContaining({ what: "feedback", reason: expect.stringContaining("group") })]);
    const tree = await listTree(disk.root);
    expect(tree).toContain("Assignments/Group project/submission files/Report.pdf");
    const md = await read("Assignments/Group project/feedback.md");
    expect(md).toContain('by "B. Groupmate"');
    expect(md.toLowerCase()).not.toContain("your submission");
    expect(course.getPaths().some((p) => p.includes("/feedback/user/"))).toBe(false);
  });

  it("a feedback attachment route that fails is unknown feedbackFiles, never none, and the rest is saved", async () => {
    const setup = essay();
    delete setup.files[route("/dropbox/folders/5/feedback/user/77/attachments/31")];
    setup.routes[WHOAMI] = status(500);
    const result = await run(setup);
    expect(result.assignments?.unknown).toEqual([expect.objectContaining({ folderId: 5, what: "feedbackFiles" })]);
    expect(await read(mdPath)).toContain("## Feedback files\nunknown (");
    expect(result.assignments?.submissionFilesDownloaded).toBe(1);
  });

  it("an unreadable attachment list on the folder is unknown attachments", async () => {
    const setup = essay();
    setup.routes[FOLDERS] = [folder(5, "Essay 2", { Attachments: "oops" })];
    const result = await run(setup, { includeAssignmentFiles: true });
    expect(result.assignments?.unknown).toEqual(expect.arrayContaining([expect.objectContaining({ what: "attachments" })]));
  });

  it("reports an attachment with a non-scalar id as unknown and keeps saving other file groups", async () => {
    const setup = essay();
    setup.routes[FOLDERS] = [folder(5, "Essay 2", { Attachments: [{ FileId: [21], FileName: "Prompt.pdf" }] })];
    const result = await run(setup, { includeAssignmentFiles: true });

    expect(result.assignments).toMatchObject({
      assignmentFilesDownloaded: 0, submissionFilesDownloaded: 1, feedbackFilesDownloaded: 1,
      unknown: [expect.objectContaining({ folderId: 5, what: "attachments" })],
    });
    expect(course.fake.rawRequests).not.toContain(attFile(5, 21));
    expect(await read(mdPath)).toContain("## Assignment files\nunknown (");
  });

  it("one file refused is failed by name, the others are saved", async () => {
    const setup = essay();
    setup.files[subFile(5, 3, 11)] = { status: 403 };
    const result = await run(setup, { includeAssignmentFiles: true });
    expect(result.failed).toEqual([{ path: "Assignments/Essay 2/my files/Essay.docx", error: expect.stringContaining("403") }]);
    expect(result.assignments?.assignmentFilesDownloaded).toBe(1);
    const md = await read(mdPath);
    expect(md).not.toContain('"my files/Essay.docx"');
    expect(md).toContain("Files not saved: 1");
  });

  it("a zero-byte file is empty on Brightspace, not a failure", async () => {
    const setup = essay();
    setup.files[subFile(5, 3, 11)] = { body: Buffer.alloc(0) };
    const result = await run(setup);
    expect(result.emptyOnBrightspace).toBe(1);
    expect(result.failed).toEqual([]);
  });
});

describe("full course pull: caps and stops are shared with Content", () => {
  const toc = { Modules: [], Topics: [fileTopic(10, url("A.pdf")), fileTopic(11, url("B.pdf"))] };

  it("maxFiles counts Content and extras together", async () => {
    const result = await run({ ...essay(), toc, topics: { 10: ok("a"), 11: ok("b") } }, { maxFiles: 3, includeAssignmentFiles: true });
    const files = (await listTree(disk.root)).filter((e) => !e.endsWith("/") && !e.endsWith("feedback.md"));
    expect(files).toHaveLength(3);
    // Content A and B and the submission use the three; the assignment file and the feedback file are left.
    expect(result.notAttempted).toBe(2);
    expect(result.downloaded.filter((f) => !f.path.endsWith("feedback.md"))).toHaveLength(3);
  });

  it("maxTotalBytes stops the extras phase too", async () => {
    const result = await run({ ...essay(), toc, topics: { 10: ok("a"), 11: ok("b") } }, { maxTotalBytes: 1 });
    expect(result.stopped).toBe("max_total_bytes");
    expect(result.assignments).toMatchObject({ notRun: "max_total_bytes", folders: 0, foldersNotReached: 0 });
    expect(await listTree(disk.root)).toEqual([]);
  });

  it("a cancel before the extras phase leaves the phase not run", async () => {
    const result = await run({ ...essay(), toc, topics: { 10: ok("a"), 11: ok("b") } }, cancelAfterDownload());
    expect(result.stopped).toBe("cancelled");
    expect(result.assignments).toMatchObject({ notRun: "cancelled", folders: 0, foldersNotReached: 0 });
    expect(await listTree(disk.root)).not.toContain("Assignments/");
  });

  it("a lost sign-in while reading the assignment list stops with the sign-in text and keeps what was saved", async () => {
    const { ApiError } = await import("../../src/api/errors.js");
    const result = await run({ toc, topics: { 10: ok("a"), 11: ok("b") }, routes: { [FOLDERS]: new ApiError(401, "/x", "expired") } });
    expect(result.stopped).toBe("auth");
    expect(result.authError).toBeTruthy();
    expect(await listTree(disk.root)).toEqual(["A.pdf", "B.pdf"]);
  });

  it("a lost sign-in on a later route stops the phase after the folders already done", async () => {
    const { ApiError } = await import("../../src/api/errors.js");
    const setup = essay();
    setup.routes[FOLDERS] = [folder(4, "First"), folder(5, "Essay 2")];
    setup.routes[subsRoute(4)] = status(404);
    setup.routes[fbRoute(4)] = status(404);
    setup.routes[subsRoute(5)] = new ApiError(401, "/x", "expired");
    const result = await run(setup);
    expect(result.stopped).toBe("auth");
    expect(result.assignments).toMatchObject({ folders: 1, foldersPartlySaved: 1, foldersNotReached: 0 });
    expect(await listTree(disk.root)).toContain("Assignments/First/feedback.md");
  });
});

describe("full course pull: feedback.md refresh and reruns", () => {
  const regrade = (Score: number, Text: string, options?: Partial<SyncOptions>) => {
    extras.routes[fbRoute(5)] = { IsGraded: true, Score, Feedback: { Text, Html: "" } };
    return sync(options);
  };

  it("a rerun skips files on disk and writes nothing when feedback.md is unchanged", async () => {
    await run(essay());
    const manifestUnchanged = await markManifestTime(disk.root);
    const before = await fs.stat(path.join(disk.root, ...mdPath.split("/")));
    const result = await sync();
    expect(result.assignments).toMatchObject({ feedbackUnchanged: 1, feedbackWritten: 0, submissionFilesDownloaded: 0 });
    // The submitted file and the feedback attachment are on disk; feedback.md is unchanged, which is not a skip.
    expect(result.skippedExisting).toBe(2);
    expect(await manifestUnchanged()).toBe(true);
    expect((await fs.stat(path.join(disk.root, ...mdPath.split("/")))).mtimeMs).toBe(before.mtimeMs);
  });

  it("refreshes feedback.md when the feedback changed and the file is untouched", async () => {
    await run(essay());
    const result = await regrade(19, "Regraded.");
    expect(result.assignments).toMatchObject({ feedbackRefreshed: 1, feedbackEditedNotRefreshed: 0 });
    const md = await read(mdPath);
    expectContains(md, "- Score: 19 / 20", "> Regraded.");
    expect(await fs.readdir(path.join(disk.root, "Assignments", "Essay 2"))).not.toContainEqual(expect.stringContaining(".tmp-"));
  });

  it("never touches a feedback.md the student edited, and says so", async () => {
    await run(essay());
    await fs.appendFile(path.join(disk.root, ...mdPath.split("/")), "\nMy notes\n");
    const edited = await read(mdPath);
    const result = await regrade(19, "Regraded.");
    expect(result.assignments?.feedbackEditedNotRefreshed).toBe(1);
    expect(await read(mdPath)).toBe(edited);
  });

  it("existing: replace follows the same gate (refreshes untouched, leaves edited)", async () => {
    await run(essay());
    const result = await regrade(3, "Again.", { existing: "replace" });
    expect(result.assignments?.feedbackRefreshed).toBe(1);
    await fs.appendFile(path.join(disk.root, ...mdPath.split("/")), "x");
    const result2 = await regrade(4, "Again 2.", { existing: "replace" });
    expect(result2.assignments?.feedbackEditedNotRefreshed).toBe(1);
  });

  it("after an older server dropped the extras, what is on disk is left alone and the new run uses a free folder", async () => {
    await run(essay(), { includeAssignmentFiles: true });
    // What an older server does: it rewrites the manifest without the extras key.
    const file = path.join(disk.root, ".brightspace-sync.json");
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ version: parsed.version, courses: parsed.courses }));
    const before = await read(mdPath);
    const result = await regrade(1, "Different.", { includeAssignmentFiles: true });
    // Nothing recorded the root, and "Assignments" is already on disk, so the extras go to the next free name; the old folder is untouched.
    expect(await read(mdPath)).toBe(before);
    expect(result.assignments?.folder).toBe("Assignments (2)");
    expect(result.failed).toEqual([]);
  });

  it("follows an assignment renamed on Brightspace: same folder, no new one", async () => {
    await run(essay());
    extras.routes[FOLDERS] = [folder(5, "Essay 2 (final)", { Attachments: [{ FileId: 21, FileName: "Prompt.pdf", Size: 10 }] })];
    const result = await sync();
    expect((await listTree(disk.root)).filter((entry) => entry.split("/").length === 3 && entry.endsWith("/"))).toEqual(["Assignments/Essay 2/"]);
    expect(result.assignments).toMatchObject({ feedbackRefreshed: 1, feedbackWritten: 0 });
    expect(await read(mdPath)).toContain('"Essay 2 (final)"');
  });

  it("writes a graded feedback.md over a not-graded-yet one", async () => {
    const setup = essay();
    setup.routes[fbRoute(5)] = status(404);
    await run(setup);
    expect(await read(mdPath)).toContain("- Status: not graded yet");
    const result = await regrade(18, "Done.");
    expect(result.assignments?.feedbackRefreshed).toBe(1);
    expect(await read(mdPath)).toContain("- Status: graded");
  });
});

describe("full course pull: dry run", () => {
  it("lists what would be saved and writes and creates nothing", async () => {
    const result = await run(essay(), { dryRun: true, includeAssignmentFiles: true });
    expect(await listTree(disk.root)).toEqual([]);
    expect(result.planned).toEqual(expect.arrayContaining([
      "Assignments/Essay 2/my files/Essay.docx",
      "Assignments/Essay 2/assignment files/Prompt.pdf",
      mdPath,
    ]));
    expect(course.fake.rawRequests).toEqual([]);
  });
});
