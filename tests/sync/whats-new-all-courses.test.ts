import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { MANIFEST_NAME, SyncManifest } from "../../src/sync/manifest.js";
import { useLedgerFile } from "../../src/sync/saved-topics.js";
import { registerGetWhatsNew } from "../../src/tools/get-whats-new.js";
import { registerMarkCourseFilesSaved } from "../../src/tools/mark-course-files-saved.js";
import type { AppConfig } from "../../src/types/index.js";
import { fileTopic, module_, tempRoot } from "./harness.js";

const ORIGIN = "https://school.brightspace.test";
const enrolled = (id: number, name: string, active = true) => ({
  OrgUnit: { Id: id, Name: name, Code: name.toLowerCase().replace(/\s/g, "") },
  Access: { ClasslistRoleName: "Student", IsActive: active, CanAccess: true, StartDate: null, EndDate: null, LastAccessed: null },
});
const tocOf = (...topicIds: number[]) => ({ Modules: [module_(1, "Week 1", topicIds.map((id) => fileTopic(id, `/content/${id}.pdf`)))] });
const config = (courseFilter: Partial<AppConfig["courseFilter"]> = {}) => ({ courseFilter: { activeOnly: true, ...courseFilter } }) as AppConfig;

type Reply = unknown | Error;
let state: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  state = await tempRoot();
  useLedgerFile(path.join(state, "saved-topics.json"));
});

afterEach(() => {
  useLedgerFile();
  vi.restoreAllMocks();
});

/** A client whose course list and per-course tables of contents are given, with the paths each was asked for. */
function school(courses: Array<ReturnType<typeof enrolled>>, tocs: Record<number, Reply>, delayMs = 0) {
  const asked: number[] = [];
  let inFlight = 0;
  let peak = 0;
  const client = {
    origin: ORIGIN,
    lp: (p: string) => `/d2l/api/lp/1.0${p}`,
    le: (id: number, p: string) => `/d2l/api/le/1.99/${id}${p}`,
    get: vi.fn(async (p: string) => {
      if (p.includes("/enrollments/myenrollments/")) return { Items: courses };
      const id = Number(/\/le\/[^/]+\/(\d+)\/content\/toc/.exec(p)?.[1]);
      asked.push(id);
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        const reply = tocs[id];
        if (reply instanceof Error) throw reply;
        return reply;
      } finally {
        inFlight--;
      }
    }),
  };
  return { client, asked, peak: () => peak };
}

function tool<T extends unknown[]>(register: (server: never, client: never, ...rest: T) => void, client: unknown, ...rest: T) {
  let handler: any;
  let meta: any;
  register({ registerTool: (_: string, m: unknown, fn: unknown) => { meta = m; handler = fn; } } as never, client as never, ...rest);
  return { meta, call: async (args: object) => handler(args) };
}

const answer = (reply: any) => JSON.parse(reply.content[0].text);

describe("get_whats_new without a courseId", () => {
  it("lists every active course's new files in one call, in enrollment order", async () => {
    const { client, asked } = school(
      [enrolled(1, "CS 180"), enrolled(2, "MA 261"), enrolled(3, "ENGL 106")],
      { 1: tocOf(10, 11), 2: tocOf(20), 3: tocOf() },
    );
    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));

    expect(reply).toMatchObject({ allCourses: true, complete: true, courseCount: 3, unsavedTotal: 3 });
    expect(reply.courses.map((c: any) => [c.courseId, c.courseName, c.unsaved.map((t: any) => t.topicId)])).toEqual([
      [1, "CS 180", [10, 11]],
      [2, "MA 261", [20]],
      [3, "ENGL 106", []],
    ]);
    expect(reply.courses[0].unsaved[0].downloadArgs).toEqual({ courseId: 1, topicId: 10 });
    expect(asked.sort()).toEqual([1, 2, 3]);
    expect(reply.unreadCourses).toBeUndefined();
    expect(reply.notice).toMatch(/download_file/);
  });

  it("says which course could not be read instead of reporting nothing new for it", async () => {
    const { client } = school(
      [enrolled(1, "CS 180"), enrolled(2, "MA 261"), enrolled(3, "ENGL 106")],
      { 1: tocOf(10), 2: new ApiError(500, "/toc", "boom"), 3: new ApiError(403, "/toc", "no") },
    );
    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));

    expect(reply.complete).toBe(false);
    expect(reply.courses.map((c: any) => c.courseId)).toEqual([1]);
    expect(reply.unreadCourses).toEqual([
      { courseId: 2, courseName: "MA 261", reason: "Brightspace answered with an error for this course (500)", status: 500 },
      { courseId: 3, courseName: "ENGL 106", reason: "Brightspace refused access to this course's contents", status: 403 },
    ]);
    expect(reply.notice).toMatch(/2, 3\) could not be read/);
    expect(reply.notice).toMatch(/nothing new/);
  });

  it("flags a course that was read only in part", async () => {
    const { client } = school(
      [enrolled(1, "CS 180"), enrolled(2, "MA 261")],
      { 1: tocOf(10), 2: { Modules: [module_(1, "Week 1", [fileTopic(20, "/content/20.pdf"), "not a topic"])] } },
    );
    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));

    expect(reply.complete).toBe(false);
    expect(reply.courses[1]).toMatchObject({ courseId: 2, complete: false });
    expect(reply.courses[1].notice).toMatch(/could not be read as topics/);
    expect(reply.notice).toMatch(/Course\(s\) 2 were read but not in full/);
  });

  it("reports a pending sign-in as unread with the sign-in instructions, never as empty", async () => {
    const { client } = school(
      [enrolled(1, "CS 180"), enrolled(2, "MA 261")],
      { 1: tocOf(10), 2: new AuthProcessError("mfaPending", "MFA approval pending") },
    );
    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));

    expect(reply.complete).toBe(false);
    expect(reply.unreadCourses).toEqual([{ courseId: 2, courseName: "MA 261", reason: "sign-in to Brightspace was still in progress" }]);
    expect(reply.notice).toMatch(/Sign-in|sign-in|approval/);
  });

  it("asks for no more courses once a sign-in is needed, so one call cannot start several", async () => {
    const ids = Array.from({ length: 13 }, (_, i) => i + 1);
    const failed = new AuthProcessError("mfaPending", "MFA approval pending");
    const { client, asked } = school(ids.map((id) => enrolled(id, `C ${id}`)), Object.fromEntries(ids.map((id) => [id, failed])), 5);
    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));
    expect(asked).toEqual([1, 2, 3, 4]);
    expect(reply.complete).toBe(false);
    expect(reply.unreadCourses.map((course: any) => course.courseId)).toEqual(ids);
  });

  it("keeps a course whose repeated row says it has no access", async () => {
    const closed = enrolled(1, "CS");
    const { client } = school([enrolled(1, "CS"), { ...closed, Access: { ...closed.Access, CanAccess: false } }] as any, { 1: tocOf(10) });
    expect(answer(await tool(registerGetWhatsNew, client, config()).call({})).courses.map((c: any) => c.courseId)).toEqual([1]);
  });

  it("applies the course settings and names the courses they hid", async () => {
    const { client, asked } = school(
      [enrolled(1, "CS 180"), enrolled(2, "MA 261")],
      { 1: tocOf(10), 2: tocOf(20) },
    );
    const reply = answer(await tool(registerGetWhatsNew, client, config({ excludeCourseIds: [2] })).call({}));

    expect(asked).toEqual([1]);
    expect(reply.courses.map((c: any) => c.courseId)).toEqual([1]);
    expect(reply.hiddenByCourseSettings).toEqual({ settings: ["D2L_EXCLUDE_COURSES"], ids: [2] });
    expect(reply.notice).toMatch(/hidden by this server's course settings/);
    expect(reply.notice).toMatch(/call get_whats_new with that courseId/);
  });

  it("says an empty course list was not read as nothing new", async () => {
    const { client } = school([], {});
    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));

    expect(reply).toMatchObject({ allCourses: true, courseCount: 0, courses: [] });
    expect(reply.complete).toBe(true);
    expect(reply.enrollmentListIncomplete).toBeUndefined();
    expect(reply.notice).toMatch(/nothing was read/);
  });

  it.each([
    ["missing list", { PagingInfo: { HasMoreItems: false } }, undefined, []],
    ["no continuation bookmark", { Items: [enrolled(1, "CS")], PagingInfo: { HasMoreItems: true } }, undefined, [1]],
    ["repeated bookmark", { Items: [enrolled(1, "CS")], PagingInfo: { HasMoreItems: true, Bookmark: "next" } },
      { Items: [enrolled(1, "CS"), enrolled(2, "MA")], PagingInfo: { HasMoreItems: true, Bookmark: "next" } }, [1, 2]],
  ] as const)("keeps known courses but marks coverage unknown for a %s", async (_, first, next, expected) => {
    const { client, asked } = school([], { 1: tocOf(10), 2: tocOf(20) });
    const getContent = client.get.getMockImplementation()!;
    client.get.mockImplementation(async (p) => p.includes("/enrollments/")
      ? (p.includes("bookmark=") ? next : first)
      : getContent(p));

    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));
    expect(reply).toMatchObject({ complete: false, enrollmentListIncomplete: true, courseCount: expected.length, unsavedTotal: expected.length });
    expect(reply.courses.map((c: any) => c.courseId)).toEqual(expected);
    expect(asked).toEqual(expected);
    expect(reply.notice).toMatch(/Some courses may be missing/);
    // The incomplete list is cached, so "try again" would send the agent in circles.
    expect(reply.notice).toMatch(/kept for up to an hour/);
    expect(reply.notice).not.toMatch(/none are active/);
  });

  it("reads and counts each course once when two complete enrollment pages overlap", async () => {
    const { client, asked } = school([], { 1: tocOf(10), 2: tocOf(20), 3: tocOf(30) });
    const getContent = client.get.getMockImplementation()!;
    client.get.mockImplementation(async (p) => {
      if (!p.includes("/enrollments/")) return getContent(p);
      return p.includes("bookmark=")
        ? { Items: [enrolled(2, "Math"), enrolled(3, "Art")], PagingInfo: { HasMoreItems: false } }
        : { Items: [enrolled(1, "CS"), enrolled(2, "Math")], PagingInfo: { HasMoreItems: true, Bookmark: "next" } };
    });
    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));
    expect(reply).toMatchObject({ complete: true, courseCount: 3, unsavedTotal: 3 });
    expect(reply.enrollmentListIncomplete).toBeUndefined();
    expect(reply.courses.map((c: any) => c.courseId)).toEqual([1, 2, 3]);
    expect(asked).toEqual([1, 2, 3]);

    // A repeated course that the settings hide is named once too.
    const hidden = answer(await tool(registerGetWhatsNew, client, config({ excludeCourseIds: [2] })).call({}));
    expect(hidden.hiddenByCourseSettings.ids).toEqual([2]);
  });

  it("fails the call when the course list itself cannot be read", async () => {
    const client = { origin: ORIGIN, lp: (p: string) => p, le: () => "", get: vi.fn(async () => { throw new ApiError(500, "/enrollments", "boom"); }) };
    const reply = await tool(registerGetWhatsNew, client, config()).call({});
    expect(reply.isError).toBe(true);
  });

  it("reads at most four courses at a time", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => i + 1);
    const { client, asked, peak } = school(ids.map((id) => enrolled(id, `C ${id}`)), Object.fromEntries(ids.map((id) => [id, tocOf(id * 10)])), 5);
    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));

    expect(asked).toHaveLength(11);
    expect(reply.courses.map((c: any) => c.courseId)).toEqual(ids);
    expect(peak()).toBe(4);
  });

  it("drops topics a course already has saved, per course", async () => {
    const { client } = school([enrolled(1, "CS 180"), enrolled(2, "MA 261")], { 1: tocOf(10, 11), 2: tocOf(20) });
    const marks = tool(registerMarkCourseFilesSaved, client);
    expect((await marks.call({ courseId: 1, topics: [{ topicId: 10 }] })).isError).toBeUndefined();
    const reply = answer(await tool(registerGetWhatsNew, client, config()).call({}));

    expect(reply.unsavedTotal).toBe(2);
    expect(reply.courses[0]).toMatchObject({ courseId: 1, savedCount: 1, markedSavedCount: 1, markedTopicIds: [10] });
    expect(reply.courses[0].unsaved.map((t: any) => t.topicId)).toEqual([11]);
    expect(reply.courses[1].unsaved.map((t: any) => t.topicId)).toEqual([20]);
  });

  it("checks a syncFolder once and refuses a bad one before reading any course", async () => {
    const { client, asked } = school([enrolled(1, "CS 180")], { 1: tocOf(10) });
    const reply = await tool(registerGetWhatsNew, client, config()).call({ syncFolder: path.join(state, "missing") });
    expect(reply.isError).toBe(true);
    expect(asked).toEqual([]);
  });

  it("refuses a moduleId without a courseId", async () => {
    const { client, asked } = school([enrolled(1, "CS 180")], { 1: tocOf(10) });
    const reply = await tool(registerGetWhatsNew, client, config()).call({ moduleId: 5 });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/Pass courseId with it/);
    expect(asked).toEqual([]);
  });
});

describe("get_whats_new with a courseId", () => {
  it("keeps the one-course answer it always had, and still reads a course the settings hide", async () => {
    const { client } = school([enrolled(1, "CS 180"), enrolled(2, "MA 261")], { 1: tocOf(10), 2: tocOf(20) });
    const reply = answer(await tool(registerGetWhatsNew, client, config({ excludeCourseIds: [2] })).call({ courseId: 2 }));

    expect(reply.allCourses).toBeUndefined();
    expect(reply).toMatchObject({ courseId: 2, complete: true, fileTopicCount: 1 });
    expect(reply.unsaved.map((t: any) => t.topicId)).toEqual([20]);
    expect(reply.unsavedNote).toMatch(/server has no record of saving/);
    expect(reply.notCovered).toBeDefined();
    expect(reply.tableOfContents.note).toBeDefined();
  });

  it("states the pull action at the top of the description and keeps courseId optional", async () => {
    const { client } = school([], {});
    const { meta } = tool(registerGetWhatsNew, client, config());
    expect(meta.description.startsWith("PULL what is new")).toBe(true);
    expect(meta.description).toMatch(/downloads nothing/);
    expect(meta.description).toMatch(/download_file/);
    expect(meta.inputSchema.safeParse({}).success).toBe(true);
    expect(meta.inputSchema.safeParse({ courseId: 7, moduleId: 2 }).success).toBe(true);
  });
});

describe("mark_course_files_saved description", () => {
  it("opens by saying it does not pull anything and names the tool that does", () => {
    const { meta } = tool(registerMarkCourseFilesSaved, {});
    expect(meta.description.startsWith("This does NOT pull or download anything")).toBe(true);
    expect(meta.description.slice(0, 160)).toMatch(/download_file/);
  });
});

describe("course-scoped manifest record errors", () => {
  it("flags only the affected course and preserves readable saved records", async () => {
    const root = path.join(state, "shared");
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "legacy.pdf"), "x");
    await fs.writeFile(path.join(root, "other.pdf"), "y");
    const manifestPath = path.join(root, MANIFEST_NAME);
    const legacy = { path: "legacy.pdf", bytes: 1, fileId: "legacy", size: "unknown", mtimeMs: null };
    const otherCourse = { 10: { path: "other.pdf", bytes: 1 }, note: null };
    await fs.writeFile(manifestPath, JSON.stringify({
      courses: { 42: { 10: null, 12: legacy, 13: { path: "unknown.pdf", bytes: "unknown" } }, 43: otherCourse },
    }));
    const { client } = school([enrolled(42, "First"), enrolled(43, "Second")], { 42: tocOf(10, 12, 13), 43: tocOf(10) });
    const get = tool(registerGetWhatsNew, client, config());
    const result = answer(await get.call({ syncFolder: root }));
    const [affected, independent] = result.courses;
    expect(result.complete).toBe(false);
    expect(affected).toMatchObject({ courseId: 42, complete: false, savedCount: 1, savedFileMissing: [] });
    expect(affected.unsaved.map((topic: any) => topic.topicId)).toEqual([10, 13]);
    expect(affected.stateUnreadable).toEqual([{ source: "manifest", where: root, reason: expect.stringMatching(/saved topic records/) }]);
    expect(affected.notice).toMatch(/may already be saved/);
    expect(independent).toMatchObject({ courseId: 43, complete: true, savedCount: 1, unsaved: [] });
    expect(independent.stateUnreadable).toBeUndefined();

    // Missing entries, ignored non-ID keys and legacy optional metadata are not malformed required records.
    await fs.writeFile(manifestPath, JSON.stringify({ courses: { 42: { 12: legacy, note: null }, 43: otherCourse } }));
    const repaired = answer(await get.call({ syncFolder: root }));
    expect(repaired.complete).toBe(true);
    expect(repaired.courses[0]).toMatchObject({ complete: true, savedCount: 1 });
    expect(repaired.courses[0].stateUnreadable).toBeUndefined();
    expect(repaired.courses[0].unsaved.map((topic: any) => topic.topicId)).toEqual([10, 13]);
  });

  it.each([["null", null], ["a list", []], ["text", "saved"]])("flags a course whose whole record is %s", async (_, record) => {
    const root = path.join(state, "whole");
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "other.pdf"), "y");
    await fs.writeFile(path.join(root, MANIFEST_NAME), JSON.stringify({ courses: { 42: record, 43: { 10: { path: "other.pdf", bytes: 1 } }, note: null } }));
    const { client } = school([enrolled(42, "First"), enrolled(43, "Second")], { 42: tocOf(10), 43: tocOf(10) });
    const [affected, independent] = answer(await tool(registerGetWhatsNew, client, config()).call({ syncFolder: root })).courses;
    expect(affected).toMatchObject({ courseId: 42, complete: false, stateUnreadable: [expect.objectContaining({ source: "manifest", where: root })] });
    expect(independent).toMatchObject({ courseId: 43, complete: true, savedCount: 1 });
  });

  it("keeps a damaged record, and the warning about it, when another file is saved", async () => {
    const root = path.join(state, "resaved");
    await fs.mkdir(root);
    const file = path.join(root, MANIFEST_NAME);
    const damaged = { 41: "saved", 42: { 10: null, 11: { path: "a.pdf", bytes: 1 } } };
    await fs.writeFile(file, JSON.stringify({ version: 1, courses: damaged }));
    const manifest = await SyncManifest.load(root);
    manifest.set(43, 20, { path: "b.pdf", bytes: 2 } as any);
    await manifest.save();
    expect(JSON.parse(await fs.readFile(file, "utf8")).courses).toEqual({ ...damaged, 43: { 20: { path: "b.pdf", bytes: 2 } } });
    expect((await SyncManifest.load(root)).damagedTopicIds(42)).toEqual(["10"]);

    // Saving the topic again replaces its damaged record, and the warning goes.
    manifest.set(42, 10, { path: "c.pdf", bytes: 3 } as any);
    await manifest.save();
    const repaired = await SyncManifest.load(root);
    expect([41, 42, 43].map((id) => repaired.damagedTopicIds(id))).toEqual([[undefined], [], []]);
    expect(repaired.entries(42).map(([id]) => id)).toEqual([10, 11]);
  });

  it.each([
    ["a whole course", { 42: "saved", 43: {} }],
    ["one topic", { 42: { 10: null }, 43: {} }],
    ["a topic without a path", { 42: { 10: { size: 5 } }, 43: {} }],
  ])("flags a saved-topic ledger with %s damaged, and keeps flagging it after another save", async (_, courses) => {
    const ledger = path.join(state, "saved-topics.json");
    await fs.writeFile(ledger, JSON.stringify({ version: 1, schools: { [ORIGIN]: { courses, syncRoots: {} } } }));
    const { client } = school([enrolled(42, "First"), enrolled(43, "Second")], { 42: tocOf(10), 43: tocOf(20) });
    const get = tool(registerGetWhatsNew, client, config());
    const mark = tool(registerMarkCourseFilesSaved, client);
    const flagged = { courseId: 42, complete: false, stateUnreadable: [expect.objectContaining({ source: "ledger", where: ledger })] };

    expect(answer(await get.call({})).courses).toMatchObject([flagged, { courseId: 43, complete: true }]);
    expect((await mark.call({ courseId: 42, allUnsaved: true })).isError).toBe(true);

    expect((await mark.call({ courseId: 43, topics: [{ topicId: 20 }] })).isError).toBeUndefined();
    expect(answer(await get.call({})).courses).toMatchObject([flagged, { courseId: 43, complete: true, savedCount: 1 }]);

    // Naming the topic replaces the damaged record.
    expect((await mark.call({ courseId: 42, topics: [{ topicId: 10 }] })).isError).toBeUndefined();
    expect(answer(await get.call({})).complete).toBe(true);
  });

  it("stops warning once the topic is marked, or when it has left the course", async () => {
    const root = path.join(state, "cleared");
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, MANIFEST_NAME), JSON.stringify({ courses: { 42: { 10: null, 99: null } } }));
    const { client } = school([enrolled(42, "First")], { 42: tocOf(10) });
    const get = tool(registerGetWhatsNew, client, config());
    expect(answer(await get.call({ syncFolder: root })).courses[0].stateUnreadable).toHaveLength(1);
    expect((await tool(registerMarkCourseFilesSaved, client).call({ courseId: 42, topics: [{ topicId: 10 }] })).isError).toBeUndefined();
    // 99 is not in the course any more, so nothing could ever clear a warning about it.
    expect(answer(await get.call({ syncFolder: root }))).toMatchObject({ complete: true, courses: [{ courseId: 42, savedCount: 1 }] });
  });

  it("refuses to mark everything from a partially unreadable remembered manifest", async () => {
    const root = path.join(state, "remembered");
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, MANIFEST_NAME), JSON.stringify({ courses: { 42: { 10: null } } }));
    const ledger = path.join(state, "saved-topics.json");
    const before = JSON.stringify({ version: 1, schools: { [ORIGIN]: { courses: {}, syncRoots: { 42: [root] } } } });
    await fs.writeFile(ledger, before);
    const { client } = school([enrolled(42, "First")], { 42: tocOf(10) });
    const reply = await tool(registerMarkCourseFilesSaved, client).call({ courseId: 42, allUnsaved: true });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/saved records could not be read/);
    expect(reply.content[0].text).toMatch(/nothing was marked/i);
    expect(await fs.readFile(ledger, "utf8")).toBe(before);
  });
});
