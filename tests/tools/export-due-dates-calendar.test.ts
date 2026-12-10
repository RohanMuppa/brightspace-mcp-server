import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerExportDueDatesCalendar } from "../../src/tools/export-due-dates-calendar.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { ApiError } from "../../src/api/errors.js";
import type { AppConfig } from "../../src/types/index.js";

const BASE = "https://brightspace.example.edu";
const NOW = new Date("2026-09-02T12:00:00.000Z");
const daysFromNow = (days: number): string => new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000).toISOString();

const COURSE_A = { Id: 101, Name: "CS 180", Code: "cs180" };
const COURSE_B = { Id: 202, Name: "MA 261", Code: "ma261" };

const config = { baseUrl: BASE, sessionDir: "/tmp/nope", tokenTtl: 3600, headless: true, courseFilter: { activeOnly: true } } as AppConfig;

const enrollments = (...courses: Array<typeof COURSE_A>) => ({
  Items: courses.map((c) => ({ OrgUnit: c, Access: { ClasslistRoleName: "Student", IsActive: true, LastAccessed: null } })),
});

const forbidden = () => Object.assign(new Error("Forbidden"), { status: 403 });
const notFound = () => Object.assign(new Error("Not found"), { status: 404 });
const serverError = () => Object.assign(new Error("Server error"), { status: 500 });

const folder = (id: number, name: string, days: number, extra: object = {}) =>
  ({ Id: id, Name: name, DueDate: daysFromNow(days), IsHidden: false, ...extra });
const quiz = (id: number, name: string, days: number) =>
  ({ QuizId: id, Name: name, StartDate: null, EndDate: null, DueDate: daysFromNow(days), IsActive: true });

/** One course's data, keyed the way Brightspace's routes are. */
interface CourseData {
  folders?: unknown;
  quizzes?: unknown;
  forums?: unknown;
  topics?: Record<number, unknown>;
  submissions?: Record<number, unknown>;
  attempts?: Record<number, unknown>;
}

let dir: string;
let requested: string[];

function setup(data: Record<number, CourseData>, options: { courses?: Array<typeof COURSE_A>; defaultFolder?: string } = {}) {
  requested = [];
  const respond = (path_: string): unknown => {
    if (path_.includes("/enrollments/")) return enrollments(...(options.courses ?? [COURSE_A]));
    const match = /\/le\/[\d.]+\/(\d+)(\/.*)$/.exec(path_);
    if (!match) throw new Error(`unexpected path ${path_}`);
    const course = data[Number(match[1])] ?? {};
    const rest = match[2];
    const resolve = (value: unknown, fallback: unknown): unknown => {
      if (value instanceof Error) throw value;
      return value === undefined ? fallback : value;
    };
    let m: RegExpExecArray | null;
    if ((m = /^\/dropbox\/folders\/(\d+)\/submissions\/mysubmissions\/$/.exec(rest))) {
      return resolve(course.submissions?.[Number(m[1])], []);
    }
    if (rest.startsWith("/dropbox/folders/")) return resolve(course.folders, []);
    if ((m = /^\/quizzes\/(\d+)\/attempts\/(?:\?bookmark=(\w+))?$/.exec(rest))) {
      const value = course.attempts?.[Number(m[1])];
      return resolve(typeof value === "function" ? value(m[2]) : value, { Objects: [] });
    }
    if (rest.startsWith("/quizzes/")) return resolve(course.quizzes, { Objects: [] });
    if ((m = /^\/discussions\/forums\/(\d+)\/topics\/$/.exec(rest))) return resolve(course.topics?.[Number(m[1])], []);
    if (rest.startsWith("/discussions/forums/")) return resolve(course.forums, []);
    throw new Error(`unexpected path ${path_}`);
  };
  const apiClient = {
    lp: (p: string) => `/d2l/api/lp/1.0${p}`,
    le: (orgUnitId: number, p: string) => `/d2l/api/le/1.0/${orgUnitId}${p}`,
    leGlobal: (p: string) => `/d2l/api/le/1.0${p}`,
    get: vi.fn(async (p: string) => {
      requested.push(p);
      return respond(p);
    }),
  };
  let handler: (args: unknown) => Promise<any>;
  let registered: any;
  const server = {
    registerTool: (_name: string, meta: unknown, fn: (args: unknown) => Promise<any>) => {
      registered = meta;
      handler = fn;
    },
  };
  registerExportDueDatesCalendar(server as any, apiClient as any, config, {
    defaultFolder: options.defaultFolder ?? path.join(dir, "default-folder"),
  });
  return { call: (args: unknown = {}) => handler!({ downloadPath: dir, ...(args as object) }), callRaw: (args: unknown) => handler!(args), apiClient, meta: registered };
}

const body = (result: any): any => JSON.parse(result.content[0].text);
const text = (result: any): string => result.content.map((c: any) => c.text).join("\n");
const unfold = (ics: string): string[] => ics.replace(/\r\n[ \t]/g, "").split("\r\n").filter(Boolean);
const events = (ics: string): string[][] => {
  const lines = unfold(ics);
  const found: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") current = [];
    else if (line === "END:VEVENT") { found.push(current!); current = null; }
    else current?.push(line);
  }
  return found;
};
const read = (p: string) => fs.readFile(p, "utf8");

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "ics-export-"));
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
});

describe("export_due_dates_calendar: what is exported", () => {
  it("writes one event per unfinished assignment, quiz and discussion, with course, due time and a link", async () => {
    const { call } = setup({
      101: {
        folders: [folder(9, "Homework 1", 3)],
        quizzes: { Objects: [quiz(4, "Quiz 2", 2)] },
        forums: [{ ForumId: 1, Name: "Forum", IsHidden: false }],
        topics: { 1: [{ TopicId: 6, Name: "Week 1 post", DueDate: daysFromNow(4), IsHidden: false }] },
      },
    });

    const result = await call({ daysAhead: 7 });
    expect(result.isError).toBeUndefined();
    const answer = body(result);
    expect(answer).toMatchObject({ exported: true, eventCount: 3, complete: true });
    expect(answer.path).toBe(path.join(dir, "brightspace-due-dates.ics"));

    const ics = await read(answer.path);
    const found = events(ics);
    expect(found).toHaveLength(3);
    const uids = found.map((lines) => lines.find((l) => l.startsWith("UID:")));
    expect(uids).toEqual([
      "UID:quiz-101-4@brightspace.example.edu",
      "UID:assignment-101-9@brightspace.example.edu",
      "UID:discussion-101-6@brightspace.example.edu",
    ]);
    const assignment = found[1];
    expect(assignment).toContain("SUMMARY:Homework 1 (CS 180)");
    expect(assignment).toContain(`DTSTART:${daysFromNow(3).replace(/[-:]|\.\d{3}/g, "")}`);
    expect(assignment.find((l) => l.startsWith("URL:"))).toContain("folder_submit_files.d2l?db=9");
    expect(assignment.find((l) => l.startsWith("DESCRIPTION:"))).toMatch(/CS 180/);
    expect(assignment.find((l) => l.startsWith("DESCRIPTION:"))).toMatch(/Brightspace/);
    expect(ics).toContain("X-BRIGHTSPACE-COMPLETE:TRUE");
  });

  it("does not read the calendar or write calendar events of type event", async () => {
    const { call } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    await call({ daysAhead: 7 });
    expect(requested.some((p) => p.includes("calendar"))).toBe(false);
  });

  it("skips an assignment that was submitted and a quiz that has a completed attempt", async () => {
    const { call } = setup({
      101: {
        folders: [folder(9, "Done homework", 3), folder(10, "Open homework", 3)],
        submissions: { 9: [{ Id: 1, SubmissionDate: daysFromNow(-1), Files: [] }], 10: [] },
        quizzes: { Objects: [quiz(4, "Done quiz", 2), quiz(5, "Open quiz", 2), quiz(6, "Started quiz", 2)] },
        attempts: {
          4: { Objects: [{ AttemptId: 1, AttemptNumber: 1, Score: 9, IsCompleted: true, CompletedDate: daysFromNow(-1) }] },
          5: notFound(),
          6: { Objects: [{ AttemptId: 2, AttemptNumber: 1, Score: null, IsCompleted: false, CompletedDate: null }] },
        },
      },
    });

    const answer = body(await call({ daysAhead: 7 }));
    expect(answer.eventCount).toBe(3);
    expect(answer.items.map((i: any) => i.title).sort()).toEqual(["Open homework", "Open quiz", "Started quiz"]);
    expect(answer.skippedAlreadyDone.map((i: any) => i.title).sort()).toEqual(["Done homework", "Done quiz"]);
    const ics = await read(answer.path);
    expect(ics).not.toContain("Done homework");
    expect(ics).not.toContain("Done quiz");
    expect(answer.complete).toBe(true);
  });

  it("keeps an item whose submission state could not be read, and says so", async () => {
    const { call } = setup({
      101: {
        folders: [folder(9, "Unreadable homework", 3)],
        submissions: { 9: forbidden() },
        quizzes: { Objects: [quiz(4, "Unreadable quiz", 2)] },
        attempts: { 4: forbidden() },
      },
    });

    const result = await call({ daysAhead: 7 });
    const answer = body(result);
    expect(answer.eventCount).toBe(2);
    expect(answer.statusUnknown.map((i: any) => i.title).sort()).toEqual(["Unreadable homework", "Unreadable quiz"]);
    expect(text(result)).toMatch(/could not tell whether/i);
    expect(await read(answer.path)).toContain("SUMMARY:Unreadable homework (CS 180)");
  });

  it("stops asking for a course's quiz attempts once the first answer is 403", async () => {
    const { call } = setup({
      101: {
        quizzes: { Objects: [quiz(4, "Quiz A", 2), quiz(5, "Quiz B", 3), quiz(6, "Quiz C", 4)] },
        attempts: { 4: forbidden(), 5: forbidden(), 6: forbidden() },
      },
    });
    const answer = body(await call({ daysAhead: 7 }));
    expect(answer.eventCount).toBe(3);
    expect(answer.statusUnknown).toHaveLength(3);
    expect(requested.filter((p) => p.includes("/attempts/"))).toHaveLength(1);
  });

  it("never skips a discussion topic, and says it did not check them", async () => {
    const { call } = setup({
      101: {
        forums: [{ ForumId: 1, Name: "Forum", IsHidden: false }],
        topics: { 1: [{ TopicId: 6, Name: "Week 1 post", DueDate: daysFromNow(4), IsHidden: false }] },
      },
    });
    const result = await call({ daysAhead: 7 });
    const answer = body(result);
    expect(answer.eventCount).toBe(1);
    expect(answer.discussionsNotChecked).toBe(1);
    expect(answer.items[0].done).toBe("notChecked");
    expect(answer.statusUnknown).toEqual([]);
    expect(requested.some((p) => p.includes("/posts/"))).toBe(false);
    expect(text(result)).toMatch(/discussion/i);
  });

  it("limits to one course and the window, and names the file after the course", async () => {
    const { call } = setup(
      {
        101: { folders: [folder(9, "A near", 3), folder(10, "A far", 20)] },
        202: { folders: [folder(20, "B near", 3)] },
      },
      { courses: [COURSE_A, COURSE_B] }
    );

    const all = body(await call({ daysAhead: 7 }));
    expect(all.items.map((i: any) => i.title).sort()).toEqual(["A near", "B near"]);

    const one = body(await call({ daysAhead: 30, courseId: 101 }));
    expect(one.items.map((i: any) => i.title).sort()).toEqual(["A far", "A near"]);
    expect(path.basename(one.path)).toBe("brightspace-due-dates-course-101.ics");
  });

  it("skips what is already past, hidden, or undated", async () => {
    const { call } = setup({
      101: {
        folders: [
          folder(1, "Past", -2),
          folder(2, "Hidden", 2, { IsHidden: true }),
          { Id: 3, Name: "Undated", DueDate: null, IsHidden: false },
          folder(4, "Soon", 1),
        ],
      },
    });
    expect(body(await call({ daysAhead: 7 })).items.map((i: any) => i.title)).toEqual(["Soon"]);
  });
});

describe("export_due_dates_calendar: the file", () => {
  it("adds a reminder before each deadline when reminderMinutesBefore is given, and none otherwise", async () => {
    const { call } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    const plain = body(await call({ daysAhead: 7 }));
    expect(await read(plain.path)).not.toContain("VALARM");
    expect(plain.reminderMinutesBefore).toBeNull();

    const withReminder = body(await call({ daysAhead: 7, reminderMinutesBefore: 60 }));
    const ics = await read(withReminder.path);
    expect(unfold(ics)).toContain("TRIGGER:-PT60M");
    expect(withReminder.reminderMinutesBefore).toBe(60);
  });

  it("gives an item the same UID on every export, so a re-import updates it", async () => {
    const { call } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    const first = await read(body(await call({ daysAhead: 7 })).path);
    vi.setSystemTime(new Date(NOW.getTime() + 3_600_000));
    const second = await read(body(await call({ daysAhead: 7 })).path);
    const uid = (ics: string) => unfold(ics).find((l) => l.startsWith("UID:"));
    expect(uid(first)).toBe("UID:assignment-101-9@brightspace.example.edu");
    expect(uid(second)).toBe(uid(first));
  });

  it("replaces its own earlier export in place, and never overwrites someone else's file", async () => {
    const { call } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    const first = body(await call({ daysAhead: 7 }));
    const again = body(await call({ daysAhead: 7 }));
    expect(again.path).toBe(first.path);

    await fs.writeFile(first.path, "BEGIN:VCALENDAR\r\nPRODID:-//someone else//EN\r\nEND:VCALENDAR\r\n");
    const aside = body(await call({ daysAhead: 7 }));
    expect(aside.path).toBe(path.join(dir, "brightspace-due-dates(1).ics"));
    expect(await read(first.path)).toContain("someone else");
    expect(await read(aside.path)).toContain("Homework 1");
  });

  it("creates the default folder only when no downloadPath is given", async () => {
    const defaultFolder = path.join(dir, "made", "Brightspace");
    const { callRaw } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } }, { defaultFolder });
    const answer = body(await callRaw({ daysAhead: 7 }));
    expect(answer.folder).toBe(defaultFolder);
    expect(await read(answer.path)).toContain("Homework 1");
  });
});

describe("export_due_dates_calendar: where it may write", () => {
  it("refuses a protected folder and writes nothing", async () => {
    const { callRaw } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    const result = await callRaw({ downloadPath: os.homedir(), daysAhead: 7 });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/home (folder|directory)/i);
    expect(text(result)).toMatch(/D2L_DOWNLOAD_ROOTS/);
    await expect(fs.access(path.join(os.homedir(), "brightspace-due-dates.ics"))).rejects.toThrow();
  });

  it("refuses a hidden folder", async () => {
    const hidden = path.join(dir, ".secrets");
    await fs.mkdir(hidden);
    const { callRaw } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    const result = await callRaw({ downloadPath: hidden, daysAhead: 7 });
    expect(result.isError).toBe(true);
    expect(await fs.readdir(hidden)).toEqual([]);
  });

  it("refuses a relative path, a missing folder and a file, without creating anything", async () => {
    const { callRaw } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    expect((await callRaw({ downloadPath: "relative/dir", daysAhead: 7 })).isError).toBe(true);
    const missing = path.join(dir, "missing");
    const gone = await callRaw({ downloadPath: missing, daysAhead: 7 });
    expect(gone.isError).toBe(true);
    await expect(fs.access(missing)).rejects.toThrow();
    const file = path.join(dir, "a-file");
    await fs.writeFile(file, "x");
    expect((await callRaw({ downloadPath: file, daysAhead: 7 })).isError).toBe(true);
  });

  it("checks the folder before it reads anything from Brightspace", async () => {
    const { callRaw, apiClient } = setup({});
    await callRaw({ downloadPath: os.homedir(), daysAhead: 7 });
    expect(apiClient.get).not.toHaveBeenCalled();
  });
});

describe("export_due_dates_calendar: what could not be read", () => {
  it("says so and writes a separate partial file when one source of a course failed", async () => {
    const { call } = setup({
      101: { folders: [folder(9, "Homework 1", 3)], quizzes: serverError() },
    });
    const result = await call({ daysAhead: 7 });
    const answer = body(result);
    expect(answer.complete).toBe(false);
    expect(answer.eventCount).toBe(1);
    expect(path.basename(answer.path)).toBe("brightspace-due-dates-partial.ics");
    expect(answer.unreadCourses).toEqual([{ courseId: 101, sources: ["quizzes"] }]);
    expect(text(result)).toMatch(/not complete|partial/i);
    expect(text(result)).toMatch(/101 \(quizzes\)/);
    expect(await read(answer.path)).toContain("X-BRIGHTSPACE-COMPLETE:FALSE");
  });

  it("does not replace a complete export with a partial one", async () => {
    const complete = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    const first = body(await complete.call({ daysAhead: 7 }));
    const partial = setup({ 101: { folders: [folder(9, "Homework 1", 3)], quizzes: serverError() } });
    const second = body(await partial.call({ daysAhead: 7 }));
    expect(second.path).not.toBe(first.path);
    expect(await read(first.path)).toContain("X-BRIGHTSPACE-COMPLETE:TRUE");
  });

  it("treats a 403 on a source as nothing missed, like get_upcoming_due_dates", async () => {
    const { call } = setup({ 101: { folders: [folder(9, "Homework 1", 3)], quizzes: forbidden() } });
    expect(body(await call({ daysAhead: 7 })).complete).toBe(true);
  });

  it("writes no file when nothing could be read, and does not call it empty", async () => {
    const { call } = setup({ 101: { folders: serverError(), quizzes: serverError(), forums: serverError() } });
    const result = await call({ daysAhead: 7 });
    const answer = body(result);
    expect(answer).toMatchObject({ exported: false, eventCount: 0, complete: false });
    expect(text(result)).toMatch(/could not be read/i);
    expect(text(result)).toMatch(/not .*nothing due|do not tell/i);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("writes no file and says there is nothing due only when every course was read", async () => {
    const { call } = setup({ 101: {} });
    const result = await call({ daysAhead: 7 });
    const answer = body(result);
    expect(answer).toMatchObject({ exported: false, eventCount: 0, complete: true });
    expect(text(result)).toMatch(/nothing unfinished is due/i);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("reports a sign-in still in progress instead of an empty calendar", async () => {
    const pending = new AuthProcessError("mfaPending", "MFA approval pending");
    const { call } = setup({ 101: { folders: pending, quizzes: pending, forums: pending } });
    const result = await call({ daysAhead: 7 });
    const answer = body(result);
    expect(answer).toMatchObject({ exported: false, authPending: true, complete: false });
    expect(answer.unavailableCourseIds).toEqual([101]);
    expect(text(result)).toMatch(/sign-in/i);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("keeps one course's events when another course's sign-in is pending, and marks the file partial", async () => {
    const pending = new AuthProcessError("mfaPending", "MFA approval pending");
    const { call } = setup(
      {
        101: { folders: [folder(9, "Homework 1", 3)] },
        202: { folders: pending, quizzes: pending, forums: pending },
      },
      { courses: [COURSE_A, COURSE_B] }
    );
    const answer = body(await call({ daysAhead: 7 }));
    expect(answer).toMatchObject({ exported: true, complete: false, eventCount: 1 });
    expect(answer.unavailableCourseIds).toEqual([202]);
  });

  it("calls the calendar incomplete when course settings hid courses", async () => {
    const hiddenConfig = { ...config, courseFilter: { activeOnly: true, excludeCourseIds: [202] } } as AppConfig;
    requested = [];
    const apiClient = {
      lp: (p: string) => `/d2l/api/lp/1.0${p}`,
      le: (id: number, p: string) => `/d2l/api/le/1.0/${id}${p}`,
      leGlobal: (p: string) => p,
      get: vi.fn(async (p: string) => {
        if (p.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
        if (p.includes("/dropbox/folders/") && !p.includes("mysubmissions")) return [folder(9, "Homework 1", 3)];
        if (p.includes("mysubmissions")) return [];
        return { Objects: [] };
      }),
    };
    let handler: any;
    registerExportDueDatesCalendar({ registerTool: (_n: string, _m: unknown, fn: any) => { handler = fn; } } as any, apiClient as any, hiddenConfig, { defaultFolder: dir });
    const result = await handler({ downloadPath: dir, daysAhead: 7 });
    const answer = body(result);
    expect(answer.hiddenCourseIds).toEqual([202]);
    expect(answer.complete).toBe(false);
    expect(path.basename(answer.path)).toBe("brightspace-due-dates-partial.ics");
    expect(unfold(await read(answer.path))).toContain("X-WR-CALNAME:Brightspace due dates (incomplete)");
    expect(text(result)).toMatch(/hidden by this server's course settings/);
  });
});

describe("export_due_dates_calendar: the tool itself", () => {
  it("is not read-only, not destructive and says it writes a local file", () => {
    const { meta } = setup({});
    expect(meta.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(meta.description).toMatch(/never changes anything in Brightspace/i);
    expect(meta.description).toMatch(/\.ics/);
    expect(meta.description).toMatch(/discussion/i);
  });

  it("only ever asks Brightspace to read", async () => {
    const { call, apiClient } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    await call({ daysAhead: 7 });
    expect(Object.keys(apiClient).sort()).toEqual(["get", "le", "leGlobal", "lp"]);
  });

  it("rejects a reminder that is negative or a window past a year", async () => {
    const { call } = setup({});
    await expect(call({ reminderMinutesBefore: -1 })).resolves.toMatchObject({ isError: true });
    await expect(call({ daysAhead: 400 })).resolves.toMatchObject({ isError: true });
  });
});

const nothingDueClaim = /nothing unfinished is due/i;
const doNotClaim = /do not tell the student they have nothing due/i;

describe("export_due_dates_calendar: submission shapes", () => {
  it("keeps an assignment whose entry has no submissions in it", async () => {
    const entity = { EntityId: 5, EntityType: "User" };
    const { call } = setup({
      101: {
        folders: [folder(9, "Null list", 3), folder(10, "No list", 3), folder(11, "Nested submission", 3), folder(12, "Empty list", 3)],
        submissions: {
          9: [{ Entity: entity, Status: 0, Feedback: null, Submissions: null }],
          10: [{ Entity: entity, Status: 3, Feedback: { Score: 0, Feedback: null } }],
          11: [{ Entity: entity, Status: 1, Submissions: [{ Id: 1, SubmissionDate: daysFromNow(-1), Files: [] }] }],
          12: [{ Entity: entity, Status: 0, Submissions: [] }],
        },
      },
    });
    const answer = body(await call({ daysAhead: 7 }));
    expect(answer.items.map((i: any) => [i.title, i.done])).toEqual([
      ["Null list", "unknown"],
      ["No list", "unknown"],
      ["Empty list", "notDone"],
    ]);
    expect(answer.skippedAlreadyDone.map((i: any) => i.title)).toEqual(["Nested submission"]);
  });
});

describe("export_due_dates_calendar: never complete when something was left unread", () => {
  it("does not say nothing is due when course settings hid courses", async () => {
    const hiddenConfig = { ...config, courseFilter: { activeOnly: true, excludeCourseIds: [202] } } as AppConfig;
    const apiClient = {
      lp: (p: string) => `/d2l/api/lp/1.0${p}`,
      le: (id: number, p: string) => `/d2l/api/le/1.0/${id}${p}`,
      leGlobal: (p: string) => p,
      get: vi.fn(async (p: string) => (p.includes("/enrollments/") ? enrollments(COURSE_A, COURSE_B) : [])),
    };
    let handler: any;
    registerExportDueDatesCalendar({ registerTool: (_n: string, _m: unknown, fn: any) => { handler = fn; } } as any, apiClient as any, hiddenConfig, { defaultFolder: dir });
    const result = await handler({ downloadPath: dir, daysAhead: 7 });
    expect(body(result)).toMatchObject({ exported: false, complete: false, hiddenCourseIds: [202] });
    expect(text(result)).not.toMatch(nothingDueClaim);
    expect(result.content[1].text).toMatch(/^No file was written/);
    expect(text(result)).toMatch(doNotClaim);
  });

  it.each([
    ["every enrolled course", {}],
    ["the course asked for", { courseId: 101 }],
  ])("reports a course that refused every source (403): %s", async (_what, args) => {
    const { call } = setup({ 101: { folders: forbidden(), quizzes: forbidden(), forums: forbidden() } });
    const result = await call({ daysAhead: 7, ...args });
    expect(body(result)).toMatchObject({ exported: false, complete: false, refusedCourseIds: [101] });
    expect(text(result)).not.toMatch(nothingDueClaim);
    expect(text(result)).toMatch(doNotClaim);
    expect(text(result)).toMatch(/101/);
  });

  it("does not say nothing is due for a course id that cannot be read", async () => {
    const gone = () => notFound();
    const { call } = setup({ 999: { folders: gone(), quizzes: gone(), forums: gone() } });
    const result = await call({ daysAhead: 7, courseId: 999 });
    expect(body(result)).toMatchObject({ exported: false, complete: false });
    expect(text(result)).not.toMatch(nothingDueClaim);
    expect(text(result)).toMatch(doNotClaim);
  });

  it("reports due dates it could not parse instead of dropping them quietly", async () => {
    const { call } = setup({
      101: {
        folders: [{ Id: 1, Name: "Bad assignment", DueDate: "soon", IsHidden: false }, folder(2, "Good", 2)],
        quizzes: { Objects: [{ ...quiz(3, "Bad quiz", 1), DueDate: "13/45/2026" }] },
        forums: [{ ForumId: 1, Name: "F", IsHidden: false }],
        topics: { 1: [{ TopicId: 4, Name: "Bad topic", DueDate: "later", IsHidden: false }] },
      },
    });
    const result = await call({ daysAhead: 7 });
    const answer = body(result);
    expect(answer).toMatchObject({ exported: true, complete: false, eventCount: 1 });
    expect(answer.unreadableDueDates.map((i: any) => i.title).sort()).toEqual(["Bad assignment", "Bad quiz", "Bad topic"]);
    expect(text(result)).toMatch(/Bad quiz/);
    expect(path.basename(answer.path)).toBe("brightspace-due-dates-partial.ics");
    expect(unfold(await read(answer.path))).toContain("X-WR-CALNAME:Brightspace due dates (incomplete)");
  });

  it("names a complete calendar without the incomplete mark", async () => {
    const { call } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    expect(unfold(await read(body(await call({ daysAhead: 7 })).path))).toContain("X-WR-CALNAME:Brightspace due dates");
  });
});

describe("export_due_dates_calendar: one event per item", () => {
  it("writes an item listed twice once, at its earliest date", async () => {
    const { call } = setup({ 101: { quizzes: { Objects: [quiz(4, "Quiz", 5), quiz(4, "Quiz", 2)] } } });
    const answer = body(await call({ daysAhead: 7 }));
    expect(answer.eventCount).toBe(1);
    expect(answer.items[0].dueDate).toBe(daysFromNow(2));
    expect(events(await read(answer.path))).toHaveLength(1);
  });
});

describe("export_due_dates_calendar: quiz attempts", () => {
  const attempt = (IsCompleted: boolean) => ({ AttemptId: 1, AttemptNumber: 1, IsCompleted });

  it("finds a completed attempt on a later page", async () => {
    const { call } = setup({
      101: {
        quizzes: { Objects: [quiz(4, "Paged quiz", 2)] },
        attempts: { 4: (bookmark?: string) => (bookmark ? { Objects: [attempt(true)], Next: null } : { Objects: [attempt(false)], Next: "p2" }) },
      },
    });
    const answer = body(await call({ daysAhead: 7 }));
    expect(answer.skippedAlreadyDone.map((i: any) => i.title)).toEqual(["Paged quiz"]);
  });

  it.each([
    ["a later page fails", (bookmark?: string) => (bookmark ? serverError() : { Objects: [attempt(false)], Next: "p2" })],
    ["a later page is gone", (bookmark?: string) => (bookmark ? notFound() : { Objects: [attempt(false)], Next: "p2" })],
    ["the answer has an unreadable shape", () => ({ Message: "something else" })],
    ["the answer is empty text", () => ""],
  ])("keeps a quiz as unknown when %s", async (_what, respond) => {
    const { call } = setup({ 101: { quizzes: { Objects: [quiz(4, "Quiz", 2)] }, attempts: { 4: respond } } });
    expect(body(await call({ daysAhead: 7 })).items.map((i: any) => i.done)).toEqual(["unknown"]);
  });
});

describe("export_due_dates_calendar: sign-in lost while checking what is done", () => {
  const pending = () => new AuthProcessError("mfaPending", "MFA approval pending");
  const unauthorized = () => new ApiError(401, "/x", "Unauthorized");

  it.each([
    ["submissions, sign-in pending", { folders: [folder(9, "Homework", 3)], submissions: { 9: pending() } }],
    ["submissions, 401", { folders: [folder(9, "Homework", 3)], submissions: { 9: unauthorized() } }],
    ["quiz attempts, sign-in pending", { quizzes: { Objects: [quiz(4, "Quiz", 3)] }, attempts: { 4: pending() } }],
    ["quiz attempts, 401", { quizzes: { Objects: [quiz(4, "Quiz", 3)] }, attempts: { 4: unauthorized() } }],
  ])("says so and keeps the item: %s", async (_what, data) => {
    const { call } = setup({ 101: data });
    const result = await call({ daysAhead: 7 });
    const answer = body(result);
    expect(answer).toMatchObject({ exported: true, eventCount: 1, authPending: true, complete: false, unavailableCourseIds: [101] });
    expect(text(result)).toMatch(/sign-in/i);
    expect(text(result)).toMatch(/call export_due_dates_calendar again/i);
  });
});

describe("export_due_dates_calendar: someone else's file with the same name", () => {
  it("keeps replacing its own numbered file instead of adding one per run", async () => {
    const foreign = path.join(dir, "brightspace-due-dates.ics");
    await fs.writeFile(foreign, "BEGIN:VCALENDAR\r\nPRODID:-//someone else//EN\r\nEND:VCALENDAR\r\n");
    const { call } = setup({ 101: { folders: [folder(9, "Homework 1", 3)] } });
    const paths: string[] = [];
    for (let run = 0; run < 3; run++) paths.push(body(await call({ daysAhead: 7 })).path);
    expect(new Set(paths)).toEqual(new Set([path.join(dir, "brightspace-due-dates(1).ics")]));
    expect((await fs.readdir(dir)).sort()).toEqual(["brightspace-due-dates(1).ics", "brightspace-due-dates.ics"]);
    expect(await read(foreign)).toContain("someone else");
  });
});
