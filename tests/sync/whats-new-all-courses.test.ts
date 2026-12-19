import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { MANIFEST_NAME } from "../../src/sync/manifest.js";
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

describe("one shared sync manifest in an all-courses request", () => {
  const ids = [11, 7, 3, 8, 1, 95, 14, 2];
  const topicId = 10;
  const makeSchool = () => school(ids.map((id) => enrolled(id, `Course ${id}`)), Object.fromEntries(ids.map((id) => [id, tocOf(topicId)])));
  const project = (item: any) => ({
    id: item.courseId, complete: item.complete, saved: item.savedCount,
    unsaved: item.unsaved.map((topic: any) => topic.topicId),
    missing: item.savedFileMissing.map((topic: any) => topic.topicId),
    unreadable: item.stateUnreadable ?? [],
  });
  const fileFor = (id: number) => `course-${id}.pdf`;

  it("retains course attribution and observes edits on a later call, with one read per request", async () => {
    const syncFolder = path.join(state, "shared");
    await fs.mkdir(syncFolder);
    const manifest = path.join(syncFolder, MANIFEST_NAME);
    const saveFor = (id: number) => fs.writeFile(manifest, JSON.stringify({
      courses: { [id]: { [topicId]: { path: fileFor(id), bytes: 1 } } },
    }));
    await Promise.all(ids.slice(0, 2).map(id => fs.writeFile(path.join(syncFolder, fileFor(id)), "x")));
    await saveFor(ids[0]);
    const { client } = makeSchool();
    const get = tool(registerGetWhatsNew, client, config());
    const spy = vi.spyOn(fs, "readFile");
    const reads = () => spy.mock.calls.filter(([input]) => input === manifest).length;

    const first = answer(await get.call({ syncFolder }));
    expect(first).toMatchObject({ complete: true, courseCount: 8, unsavedTotal: 7 });
    expect(first.courses.map((item: any) => item.courseId)).toEqual(ids);
    expect(project(first.courses[0])).toMatchObject({ saved: 1, unsaved: [] });
    expect(project(first.courses[1])).toMatchObject({ saved: 0, unsaved: [topicId] });
    const firstReads = reads();
    spy.mockClear();
    const independent = await Promise.all(ids.map(async courseId => project(answer(await get.call({ courseId, syncFolder })))));
    expect(first.courses.map(project)).toEqual(independent);
    expect(reads()).toBe(8);
    spy.mockClear();

    await saveFor(ids[1]);
    const second = answer(await get.call({ syncFolder }));
    expect(second).toMatchObject({ complete: true, courseCount: 8, unsavedTotal: 7 });
    expect(project(second.courses[0])).toMatchObject({ saved: 0, unsaved: [topicId] });
    expect(project(second.courses[1])).toMatchObject({ saved: 1, unsaved: [] });
    expect([firstReads, reads()]).toEqual([1, 1]);
  });

  it("does not turn an unreadable shared manifest into absent files, and sees its repair", async () => {
    const syncFolder = path.join(state, "shared");
    await fs.mkdir(syncFolder);
    const manifest = path.join(syncFolder, MANIFEST_NAME);
    await fs.writeFile(manifest, "invalid json");
    const { client } = makeSchool();
    const get = tool(registerGetWhatsNew, client, config());
    const spy = vi.spyOn(fs, "readFile");
    const reads = () => spy.mock.calls.filter(([input]) => input === manifest).length;
    const broken = answer(await get.call({ syncFolder }));
    expect(broken.complete).toBe(false);
    expect(broken.courses.map(project)).toEqual(ids.map(id => ({
      id, complete: false, saved: 0, unsaved: [topicId], missing: [],
      unreadable: [{ source: "manifest", where: syncFolder, reason: "it is not valid JSON" }],
    })));
    const brokenReads = reads();
    spy.mockClear();
    await fs.writeFile(manifest, JSON.stringify({ courses: {} }));
    const repaired = answer(await get.call({ syncFolder }));
    expect(repaired).toMatchObject({ complete: true, courseCount: 8, unsavedTotal: 8 });
    expect(repaired.courses.every((item: any) => item.stateUnreadable === undefined)).toBe(true);
    expect([brokenReads, reads()]).toEqual([1, 1]);
  });

  it("does not take remembered records for an identical course and topic ID from another school", async () => {
    const courseId = ids[0];
    const rootA = path.join(state, "school-a");
    const rootB = path.join(state, "school-b");
    await fs.mkdir(rootA);
    await fs.mkdir(rootB);
    await fs.writeFile(path.join(rootA, fileFor(courseId)), "x");
    await fs.writeFile(path.join(rootA, MANIFEST_NAME), JSON.stringify({
      courses: { [courseId]: { [topicId]: { path: fileFor(courseId), bytes: 1 } } },
    }));
    await fs.writeFile(path.join(rootB, MANIFEST_NAME), JSON.stringify({ courses: {} }));
    const originB = "https://other.brightspace.test";
    await fs.writeFile(path.join(state, "saved-topics.json"), JSON.stringify({
      version: 1, schools: {
        [ORIGIN]: { courses: {}, syncRoots: { [courseId]: [rootA] } },
        [originB]: { courses: {}, syncRoots: { [courseId]: [rootB] } },
      },
    }));
    const a = tool(registerGetWhatsNew, makeSchool().client, config());
    const b = tool(registerGetWhatsNew, { ...makeSchool().client, origin: originB }, config());
    expect(project(answer(await a.call({})).courses[0])).toMatchObject({ id: courseId, complete: true, saved: 1, unsaved: [] });
    expect(project(answer(await b.call({})).courses[0])).toMatchObject({ id: courseId, complete: true, saved: 0, unsaved: [topicId] });
  });
});
