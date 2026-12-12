import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { registerGetUpcomingDueDates } from "../../src/tools/get-upcoming-due-dates.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * Regression tests for issue #18: get_upcoming_due_dates used the D2L calendar
 * feed, which emits a separate "availability starts" event for quizzes. A quiz
 * whose window opened today but was due in five days was reported as due today.
 * The tool now reads DueDate straight off dropbox folders and quizzes.
 */

const BASE = "https://brightspace.example.edu";
const NOW = new Date("2026-09-02T12:00:00.000Z");

const daysFromNow = (days: number): string =>
  new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000).toISOString();

const COURSE_A = { Id: 101, Name: "CS 180", Code: "cs180" };
const COURSE_B = { Id: 202, Name: "MA 261", Code: "ma261" };

function makeConfig(): AppConfig {
  return {
    baseUrl: BASE,
    sessionDir: "/tmp/nope",
    tokenTtl: 3600,
    headless: true,
    courseFilter: { activeOnly: true },
  } as AppConfig;
}

type Responder = (path: string) => unknown;

/** Captures the registered handler; `respond` maps a request path to its payload. */
function setup(respond: Responder, config: AppConfig = makeConfig()) {
  const requested: string[] = [];
  const apiClient = {
    lp: (p: string) => `/d2l/api/lp/1.0${p}`,
    le: (orgUnitId: number, p: string) => `/d2l/api/le/1.0/${orgUnitId}${p}`,
    leGlobal: (p: string) => `/d2l/api/le/1.0${p}`,
    get: vi.fn(async (path: string) => {
      requested.push(path);
      return respond(path);
    }),
  };

  let handler: (args: unknown) => Promise<any>;
  const server = {
    registerTool: (_name: string, _meta: unknown, fn: (args: unknown) => Promise<any>) => {
      handler = fn;
    },
  };

  registerGetUpcomingDueDates(server as any, apiClient as any, config);
  return { call: (args: unknown) => handler!(args), requested };
}

const enrollments = (...courses: Array<typeof COURSE_A>) => ({
  Items: courses.map((c) => ({
    OrgUnit: c,
    Access: { ClasslistRoleName: "Student", IsActive: true, LastAccessed: null },
  })),
});

const parse = (result: any): any[] => JSON.parse(result.content[0].text);

const forbidden = () => Object.assign(new Error("Forbidden"), { status: 403 });

describe("get_upcoming_due_dates", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses the quiz DueDate, not its StartDate (issue #18)", async () => {
    const quiz = {
      QuizId: 7,
      Name: "Quiz 3",
      StartDate: daysFromNow(1),
      EndDate: daysFromNow(6),
      DueDate: daysFromNow(5),
      IsActive: true,
    };
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/quizzes/")) return { Objects: [quiz] };
      return { Objects: [] };
    });

    const narrow = parse(await call({ daysAhead: 3 }));
    expect(narrow).toEqual([]);

    const wide = parse(await call({ daysAhead: 7 }));
    expect(wide).toHaveLength(1);
    expect(wide[0]).toMatchObject({
      type: "quiz",
      id: 7,
      title: "Quiz 3",
      courseId: 101,
      courseName: "CS 180",
      dueDate: quiz.DueDate,
      dueIn: "in 5 days",
      startDate: quiz.StartDate,
      endDate: quiz.EndDate,
    });
  });

  it("reads quizzes past the first page of the quiz list (issue #210)", async () => {
    const quiz = (id: number, days: number) => ({
      QuizId: id,
      Name: `Quiz ${id}`,
      StartDate: null,
      EndDate: null,
      DueDate: daysFromNow(days),
      IsActive: true,
    });
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/quizzes/") && path.includes("bookmark=p2")) {
        return { Objects: [quiz(2, 2)], Next: null };
      }
      if (path.includes("/quizzes/")) return { Objects: [quiz(1, 1)], Next: "p2" };
      return { Objects: [] };
    });

    const items = parse(await call({ daysAhead: 7 }));

    expect(items.map((item: any) => item.id)).toEqual([1, 2]);
    expect(requested.filter((path) => path.includes("/quizzes/"))).toHaveLength(2);
  });

  it("falls back to EndDate when a quiz has no DueDate", async () => {
    const quiz = {
      QuizId: 8,
      Name: "Quiz 4",
      StartDate: null,
      EndDate: daysFromNow(2),
      DueDate: null,
      IsActive: true,
    };
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/quizzes/")) return [quiz];
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items).toHaveLength(1);
    expect(items[0].dueDate).toBe(quiz.EndDate);
  });

  it("falls back to the availability end date when an assignment has no DueDate (#460)", async () => {
    const end = daysFromNow(3);
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) {
        return [
          { Id: 5, Name: "End date only", DueDate: null, IsHidden: false, Availability: { StartDate: null, EndDate: end } },
          { Id: 6, Name: "Neither date", DueDate: null, IsHidden: false, Availability: { StartDate: null, EndDate: null } },
          { Id: 7, Name: "No availability", DueDate: null, IsHidden: false, Availability: null },
        ];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => `${i.type}:${i.id}`)).toEqual(["assignment:5"]);
    expect(items[0].dueDate).toBe(end);
    expect(items[0].dueIn).toBe("in 3 days");
    expect(items[0].endDate).toBe(end);
  });

  it("keeps DueDate over the availability end date when an assignment has both", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) {
        return [
          { Id: 8, Name: "Both", DueDate: daysFromNow(2), IsHidden: false, Availability: { StartDate: null, EndDate: daysFromNow(5) } },
        ];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items).toHaveLength(1);
    expect(items[0].dueDate).toBe(daysFromNow(2));
    expect(items[0].endDate).toBe(daysFromNow(5));
  });

  it("leaves out an assignment whose availability end date is outside the window", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) {
        return [
          { Id: 9, Name: "Ends later", DueDate: null, IsHidden: false, Availability: { StartDate: null, EndDate: daysFromNow(20) } },
        ];
      }
      return [];
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
  });

  it("skips hidden dropbox folders, inactive quizzes, and items with no due date", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) {
        return [
          { Id: 1, Name: "Visible HW", DueDate: daysFromNow(1), IsHidden: false },
          { Id: 2, Name: "Hidden HW", DueDate: daysFromNow(1), IsHidden: true },
          { Id: 3, Name: "No due date", DueDate: null, IsHidden: false },
        ];
      }
      if (path.includes("/quizzes/")) {
        return [
          { QuizId: 10, Name: "Active", StartDate: null, EndDate: null, DueDate: daysFromNow(2), IsActive: true },
          { QuizId: 11, Name: "Inactive", StartDate: null, EndDate: null, DueDate: daysFromNow(2), IsActive: false },
          { QuizId: 12, Name: "Undated", StartDate: null, EndDate: null, DueDate: null, IsActive: true },
        ];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => `${i.type}:${i.id}`)).toEqual(["assignment:1", "quiz:10"]);
  });

  it("parses both a bare array and an { Objects } wrapper", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "Bare", DueDate: daysFromNow(1), IsHidden: false }];
      }
      if (path.includes("/quizzes/")) {
        return {
          Objects: [
            { QuizId: 2, Name: "Wrapped", StartDate: null, EndDate: null, DueDate: daysFromNow(2), IsActive: true },
          ],
        };
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => i.title)).toEqual(["Bare", "Wrapped"]);
  });

  it("keeps the other course's items when one course returns 403", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_B.Id}/`)) throw forbidden();
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "HW 1", DueDate: daysFromNow(1), IsHidden: false }];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ courseId: 101, courseName: "CS 180", title: "HW 1" });
  });

  it("sorts ascending by dueDate across courses and item types", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_A.Id}/dropbox/`)) {
        return [{ Id: 1, Name: "Due day 5", DueDate: daysFromNow(5), IsHidden: false }];
      }
      if (path.includes(`/${COURSE_A.Id}/quizzes/`)) {
        return [{ QuizId: 2, Name: "Due day 1", StartDate: null, EndDate: null, DueDate: daysFromNow(1), IsActive: true }];
      }
      if (path.includes(`/${COURSE_B.Id}/dropbox/`)) {
        return [{ Id: 3, Name: "Due day 3", DueDate: daysFromNow(3), IsHidden: false }];
      }
      if (path.includes(`/${COURSE_B.Id}/quizzes/`)) {
        return [{ QuizId: 4, Name: "Due day 9", StartDate: null, EndDate: null, DueDate: daysFromNow(9), IsActive: true }];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => i.title)).toEqual(["Due day 1", "Due day 3", "Due day 5"]);
  });

  it("excludes items already past due", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "Late", DueDate: daysFromNow(-1), IsHidden: false }];
      }
      return [];
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
  });

  it("does not look up groups for a group assignment outside the window (issue #230)", async () => {
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) {
        return [
          { Id: 1, Name: "Old project", DueDate: daysFromNow(-30), IsHidden: false, GroupTypeId: 7 },
          { Id: 2, Name: "Far project", DueDate: daysFromNow(30), IsHidden: false, GroupTypeId: 7 },
        ];
      }
      return [];
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
    expect(requested.filter((p) => /whoami|groupcategories/.test(p))).toEqual([]);
  });

  it("still resolves the group link for a group assignment inside the window", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/whoami")) return { Identifier: "9" };
      if (path.includes("/groupcategories/7/groups/")) {
        return [{ GroupId: 44, Name: "Team 4", Enrollments: [9] }];
      }
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 3, Name: "Project", DueDate: daysFromNow(2), IsHidden: false, GroupTypeId: 7 }];
      }
      return [];
    });

    const [item] = parse(await call({ daysAhead: 7 }));
    expect(item.url).toBe(`${BASE}/d2l/lms/dropbox/user/folder_submit_files.d2l?db=3&grpid=44&ou=101`);
  });

  it("emits deep-link urls for assignments and quizzes", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 55, Name: "HW", DueDate: daysFromNow(1), IsHidden: false, GroupTypeId: null }];
      }
      if (path.includes("/quizzes/")) {
        return [{ QuizId: 66, Name: "Q", StartDate: null, EndDate: null, DueDate: daysFromNow(2), IsActive: true }];
      }
      return [];
    });

    const [assignment, quiz] = parse(await call({ daysAhead: 7 }));
    expect(assignment.url).toBe(
      `${BASE}/d2l/lms/dropbox/user/folder_submit_files.d2l?db=55&grpid=0&ou=101`
    );
    expect(assignment.startDate).toBeNull();
    expect(assignment.endDate).toBeNull();
    expect(quiz.url).toBe(`${BASE}/d2l/lms/quizzing/user/quiz_summary.d2l?qi=66&ou=101`);
  });

  it("queries only the requested course when courseId is given and still names it", async () => {
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "HW", DueDate: daysFromNow(1), IsHidden: false }];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7, courseId: COURSE_B.Id }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ courseId: 202, courseName: "MA 261" });
    expect(requested.some((p) => p.includes(`/${COURSE_A.Id}/`))).toBe(false);
  });

  it("does not call submission, feedback, or attempt endpoints", async () => {
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "HW", DueDate: daysFromNow(1), IsHidden: false }];
      }
      if (path.includes("/quizzes/")) {
        return [{ QuizId: 2, Name: "Q", StartDate: null, EndDate: null, DueDate: daysFromNow(2), IsActive: true }];
      }
      return [];
    });

    await call({ daysAhead: 7 });
    expect(requested.filter((p) => /submissions|feedback|attempts/.test(p))).toEqual([]);
    // dropbox, quizzes, discussion forums, and the calendar window
    expect(requested.filter((p) => p.includes(`/${COURSE_A.Id}/`))).toHaveLength(4);
  });

  it("includes a graded discussion topic with a due date (issue #36)", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/discussions/forums/") && path.endsWith("/topics/")) {
        return [
          { TopicId: 501, Name: "Reading response #1", DueDate: daysFromNow(3), IsHidden: false },
        ];
      }
      if (path.includes("/discussions/forums/")) {
        return [{ ForumId: 9, Name: "Reading Responses" }];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: "discussion",
      id: 501,
      title: "Reading response #1",
      courseId: 101,
      courseName: "CS 180",
      dueDate: daysFromNow(3),
      dueIn: "in 3 days",
    });
    expect(items[0].url).toBe(
      `${BASE}/d2l/le/101/discussions/topics/501/View`
    );
  });

  it("excludes discussion topics with no due date, and hidden ones", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/discussions/forums/") && path.endsWith("/topics/")) {
        return [
          { TopicId: 1, Name: "Undated chat", DueDate: null, IsHidden: false },
          { TopicId: 2, Name: "Hidden graded", DueDate: daysFromNow(1), IsHidden: true },
        ];
      }
      if (path.includes("/discussions/forums/")) {
        return [{ ForumId: 9, Name: "General" }];
      }
      return [];
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
  });

  it("keeps other sources when the discussions fetch fails", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/discussions/forums/")) throw new Error("network error");
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "HW", DueDate: daysFromNow(1), IsHidden: false }];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "assignment", title: "HW" });
  });

  it("excludes every topic inside a hidden forum, however visible the topic", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/discussions/forums/9/topics/")) {
        return [{ TopicId: 55, Name: "Unreleased draft", DueDate: daysFromNow(2), IsHidden: false }];
      }
      if (path.includes("/discussions/forums/10/topics/")) {
        return [{ TopicId: 56, Name: "Reading response #3", DueDate: daysFromNow(2), IsHidden: false }];
      }
      if (path.includes("/discussions/forums/")) {
        return [
          { ForumId: 9, Name: "Instructor drafts", IsHidden: true },
          { ForumId: 10, Name: "Reading Responses", IsHidden: false },
        ];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => i.title)).toEqual(["Reading response #3"]);
  });

  it("keeps other forums when one forum's topics fail to load", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/discussions/forums/9/topics/")) throw forbidden();
      if (path.includes("/discussions/forums/10/topics/")) {
        return [{ TopicId: 20, Name: "Reading response #2", DueDate: daysFromNow(2), IsHidden: false }];
      }
      if (path.includes("/discussions/forums/")) {
        return [
          { ForumId: 9, Name: "No access" },
          { ForumId: 10, Name: "Reading Responses" },
        ];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => i.title)).toEqual(["Reading response #2"]);
  });
});

/**
 * Issue #49: exams, labs, and hand-typed deadlines live only on the course
 * calendar. Brightspace also generates a calendar event for every dated
 * assignment, quiz, and discussion, so those must not appear twice.
 */
describe("get_upcoming_due_dates calendar events", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const midterm = {
    CalendarEventId: 900,
    Title: "Midterm",
    Description: "",
    StartDateTime: "2026-09-04T23:30:00.000Z",
    EndDateTime: "2026-09-05T01:30:00.000Z",
    LocationName: "WTHR 200",
    IsAssociatedWithEntity: false,
    AssociatedEntity: null,
  };

  const hw4Event = {
    CalendarEventId: 901,
    Title: "HW 4 - Due",
    Description: "",
    StartDateTime: "2026-09-03T12:00:00.000Z",
    EndDateTime: "2026-09-03T12:00:00.000Z",
    LocationName: "",
    IsAssociatedWithEntity: true,
    AssociatedEntity: { AssociatedEntityType: "D2L.LE.Dropbox.Dropbox", AssociatedEntityId: 44 },
  };

  const hw4 = { Id: 44, Name: "HW 4", DueDate: "2026-09-03T12:00:00.000Z", IsHidden: false };

  it("lists a hand-made calendar event as type event with its end and location", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) return { Objects: [midterm], Next: null };
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items).toEqual([
      {
        type: "event",
        id: 900,
        title: "Midterm",
        courseId: 101,
        courseName: "CS 180",
        dueDate: "2026-09-04T23:30:00.000Z",
        dueIn: "in 2 days",
        startDate: null,
        endDate: "2026-09-05T01:30:00.000Z",
        location: "WTHR 200",
        url: `${BASE}/d2l/le/calendar/101`,
      },
    ]);
  });

  it("lists an assignment once, not again as its generated calendar event", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) return { Objects: [hw4Event, midterm], Next: null };
      if (path.includes("/dropbox/folders/")) return [hw4];
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => `${i.type}:${i.title}`)).toEqual([
      "assignment:HW 4",
      "event:Midterm",
    ]);
  });

  it("lists an end-date-only assignment once, not again as its Availability Ends event (#460)", async () => {
    const endsEvent = { ...hw4Event, CalendarEventId: 902, Title: "HW 4 - Availability Ends" };
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) return { Objects: [endsEvent], Next: null };
      if (path.includes("/dropbox/folders/")) {
        return [{ ...hw4, DueDate: null, Availability: { StartDate: null, EndDate: hw4.DueDate } }];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => `${i.type}:${i.title}`)).toEqual(["assignment:HW 4"]);
  });

  it("omits location when the event has none", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) return { Objects: [{ ...midterm, LocationName: "" }], Next: null };
      return [];
    });

    const [event] = parse(await call({ daysAhead: 7 }));
    expect(event).not.toHaveProperty("location");
  });

  it("excludes a calendar event that starts outside the window", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) {
        return { Objects: [{ ...midterm, StartDateTime: daysFromNow(20), EndDateTime: daysFromNow(20) }], Next: null };
      }
      return [];
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
  });

  it("keeps a course's assignments when its calendar fetch fails", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) throw forbidden();
      if (path.includes("/dropbox/folders/")) return [hw4];
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => `${i.type}:${i.title}`)).toEqual(["assignment:HW 4"]);
  });

  it("asks the calendar for the tool's window in UTC", async () => {
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      return [];
    });

    await call({ daysAhead: 7 });
    const calendar = requested.find((p) => p.includes("/calendar/"))!;
    const query = new URL(calendar, BASE).searchParams;
    expect(Date.parse(query.get("startDateTime")!)).toBeLessThanOrEqual(NOW.getTime());
    expect(Date.parse(query.get("endDateTime")!)).toBeGreaterThanOrEqual(Date.parse(daysFromNow(7)));
    expect(query.get("startDateTime")).toMatch(/Z$/);
  });

  it("keeps an all-day event happening today and marks it allDay (issue #221)", async () => {
    vi.stubEnv("TZ", "America/Indiana/Indianapolis");
    vi.setSystemTime(new Date("2026-09-03T03:59:59.999Z"));
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) {
        return {
          Objects: [
            {
              ...midterm,
              Title: "Project demo day",
              StartDateTime: null,
              EndDateTime: null,
              StartDay: "2026-09-02T00:00:00.000Z",
              EndDay: "2026-09-02T00:00:00.000Z",
            },
            {
              ...midterm,
              CalendarEventId: 902,
              Title: "Last week's break",
              StartDateTime: null,
              EndDateTime: null,
              StartDay: "2026-08-24T00:00:00.000Z",
              EndDay: "2026-09-01T00:00:00.000Z",
            },
            {
              ...midterm,
              CalendarEventId: 903,
              Title: "Next week's break",
              StartDateTime: null,
              EndDateTime: null,
              StartDay: "2026-09-10T00:00:00.000Z",
              EndDay: null,
            },
          ],
          Next: null,
        };
      }
      return [];
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([
      expect.objectContaining({
        type: "event",
        title: "Project demo day",
        dueDate: "2026-09-02T00:00:00.000Z",
        allDay: true,
      }),
    ]);
    vi.setSystemTime(new Date("2026-09-03T04:00:00Z"));
    expect(parse(await call({ daysAhead: 7 }))).toMatchObject([{ title: "Next week's break" }]);
  });

  it("keeps an event starting at the window's end east of UTC", async () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    vi.setSystemTime(new Date("2026-09-02T15:00:00Z"));
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) {
        return { Objects: [{ ...midterm, StartDateTime: null, EndDateTime: null, StartDay: "2026-09-04" }] };
      }
      return [];
    });

    expect(parse(await call({ daysAhead: 1 }))).toMatchObject([{ title: "Midterm", dueDate: "2026-09-04" }]);
  });
});

/**
 * The course list this tool walks comes from the same paged myenrollments
 * endpoint get_my_courses reads. Reading only the first page silently drops
 * every course after it, and every deadline in those courses with it.
 */
describe("get_upcoming_due_dates course resolution", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const enrollmentPage = (course: typeof COURSE_A, bookmark?: string) => ({
    Items: [
      {
        OrgUnit: course,
        Access: { ClasslistRoleName: "Student", IsActive: true, LastAccessed: null },
      },
    ],
    PagingInfo: { HasMoreItems: bookmark !== undefined, Bookmark: bookmark ?? "" },
  });

  it("walks every page of enrollments", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) {
        return path.includes("bookmark=b1")
          ? enrollmentPage(COURSE_B)
          : enrollmentPage(COURSE_A, "b1");
      }
      if (path.includes(`/${COURSE_B.Id}/dropbox/`)) {
        return [{ Id: 9, Name: "HW from the second page", DueDate: daysFromNow(1), IsHidden: false }];
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => i.title)).toEqual(["HW from the second page"]);
  });

  it("honours a configured activeOnly:false instead of forcing isActive=true", async () => {
    const config = makeConfig();
    config.courseFilter = { activeOnly: false };

    // Stand in for the server: isActive=true in the query really does withhold
    // the archived course, so a hardcoded filter loses it before any client
    // side filter can be asked about it.
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) {
        if (path.includes("isActive=true")) return { Items: [] };
        return {
          Items: [
            {
              OrgUnit: COURSE_B,
              Access: { ClasslistRoleName: "Student", IsActive: false, LastAccessed: null },
            },
          ],
        };
      }
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "Incomplete from last term", DueDate: daysFromNow(1), IsHidden: false }];
      }
      return [];
    }, config);

    const items = parse(await call({ daysAhead: 7 }));
    expect(requested[0]).not.toContain("isActive=true");
    expect(items.map((i) => i.title)).toEqual(["Incomplete from last term"]);
  });
});

/**
 * A sign-in that has not finished is not an empty course. AGENTS.md forbids
 * turning a previously successful response into an error, so the tool keeps
 * the bare-array shape it always returns and adds the authPending notice as a
 * second content block instead of changing content[0]'s shape.
 */

import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { ApiError } from "../../src/api/errors.js";

const mfaPending = () => new AuthProcessError("mfaPending", "MFA approval pending");
const body = (result: any): any => JSON.parse(result.content[0].text);
const notice = (result: any): string => result.content[1].text;

describe("get_upcoming_due_dates while sign-in is pending", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports authPending for a single course instead of an empty list read as success", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      throw mfaPending();
    });

    const result = await call({ daysAhead: 7, courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(body(result))).toBe(true);
    expect(body(result)).toEqual([]);
    expect(notice(result)).toContain(String(COURSE_A.Id));
    expect(notice(result)).toContain("Approve the sign-in request");
  });

  it("reports authPending when the dropbox route is rejected with 401", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) throw new ApiError(401, path, "expired");
      return [];
    });

    const result = await call({ daysAhead: 7, courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(body(result))).toBe(true);
    expect(notice(result)).toContain("Authentication expired");
  });

  it("reports authPending when a forum's topics fail on a pending sign-in", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/discussions/forums/") && path.endsWith("/topics/")) throw mfaPending();
      if (path.includes("/discussions/forums/")) return [{ ForumId: 9, Name: "General" }];
      return [];
    });

    const result = await call({ daysAhead: 7, courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(body(result))).toBe(true);
    expect(notice(result)).toContain("Sign-in to Brightspace is still in progress");
  });

  it("keeps the other course's items when only one course's sign-in is pending", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_B.Id}/`)) throw mfaPending();
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "HW 1", DueDate: daysFromNow(1), IsHidden: false }];
      }
      return [];
    });

    const result = await call({ daysAhead: 7 });

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.map((i: any) => i.title)).toEqual(["HW 1"]);
    expect(notice(result)).toContain(String(COURSE_B.Id));
  });

  it("still returns a bare array when the only failure is non-auth (403)", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_B.Id}/`)) throw forbidden();
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "HW 1", DueDate: daysFromNow(1), IsHidden: false }];
      }
      return [];
    });

    const result = await call({ daysAhead: 7 });

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
  });

  it("still returns a bare array when a course's fetch fails over the network, not auth", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/dropbox/folders/")) throw new Error("network error");
      return [];
    });

    const result = await call({ daysAhead: 7 });

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toEqual([]);
  });
});

/**
 * Issue #383: a source that fails for any reason but a pending sign-in or a
 * 403 left a hole the caller read as "nothing due". The list keeps its bare
 * array shape and a notice names each course and source that went missing.
 */
describe("get_upcoming_due_dates when a source fails to load", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const serverError = (path: string) => new ApiError(500, path, "Internal Server Error");
  const texts = (result: any): string => result.content.map((c: any) => c.text).join("\n");

  it("names the course and source when the dropbox route fails with a 5xx", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_B.Id}/dropbox/folders/`)) throw serverError(path);
      if (path.includes("/dropbox/folders/")) {
        return [{ Id: 1, Name: "HW 1", DueDate: daysFromNow(1), IsHidden: false }];
      }
      return [];
    });

    const result = await call({ daysAhead: 7 });

    expect(result.isError).toBeUndefined();
    expect(body(result).map((i: any) => i.title)).toEqual(["HW 1"]);
    expect(notice(result)).toContain(`${COURSE_B.Id} (assignments)`);
    expect(notice(result)).not.toContain(String(COURSE_A.Id));
    expect(notice(result)).toContain("Do not report these as having nothing due");
  });

  it("names every source that failed over the network in one course", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/quizzes/") || path.includes("/calendar/")) throw new Error("network error");
      return [];
    });

    const result = await call({ daysAhead: 7 });

    expect(body(result)).toEqual([]);
    expect(notice(result)).toContain(`${COURSE_A.Id} (quizzes, calendar)`);
  });

  it("reports discussions when one forum's topics fail with a 5xx", async () => {
    const { call } = setup((path) => {
      if (path.includes("/discussions/forums/9/topics/")) throw serverError(path);
      if (path.includes("/discussions/forums/10/topics/")) {
        return [{ TopicId: 20, Name: "Reading response #2", DueDate: daysFromNow(2), IsHidden: false }];
      }
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/discussions/forums/")) {
        return [
          { ForumId: 9, Name: "Weekly posts" },
          { ForumId: 10, Name: "Reading Responses" },
        ];
      }
      return [];
    });

    const result = await call({ daysAhead: 7 });

    expect(body(result).map((i: any) => i.title)).toEqual(["Reading response #2"]);
    expect(notice(result)).toContain(`${COURSE_A.Id} (discussions)`);
  });

  it("stays quiet about a 403, which means the tool is restricted in that course", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_B.Id}/`)) throw forbidden();
      if (path.includes("/discussions/forums/9/topics/")) throw forbidden();
      if (path.includes("/discussions/forums/")) return [{ ForumId: 9, Name: "No access" }];
      return [];
    });

    const result = await call({ daysAhead: 7 });

    expect(body(result)).toEqual([]);
    expect(texts(result)).not.toContain("could not be read");
  });

  it("carries both notices when one course is pending sign-in and another failed", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_A.Id}/`)) throw mfaPending();
      if (path.includes(`/${COURSE_B.Id}/dropbox/folders/`)) throw serverError(path);
      return [];
    });

    const result = await call({ daysAhead: 7 });

    expect(Array.isArray(body(result))).toBe(true);
    expect(notice(result)).toContain("Sign-in to Brightspace is still in progress");
    expect(notice(result)).toContain(`${COURSE_B.Id} (assignments)`);
  });
});

/**
 * D2L_CURRENT_ONLY, D2L_INCLUDE_COURSES and D2L_EXCLUDE_COURSES remove courses
 * the agent cannot know about. A removed course must be named, not read as a
 * course with nothing due (#492).
 */
describe("get_upcoming_due_dates courses hidden by the course settings", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const withFilter = (filter: Partial<AppConfig["courseFilter"]>) =>
    ({ ...makeConfig(), courseFilter: { activeOnly: true, ...filter } }) as AppConfig;
  const twoCourses: Responder = (path) => (path.includes("/enrollments/") ? enrollments(COURSE_A, COURSE_B) : []);

  it("names an excluded course in the notice and does not query it", async () => {
    const { call, requested } = setup(twoCourses, withFilter({ excludeCourseIds: [COURSE_B.Id] }));

    const result = await call({ daysAhead: 7 });

    expect(Array.isArray(parse(result))).toBe(true);
    expect(result.content).toHaveLength(2);
    expect(result.content[1].text).toContain("D2L_EXCLUDE_COURSES");
    expect(result.content[1].text).toContain(String(COURSE_B.Id));
    expect(result.content[1].text).toContain("Do not tell the user those courses have nothing due");
    expect(requested.some((p) => p.includes(`/${COURSE_B.Id}/`))).toBe(false);
  });

  it("names a course left out of D2L_INCLUDE_COURSES", async () => {
    const { call } = setup(twoCourses, withFilter({ includeCourseIds: [COURSE_A.Id] }));

    const result = await call({ daysAhead: 7 });

    expect(result.content[1].text).toContain("D2L_INCLUDE_COURSES");
    expect(result.content[1].text).toContain(`(${COURSE_B.Id})`);
  });

  it("adds nothing when the settings hide no course", async () => {
    const { call } = setup(twoCourses, withFilter({ excludeCourseIds: [999] }));

    const result = await call({ daysAhead: 7 });

    expect(result.content).toHaveLength(1);
  });

  it("adds nothing for a courseId, which bypasses the settings", async () => {
    const { call, requested } = setup(twoCourses, withFilter({ excludeCourseIds: [COURSE_B.Id] }));

    const result = await call({ daysAhead: 7, courseId: COURSE_B.Id });

    expect(result.content).toHaveLength(1);
    expect(requested.some((p) => p.includes(`/${COURSE_B.Id}/`))).toBe(true);
  });

  it("does not count a course that only activeOnly removed", async () => {
    const { call } = setup((path) => {
      if (!path.includes("/enrollments/")) return [];
      const items = enrollments(COURSE_A, COURSE_B).Items;
      items[1].Access.IsActive = false;
      return { Items: items };
    }, withFilter({ excludeCourseIds: [COURSE_A.Id] }));

    const result = await call({ daysAhead: 7 });

    expect(result.content[1].text).toContain(`(${COURSE_A.Id})`);
    expect(result.content[1].text).not.toContain(String(COURSE_B.Id));
  });
});

/**
 * Every request waits at the API client's rate limiter, so a fan-out of one
 * calendar request per course and one topic request after another was most of
 * the time a student waited. The answer must not change, only the request count.
 */
describe("get_upcoming_due_dates request count", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const calendarEvent = (id: number, orgUnitId: number, title: string, days: number) => ({
    CalendarEventId: id,
    OrgUnitId: orgUnitId,
    Title: title,
    Description: "",
    StartDateTime: daysFromNow(days),
    EndDateTime: daysFromNow(days),
    LocationName: "",
    AssociatedEntity: null,
  });

  const isAllCoursesCalendar = (path: string) => path.includes("/calendar/events/myEvents/?orgUnitIdsCSV=");
  const isPerCourseCalendar = (path: string) => /\/\d+\/calendar\/events\/myEvents\//.test(path);

  it("reads every course's calendar with one request and keeps each event with its course", async () => {
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (isAllCoursesCalendar(path)) {
        return {
          Objects: [calendarEvent(1, COURSE_B.Id, "MA 261 exam", 2), calendarEvent(2, COURSE_A.Id, "CS 180 lab", 3)],
          Next: null,
        };
      }
      return [];
    });

    const items = parse(await call({ daysAhead: 7 }));

    expect(items.map((i: any) => [i.type, i.title, i.courseId, i.courseName])).toEqual([
      ["event", "MA 261 exam", COURSE_B.Id, "MA 261"],
      ["event", "CS 180 lab", COURSE_A.Id, "CS 180"],
    ]);
    expect(requested.filter(isAllCoursesCalendar)).toHaveLength(1);
    expect(requested.filter(isPerCourseCalendar)).toEqual([]);
  });

  it("names only the course whose own calendar read failed when the all-courses read fails", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (isAllCoursesCalendar(path)) throw serverError(path);
      if (path.includes(`/${COURSE_B.Id}/calendar/`)) throw serverError(path);
      if (path.includes(`/${COURSE_A.Id}/calendar/`)) {
        return { Objects: [calendarEvent(1, COURSE_A.Id, "CS 180 lab", 3)], Next: null };
      }
      return [];
    });

    const result = await call({ daysAhead: 7 });

    expect(parse(result).map((i: any) => i.title)).toEqual(["CS 180 lab"]);
    expect(result.content[1].text).toContain(`${COURSE_B.Id} (calendar)`);
    expect(result.content[1].text).not.toContain(`${COURSE_A.Id} (`);
  });

  it("asks for every forum's topics before waiting on any of them", async () => {
    let inFlight = 0;
    let mostInFlight = 0;
    const { call } = setup(async (path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.endsWith("/discussions/forums/")) {
        return [1, 2, 3, 4].map((ForumId) => ({ ForumId, Name: `Forum ${ForumId}`, IsHidden: false }));
      }
      const forum = path.match(/forums\/(\d+)\/topics\//);
      if (forum) {
        inFlight += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return [{ TopicId: Number(forum[1]), Name: `Topic ${forum[1]}`, DueDate: daysFromNow(Number(forum[1])), IsHidden: false }];
      }
      return [];
    });

    const pending = call({ daysAhead: 7 });
    await vi.advanceTimersByTimeAsync(50);
    const items = parse(await pending);

    expect(mostInFlight).toBe(4);
    expect(items.map((i: any) => i.title)).toEqual(["Topic 1", "Topic 2", "Topic 3", "Topic 4"]);
  });
});
