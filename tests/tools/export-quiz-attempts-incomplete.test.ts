import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerExportDueDatesCalendar } from "../../src/tools/export-due-dates-calendar.js";
import { dueQuiz } from "./calendar-fixtures.js";
import { BASE, COURSE_A, NOW, captureTool, daysFromNow, enrollments, withFilter } from "./course-tool-fixtures.js";
import { le, lp } from "./tool-fixtures.js";

vi.mock("../../src/utils/update-checker.js", () => ({ getUpdateNotice: vi.fn(() => null) }));

const enrollment = lp("/enrollments/myenrollments/?orgUnitTypeId=3&isActive=true");
const folders = le(101, "/dropbox/folders/");
const quizzes = le(101, "/quizzes/");
const forums = le(101, "/discussions/forums/");
const attempts = le(101, "/quizzes/4/attempts/");
const attemptPath = (page: number) => page === 1 ? attempts : attempts + "?bookmark=p" + page;
const item = {
  type: "quiz", courseId: 101, courseName: COURSE_A.Name, title: "Fixture quiz",
  dueDate: daysFromNow(2), url: BASE + "/d2l/lms/quizzing/user/quiz_summary.d2l?qi=4&ou=101",
};
const maybeFinished = " The server could not tell whether 1 item(s) are already done, so they are in the calendar (listed in statusUnknown). Say that they may be finished already.";
const globalFetch = vi.fn(async () => { throw new Error("Unexpected fixture network request"); });
let dir: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  globalFetch.mockClear();
  vi.stubGlobal("fetch", globalFetch);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "quiz-attempt-pages-"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
});

async function run(pageCount: 2 | 200, incomplete: boolean, completed = false) {
  const get = vi.fn(async (request: string, _options?: { ttl?: number }) => {
    if (request === enrollment) return enrollments(COURSE_A);
    if (request === folders || request === forums) return [];
    if (request === quizzes) return { Objects: [dueQuiz(4, item.title, 2)], Next: null };
    const page = request === attempts ? 1 : Number(request.slice((attempts + "?bookmark=p").length));
    if (!Number.isInteger(page) || page < 1 || page > pageCount || request !== attemptPath(page)) {
      throw new Error("Unexpected fixture request");
    }
    const next = page < pageCount ? "p" + (page + 1)
      : incomplete ? "p" + (pageCount === 2 ? 2 : pageCount + 1) : null;
    return { Objects: [{ AttemptId: page, AttemptNumber: page, IsCompleted: completed && page === pageCount }], Next: next };
  });
  const { call } = captureTool(server => registerExportDueDatesCalendar(server,
    { get, le, lp } as any, withFilter()));
  const result = await call({ daysAhead: 7, courseId: 101, downloadPath: dir });
  expect(result.isError).toBeUndefined();
  expect(result.content).toHaveLength(2);
  expect(get.mock.calls).toStrictEqual([
    [enrollment, { ttl: 3_600_000 }],
    [folders, { ttl: 600_000 }],
    [quizzes, { ttl: 600_000 }],
    [forums, { ttl: 600_000 }],
    ...Array.from({ length: pageCount }, (_, index) => [attemptPath(index + 1)]),
  ]);
  expect(globalFetch).not.toHaveBeenCalled();
  return { answer: JSON.parse(result.content[0].text), notice: result.content[1].text };
}

async function compareIncomplete(pageCount: 2 | 200): Promise<string> {
  const fileName = "brightspace-due-dates-course-101.ics";
  const target = path.join(dir, fileName);
  const window = { from: NOW.toISOString(), to: daysFromNow(7), daysAhead: 7 };
  const terminal = await run(pageCount, false);
  const expected = {
    exported: true, complete: true, eventCount: 1, window, courseId: 101,
    reminderMinutesBefore: null, items: [{ ...item, done: "notDone" }],
    skippedAlreadyDone: [], statusUnknown: [], discussionsNotChecked: 0,
    path: target, folder: dir, fileName,
  };
  const notice = "Saved 1 deadline(s) to " + target + ". Opening or importing the file adds them to a calendar app; importing a newer export again updates them.";
  expect(terminal.answer).toStrictEqual(expected);
  expect(terminal.notice).toBe(notice);
  const bytes = await fs.readFile(target);
  expect(bytes.toString("utf8")).toContain("UID:quiz-101-4@brightspace.example.edu\r\n");
  expect(bytes.toString("utf8")).toContain("X-BRIGHTSPACE-COMPLETE:TRUE\r\n");

  const partial = await run(pageCount, true);
  const unknown = partial.answer.statusUnknown.length > 0;
  expect(partial.answer.statusUnknown).toStrictEqual(unknown ? [item] : []);
  expect({ ...partial.answer, items: partial.answer.items.map((entry: any) => ({ ...entry, done: "notDone" })), statusUnknown: [] }).toStrictEqual(expected);
  expect(partial.notice).toBe(notice + (unknown ? maybeFinished : ""));
  expect(await fs.readFile(target)).toEqual(bytes);
  expect(await fs.readdir(dir)).toStrictEqual([fileName]);
  return [partial.answer.items[0].done, partial.answer.statusUnknown.length, partial.notice.endsWith(maybeFinished) ? 1 : 0].join("/");
}

it("keeps a quiz with no witnessed completion as unknown after a repeated attempt bookmark", async () => {
  const observed = await compareIncomplete(2);
  expect(observed).toBe("unknown/1/1");
});

it("keeps a quiz with no witnessed completion as unknown at the attempt page ceiling", async () => {
  const observed = await compareIncomplete(200);
  expect(observed).toBe("unknown/1/1");
});

it("still skips a quiz with a witnessed completion before a repeated bookmark or the page ceiling", async () => {
  for (const pageCount of [2, 200] as const) {
    const actual = await run(pageCount, true, true);
    expect(actual.answer).toStrictEqual({
      exported: false, complete: true, eventCount: 0,
      window: { from: NOW.toISOString(), to: daysFromNow(7), daysAhead: 7 },
      courseId: 101, reminderMinutesBefore: null, items: [],
      skippedAlreadyDone: [item], statusUnknown: [], discussionsNotChecked: 0,
    });
    expect(actual.notice).toBe("Nothing unfinished is due in the next 7 day(s) in course 101, so no file was written (1 item(s) are already done).");
    expect(await fs.readdir(dir)).toStrictEqual([]);
  }
});
