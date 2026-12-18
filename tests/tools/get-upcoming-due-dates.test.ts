import { event, page, dueQuiz, folder, calendarSources, courseFilterCases, singleCourseAuthCases } from "./calendar-fixtures.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import * as htmlConverter from "../../src/utils/html-converter.js";
import { registerGetUpcomingDueDates } from "../../src/tools/get-upcoming-due-dates.js";
import {
  BASE, COURSE_A, COURSE_B, NOW, daysFromNow, useCourseClock, enrollmentItem, enrollments, enrollmentPage,
  withFilter, mfaPending, forbidden, body, notice, courseTool,
} from "./course-tool-fixtures.js";

/**
 * Regression tests for issue #18: get_upcoming_due_dates used the D2L calendar
 * feed, which emits a separate "availability starts" event for quizzes. A quiz
 * whose window opened today but was due in five days was reported as due today.
 * The tool now reads DueDate straight off dropbox folders and quizzes.
 */

const serverError = (path: string) => new ApiError(500, path, "Internal Server Error");
const setup = courseTool(registerGetUpcomingDueDates, true);

const sources = calendarSources(setup);

useCourseClock();

const parse = (result: any): any[] => body(result);
const week = (...args: Parameters<typeof sources>) => sources(...args).call({ daysAhead: 7 });
const due = async (...args: Parameters<typeof sources>) => parse(await week(...args));

function discussion(Name: string, topics: unknown) {
  return setup(path => {
    if (path.includes("/enrollments/")) return enrollments(COURSE_A);
    if (!path.includes("/discussions/forums/")) return [];
    if (!path.endsWith("/topics/")) return [{ ForumId: 9, Name }];
    if (topics instanceof Error) throw topics;
    return topics;
  });
}

describe("get_upcoming_due_dates", () => {
  it("uses the quiz DueDate, not its StartDate (issue #18)", async () => {
    const quiz = { ...dueQuiz(7, "Quiz 3", 5), StartDate: daysFromNow(1), EndDate: daysFromNow(6) };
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
    const quiz = (id: number, days: number) => dueQuiz(id, `Quiz ${id}`, days);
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
    const quiz = { ...dueQuiz(8, "Quiz 4", null), EndDate: daysFromNow(2) };
    const items = await due({ "/quizzes/": [quiz] });
    expect(items).toHaveLength(1);
    expect(items[0].dueDate).toBe(quiz.EndDate);
  });

  it("falls back to the availability end date when an assignment has no DueDate (#460)", async () => {
    const end = daysFromNow(3);
    const items = await due({
      "/dropbox/folders/": [
        { Id: 5, Name: "End date only", DueDate: null, IsHidden: false, Availability: { StartDate: null, EndDate: end } },
        { Id: 6, Name: "Neither date", DueDate: null, IsHidden: false, Availability: { StartDate: null, EndDate: null } },
        { Id: 7, Name: "No availability", DueDate: null, IsHidden: false, Availability: null },
      ],
    });
    expect(items.map((i) => `${i.type}:${i.id}`)).toEqual(["assignment:5"]);
    expect(items[0].dueDate).toBe(end);
    expect(items[0].dueIn).toBe("in 3 days");
    expect(items[0].endDate).toBe(end);
  });

  it("keeps DueDate over the availability end date when an assignment has both", async () => {
    const items = await due({
      "/dropbox/folders/": [
        { Id: 8, Name: "Both", DueDate: daysFromNow(2), IsHidden: false, Availability: { StartDate: null, EndDate: daysFromNow(5) } },
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0].dueDate).toBe(daysFromNow(2));
    expect(items[0].endDate).toBe(daysFromNow(5));
  });

  it("leaves out an assignment whose availability end date is outside the window", async () => {
    const { call } = sources({
      "/dropbox/folders/": [
        { Id: 9, Name: "Ends later", DueDate: null, IsHidden: false, Availability: { StartDate: null, EndDate: daysFromNow(20) } },
      ],
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
  });

  it("skips hidden dropbox folders, inactive quizzes, and items with no due date", async () => {
    const items = await due({
      "/dropbox/folders/": [
        folder(1, "Visible HW", 1),
        folder(2, "Hidden HW", 1, { IsHidden: true }),
        folder(3, "No due date", null),
      ],
      "/quizzes/": [
        dueQuiz(10, "Active", 2),
        { ...dueQuiz(11, "Inactive", 2), IsActive: false },
        dueQuiz(12, "Undated", null),
      ],
    });
    expect(items.map((i) => `${i.type}:${i.id}`)).toEqual(["assignment:1", "quiz:10"]);
  });

  it("parses both a bare array and an { Objects } wrapper", async () => {
    const items = await due({
      "/dropbox/folders/": [folder(1, "Bare", 1)],
      "/quizzes/": { Objects: [dueQuiz(2, "Wrapped", 2)] },
    });
    expect(items.map((i) => i.title)).toEqual(["Bare", "Wrapped"]);
  });

  it("keeps the other course's items when one course returns 403", async () => {
    const items = await due({
      [`/${COURSE_B.Id}/`]: forbidden(),
      "/dropbox/folders/": [folder(1, "HW 1", 1)],
    }, [COURSE_A, COURSE_B]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ courseId: 101, courseName: "CS 180", title: "HW 1" });
  });

  it("sorts ascending by dueDate across courses and item types", async () => {
    const items = await due({
      [`/${COURSE_A.Id}/dropbox/`]: [folder(1, "Due day 5", 5)],
      [`/${COURSE_A.Id}/quizzes/`]: [dueQuiz(2, "Due day 1", 1)],
      [`/${COURSE_B.Id}/dropbox/`]: [folder(3, "Due day 3", 3)],
      [`/${COURSE_B.Id}/quizzes/`]: [dueQuiz(4, "Due day 9", 9)],
    }, [COURSE_A, COURSE_B]);
    expect(items.map((i) => i.title)).toEqual(["Due day 1", "Due day 3", "Due day 5"]);
  });

  it("excludes items already past due", async () => {
    const { call } = sources({
      "/dropbox/folders/": [folder(1, "Late", -1)],
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
  });

  it("does not look up groups for a group assignment outside the window (issue #230)", async () => {
    const { call, requested } = sources({
      "/dropbox/folders/": [
        folder(1, "Old project", -30, { GroupTypeId: 7 }),
        folder(2, "Far project", 30, { GroupTypeId: 7 }),
      ],
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
    expect(requested.filter((p) => /whoami|groupcategories/.test(p))).toEqual([]);
  });

  it("still resolves the group link for a group assignment inside the window", async () => {
    const [item] = await due({
      "/whoami": { Identifier: "9" },
      "/groupcategories/7/groups/": [{ GroupId: 44, Name: "Team 4", Enrollments: [9] }],
      "/dropbox/folders/": [folder(3, "Project", 2, { GroupTypeId: 7 })],
    });
    expect(item.url).toBe(`${BASE}/d2l/lms/dropbox/user/folder_submit_files.d2l?db=3&grpid=44&ou=101`);
  });

  it("emits deep-link urls for assignments and quizzes", async () => {
    const [assignment, quiz] = await due({
      "/dropbox/folders/": [folder(55, "HW", 1, { GroupTypeId: null })],
      "/quizzes/": [dueQuiz(66, "Q", 2)],
    });
    expect(assignment.url).toBe(
      `${BASE}/d2l/lms/dropbox/user/folder_submit_files.d2l?db=55&grpid=0&ou=101`
    );
    expect(assignment.startDate).toBeNull();
    expect(assignment.endDate).toBeNull();
    expect(quiz.url).toBe(`${BASE}/d2l/lms/quizzing/user/quiz_summary.d2l?qi=66&ou=101`);
  });

  it("queries only the requested course when courseId is given and still names it", async () => {
    const { call, requested } = sources({
      "/dropbox/folders/": [folder(1, "HW", 1)],
    }, [COURSE_A, COURSE_B]);

    const items = parse(await call({ daysAhead: 7, courseId: COURSE_B.Id }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ courseId: 202, courseName: "MA 261" });
    expect(requested.some((p) => p.includes(`/${COURSE_A.Id}/`))).toBe(false);
  });

  it("does not call submission, feedback, or attempt endpoints", async () => {
    const { call, requested } = sources({
      "/dropbox/folders/": [folder(1, "HW", 1)],
      "/quizzes/": [dueQuiz(2, "Q", 2)],
    });

    await call({ daysAhead: 7 });
    expect(requested.filter((p) => /submissions|feedback|attempts/.test(p))).toEqual([]);
    // dropbox, quizzes, discussion forums, and the calendar window
    expect(requested.filter((p) => p.includes(`/${COURSE_A.Id}/`))).toHaveLength(4);
  });

  it("includes a graded discussion topic with a due date (issue #36)", async () => {
    const { call } = discussion("Reading Responses", [
      { TopicId: 501, Name: "Reading response #1", DueDate: daysFromNow(3), IsHidden: false },
    ]);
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
    expect(items[0].url).toBe(`${BASE}/d2l/le/101/discussions/topics/501/View`);
  });

  it("excludes discussion topics with no due date, and hidden ones", async () => {
    const { call } = discussion("General", [
      { TopicId: 1, Name: "Undated chat", DueDate: null, IsHidden: false },
      { TopicId: 2, Name: "Hidden graded", DueDate: daysFromNow(1), IsHidden: true },
    ]);
    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
  });

  it("keeps other sources when the discussions fetch fails", async () => {
    const items = await due({
      "/discussions/forums/": new Error("network error"),
      "/dropbox/folders/": [folder(1, "HW", 1)],
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "assignment", title: "HW" });
  });

  it("excludes every topic inside a hidden forum, however visible the topic", async () => {
    const items = await due({
      "/discussions/forums/9/topics/": [{ TopicId: 55, Name: "Unreleased draft", DueDate: daysFromNow(2), IsHidden: false }],
      "/discussions/forums/10/topics/": [{ TopicId: 56, Name: "Reading response #3", DueDate: daysFromNow(2), IsHidden: false }],
      "/discussions/forums/": [
        { ForumId: 9, Name: "Instructor drafts", IsHidden: true },
        { ForumId: 10, Name: "Reading Responses", IsHidden: false },
      ],
    });
    expect(items.map((i) => i.title)).toEqual(["Reading response #3"]);
  });

  it("keeps other forums when one forum's topics fail to load", async () => {
    const items = await due({
      "/discussions/forums/9/topics/": forbidden(),
      "/discussions/forums/10/topics/": [{ TopicId: 20, Name: "Reading response #2", DueDate: daysFromNow(2), IsHidden: false }],
      "/discussions/forums/": [
        { ForumId: 9, Name: "No access" },
        { ForumId: 10, Name: "Reading Responses" },
      ],
    });
    expect(items.map((i) => i.title)).toEqual(["Reading response #2"]);
  });
});

/**
 * Issue #49: exams, labs, and hand-typed deadlines live only on the course
 * calendar. Brightspace also generates a calendar event for every dated
 * assignment, quiz, and discussion, so those must not appear twice.
 */
describe("get_upcoming_due_dates calendar events", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  const midterm = event(900, "Midterm", "2026-09-04T23:30:00.000Z", {
    EndDateTime: "2026-09-05T01:30:00.000Z", LocationName: "WTHR 200",
  });
  const hw4 = folder(44, "HW 4", 1);
  const hw4Event = event(901, "HW 4 - Due", daysFromNow(1), {
    IsAssociatedWithEntity: true,
    AssociatedEntity: { AssociatedEntityType: "D2L.LE.Dropbox.Dropbox", AssociatedEntityId: 44 },
  });

  it("lists a hand-made calendar event as type event with its end and location", async () => {
    const items = await due({ "/calendar/": page(midterm) });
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
    const items = await due({
      "/calendar/": page(hw4Event, midterm),
      "/dropbox/folders/": [hw4],
    });
    expect(items.map((i) => `${i.type}:${i.title}`)).toEqual([
      "assignment:HW 4",
      "event:Midterm",
    ]);
  });

  it("lists an end-date-only assignment once, not again as its Availability Ends event (#460)", async () => {
    const endsEvent = { ...hw4Event, CalendarEventId: 902, Title: "HW 4 - Availability Ends" };
    const items = await due({
      "/calendar/": page(endsEvent),
      "/dropbox/folders/": [{ ...hw4, DueDate: null, Availability: { StartDate: null, EndDate: hw4.DueDate } }],
    });
    expect(items.map((i) => `${i.type}:${i.title}`)).toEqual(["assignment:HW 4"]);
  });

  it.each(["single course", "batched courses", "batch fallback"] as const)(
    "skips calendar description rendering in due-date answers for %s",
    async (route) => {
      const render = vi.spyOn(htmlConverter, "convertHtmlToMarkdown");
      const raw = { ...midterm, OrgUnitId: COURSE_A.Id, Description: { Html: "<p>Bring a <b>calculator</b></p>" } };
      const { call, requested } = setup(path => {
        if (path.includes("/enrollments/")) {
          return route === "single course" ? enrollments(COURSE_A) : enrollments(COURSE_A, COURSE_B);
        }
        if (path.includes("/calendar/")) {
          if (route === "batch fallback" && path.includes("orgUnitIdsCSV")) return page();
          if (path.includes(`/${COURSE_B.Id}/`)) return page();
          return page(raw);
        }
        return [];
      });
      try {
        const [entry] = parse(await call({ daysAhead: 7 }));
        expect(entry).toMatchObject({ title: raw.Title, type: "event", courseId: COURSE_A.Id });
        expect(entry).not.toHaveProperty("description");
        expect(render).not.toHaveBeenCalled();
        expect(requested.filter(path => path.includes("/calendar/"))).toHaveLength(route === "batch fallback" ? 3 : 1);
      } finally {
        render.mockRestore();
      }
    }
  );

  it("keeps warning about a calendar source with an unreadable description", async () => {
    const result = await week({ "/calendar/": page({ ...midterm, Description: { Html: ["not a string"] } }) });

    expect(parse(result)).toEqual([]);
    expect(notice(result)).toContain("calendar");
  });

  it("omits location when the event has none", async () => {
    const [event] = await due({ "/calendar/": page({ ...midterm, LocationName: "" }) });
    expect(event).not.toHaveProperty("location");
  });

  it("excludes a calendar event that starts outside the window", async () => {
    const { call } = sources({
      "/calendar/": page({ ...midterm, StartDateTime: daysFromNow(20), EndDateTime: daysFromNow(20) }),
    });

    expect(parse(await call({ daysAhead: 7 }))).toEqual([]);
  });

  it("keeps a course's assignments when its calendar fetch fails", async () => {
    const items = await due({
      "/calendar/": forbidden(),
      "/dropbox/folders/": [hw4],
    });
    expect(items.map((i) => `${i.type}:${i.title}`)).toEqual(["assignment:HW 4"]);
  });

  it("asks the calendar for the tool's window in UTC", async () => {
    const { call, requested } = sources();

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
    const allDay = (CalendarEventId: number, Title: string, StartDay: string, EndDay: string | null) =>
      ({ ...midterm, CalendarEventId, Title, StartDateTime: null, EndDateTime: null, StartDay, EndDay });
    const { call } = sources({
      "/calendar/": page(
        allDay(900, "Project demo day", "2026-09-02T00:00:00.000Z", "2026-09-02T00:00:00.000Z"),
        allDay(902, "Last week's break", "2026-08-24T00:00:00.000Z", "2026-09-01T00:00:00.000Z"),
        allDay(903, "Next week's break", "2026-09-10T00:00:00.000Z", null),
      ),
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
    const { call } = sources({
      "/calendar/": { Objects: [{ ...midterm, StartDateTime: null, EndDateTime: null, StartDay: "2026-09-04" }] },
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
  it("walks every page of enrollments", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) {
        return path.includes("bookmark=b1")
          ? enrollmentPage(COURSE_B, true)
          : enrollmentPage(COURSE_A, true, "b1");
      }
      return path.includes(`/${COURSE_B.Id}/dropbox/`) ? [folder(9, "HW from the second page", 1)] : [];
    });

    const items = parse(await call({ daysAhead: 7 }));
    expect(items.map((i) => i.title)).toEqual(["HW from the second page"]);
  });

  it("honours a configured activeOnly:false instead of forcing isActive=true", async () => {
    const config = withFilter({ activeOnly: false });

    // Stand in for the server: isActive=true in the query really does withhold
    // the archived course, so a hardcoded filter loses it before any client
    // side filter can be asked about it.
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) {
        if (path.includes("isActive=true")) return { Items: [] };
        return { Items: [enrollmentItem(COURSE_B, false)] };
      }
      return path.includes("/dropbox/folders/") ? [folder(1, "Incomplete from last term", 1)] : [];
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

describe("get_upcoming_due_dates while sign-in is pending", () => {
  singleCourseAuthCases(setup, "dropbox", "/dropbox/folders/", { daysAhead: 7 });

  it("reports authPending when a forum's topics fail on a pending sign-in", async () => {
    const { call } = discussion("General", mfaPending());
    const result = await call({ daysAhead: 7, courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(body(result))).toBe(true);
    expect(notice(result)).toContain("Sign-in to Brightspace is still in progress");
  });

  it("keeps the other course's items when only one course's sign-in is pending", async () => {
    const result = await week({
      [`/${COURSE_B.Id}/`]: mfaPending(),
      "/dropbox/folders/": [folder(1, "HW 1", 1)],
    }, [COURSE_A, COURSE_B]);

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.map((i: any) => i.title)).toEqual(["HW 1"]);
    expect(notice(result)).toContain(String(COURSE_B.Id));
  });

  it("still returns a bare array when the only failure is non-auth (403)", async () => {
    const result = await week({
      [`/${COURSE_B.Id}/`]: forbidden(),
      "/dropbox/folders/": [folder(1, "HW 1", 1)],
    }, [COURSE_A, COURSE_B]);

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
  });

  it("still returns a bare array when a course's fetch fails over the network, not auth", async () => {
    const result = await week({ "/dropbox/folders/": new Error("network error") });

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
  const texts = (result: any): string => result.content.map((c: any) => c.text).join("\n");

  it("names the course and source when the dropbox route fails with a 5xx", async () => {
    const result = await week({
      [`/${COURSE_B.Id}/dropbox/folders/`]: serverError,
      "/dropbox/folders/": [folder(1, "HW 1", 1)],
    }, [COURSE_A, COURSE_B]);

    expect(result.isError).toBeUndefined();
    expect(body(result).map((i: any) => i.title)).toEqual(["HW 1"]);
    expect(notice(result)).toContain(`${COURSE_B.Id} (assignments)`);
    expect(notice(result)).not.toContain(String(COURSE_A.Id));
    expect(notice(result)).toContain("Do not report these as having nothing due");
  });

  it("names every source that failed over the network in one course", async () => {
    const result = await week({
      "/quizzes/": new Error("network error"), "/calendar/": new Error("network error"),
    });

    expect(body(result)).toEqual([]);
    expect(notice(result)).toContain(`${COURSE_A.Id} (quizzes, calendar)`);
  });

  it("reports discussions when one forum's topics fail with a 5xx", async () => {
    const result = await week({
      "/discussions/forums/9/topics/": serverError,
      "/discussions/forums/10/topics/": [{ TopicId: 20, Name: "Reading response #2", DueDate: daysFromNow(2), IsHidden: false }],
      "/discussions/forums/": [
        { ForumId: 9, Name: "Weekly posts" },
        { ForumId: 10, Name: "Reading Responses" },
      ],
    });

    expect(body(result).map((i: any) => i.title)).toEqual(["Reading response #2"]);
    expect(notice(result)).toContain(`${COURSE_A.Id} (discussions)`);
  });

  it("stays quiet about a 403, which means the tool is restricted in that course", async () => {
    const result = await week({
      [`/${COURSE_B.Id}/`]: forbidden(),
      "/discussions/forums/9/topics/": forbidden(),
      "/discussions/forums/": [{ ForumId: 9, Name: "No access" }],
    }, [COURSE_A, COURSE_B]);

    expect(body(result)).toEqual([]);
    expect(texts(result)).not.toContain("could not be read");
  });

  it("carries both notices when one course is pending sign-in and another failed", async () => {
    const result = await week({
      [`/${COURSE_A.Id}/`]: mfaPending(),
      [`/${COURSE_B.Id}/dropbox/folders/`]: serverError,
    }, [COURSE_A, COURSE_B]);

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
  courseFilterCases(setup, {
    args: { daysAhead: 7 }, empty: () => [], excludedId: String(COURSE_B.Id),
    warning: "Do not tell the user those courses have nothing due",
  });
});

/**
 * Every request waits at the API client's rate limiter, so a fan-out of one
 * calendar request per course and one topic request after another was most of
 * the time a student waited. The answer must not change, only the request count.
 */
describe("get_upcoming_due_dates request count", () => {
  const calendarEvent = (CalendarEventId: number, OrgUnitId: number, Title: string, days: number) => ({
    CalendarEventId, OrgUnitId, Title, Description: "", LocationName: "", AssociatedEntity: null,
    StartDateTime: daysFromNow(days), EndDateTime: daysFromNow(days),
  });

  const allCoursesPath = "/calendar/events/myEvents/?orgUnitIdsCSV=";
  const isAllCoursesCalendar = (path: string) => path.includes(allCoursesPath);
  const isPerCourseCalendar = (path: string) => /\/\d+\/calendar\/events\/myEvents\//.test(path);

  it("reads every course's calendar with one request and keeps each event with its course", async () => {
    const { call, requested } = sources({
      [allCoursesPath]: page(calendarEvent(1, COURSE_B.Id, "MA 261 exam", 2), calendarEvent(2, COURSE_A.Id, "CS 180 lab", 3)),
    }, [COURSE_A, COURSE_B]);

    const items = parse(await call({ daysAhead: 7 }));

    expect(items.map((i: any) => [i.type, i.title, i.courseId, i.courseName])).toEqual([
      ["event", "MA 261 exam", COURSE_B.Id, "MA 261"],
      ["event", "CS 180 lab", COURSE_A.Id, "CS 180"],
    ]);
    expect(requested.filter(isAllCoursesCalendar)).toHaveLength(1);
    expect(requested.filter(isPerCourseCalendar)).toEqual([]);
  });

  it("names only the course whose own calendar read failed when the all-courses read fails", async () => {
    const result = await week({
      [allCoursesPath]: serverError,
      [`/${COURSE_B.Id}/calendar/`]: serverError,
      [`/${COURSE_A.Id}/calendar/`]: page(calendarEvent(1, COURSE_A.Id, "CS 180 lab", 3)),
    }, [COURSE_A, COURSE_B]);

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
