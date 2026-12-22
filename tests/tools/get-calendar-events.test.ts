import { event, page, calendarSources, courseFilterCases, singleCourseAuthCases } from "./calendar-fixtures.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { registerGetCalendarEvents } from "../../src/tools/get-calendar-events.js";
import {
  BASE, COURSE_A, COURSE_B, NOW, daysFromNow, useCourseClock, enrollments, mfaPending, body,
  notice, courseTool,
} from "./course-tool-fixtures.js";

/**
 * Issue #49: the course calendar holds exams, labs, and hand-typed deadlines
 * that no other tool can see.
 */

const setup = courseTool(registerGetCalendarEvents, true);

const sources = calendarSources(setup);

useCourseClock();

const generated = (id: number, title: string, start: string) =>
  event(id, title, start, {
    IsAssociatedWithEntity: true,
    AssociatedEntity: { AssociatedEntityType: "D2L.LE.Quizzing.Quiz", AssociatedEntityId: 77 },
  });

const calendarOf = (...events: unknown[]) => sources({ "/calendar/": page(...events) });

describe("get_calendar_events", () => {
  it("returns the next seven days by default", async () => {
    const { call } = calendarOf(
      event(1, "Lab 2", daysFromNow(6)),
      event(2, "Lab 3", daysFromNow(8)),
      event(3, "Lab 1", daysFromNow(-1))
    );

    const events = body(await call({}));
    expect(events.map((e: any) => e.title)).toEqual(["Lab 2"]);
  });

  it("returns one event with its course, times, location, description, and link", async () => {
    const { call } = calendarOf(
      event(900, "Midterm", "2026-09-04T23:30:00.000Z", {
        EndDateTime: "2026-09-05T01:30:00.000Z",
        LocationName: "WTHR 200",
        Description: "<p>Bring a <strong>calculator</strong></p>",
      })
    );

    expect(body(await call({}))).toEqual([
      {
        id: 900,
        title: "Midterm",
        courseId: 101,
        courseName: "CS 180",
        start: "2026-09-04T23:30:00.000Z",
        end: "2026-09-05T01:30:00.000Z",
        location: "WTHR 200",
        description: "Bring a **calculator**",
        url: `${BASE}/d2l/le/calendar/101`,
      },
    ]);
  });

  it("omits empty location, end, and description", async () => {
    const { call } = calendarOf(event(5, "Review session", daysFromNow(1), { EndDateTime: null }));

    const [only] = body(await call({}));
    expect(Object.keys(only).sort()).toEqual(
      ["courseId", "courseName", "id", "start", "title", "url"]
    );
  });

  it("hides generated due-date events by default", async () => {
    const { call } = calendarOf(event(1, "Midterm", daysFromNow(2)), generated(2, "Quiz 3 - Due", daysFromNow(3)));

    const events = body(await call({}));
    expect(events.map((e: any) => e.title)).toEqual(["Midterm"]);
  });

  it("shows generated events with generatedFrom when includeGenerated is true", async () => {
    const { call } = calendarOf(generated(2, "Quiz 3 - Due", daysFromNow(3)));

    const [only] = body(await call({ includeGenerated: true }));
    expect(only.generatedFrom).toEqual({ type: "quiz", id: 77 });
  });

  it.each([
    ["from", "next tuesday"],
    ["to", "2026-13-45"],
  ])("rejects a malformed %s with a message naming the format", async (field, value) => {
    const result = await setup(() => []).call({ [field]: value });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/ISO 8601/);
  });

  it.each([
    ["rejects a to earlier than from without querying Brightspace",
      { from: daysFromNow(10), to: daysFromNow(1) }, /before from/],
    ["explains that from defaults to now when only a past to is given",
      { to: daysFromNow(-3) }, /from defaults to now/],
  ])("%s", async (_title, args, message) => {
    const { call, requested } = setup(() => []);
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(message);
    expect(requested).toEqual([]);
  });

  it("accepts a zero-length window", async () => {
    const { call } = calendarOf(event(1, "Final", daysFromNow(2)));

    const result = await call({ from: daysFromNow(2), to: daysFromNow(2) });
    expect(result.isError).toBeUndefined();
    expect(body(result).map((e: any) => e.title)).toEqual(["Final"]);
  });

  it("uses an explicit from and to window", async () => {
    const { call } = calendarOf(event(1, "Final", daysFromNow(30)), event(2, "Lab", daysFromNow(1)));

    const events = body(await call({ from: daysFromNow(29), to: daysFromNow(31) }));
    expect(events.map((e: any) => e.title)).toEqual(["Final"]);
  });

  it("merges every course's events by start and preserves the original order and text for equal instants", async () => {
    const utcStart = "2026-09-04T23:30:00.000Z";
    const offsetStart = "2026-09-04T19:30:00.000-04:00";
    const { call } = sources({
      [`/${COURSE_A.Id}/calendar/`]: page(
        event(1, "A day 5", daysFromNow(5)),
        event(2, "A day 1", daysFromNow(1)),
        event(4, "A tie", utcStart)
      ),
      [`/${COURSE_B.Id}/calendar/`]: page(event(3, "B day 3", daysFromNow(3)), event(5, "B tie", offsetStart)),
    }, [COURSE_A, COURSE_B]);

    const events = body(await call({}));
    expect(events.map((e: any) => e.title)).toEqual(["A day 1", "A tie", "B tie", "B day 3", "A day 5"]);
    expect(events.slice(1, 3).map((e: any) => e.start)).toEqual([utcStart, offsetStart]);
  });

  it("keeps the other courses when one course's calendar fails", async () => {
    const { call } = sources({
      [`/${COURSE_A.Id}/calendar/`]: new Error("Forbidden"),
      [`/${COURSE_B.Id}/calendar/`]: page(event(3, "Lab", daysFromNow(3))),
    }, [COURSE_A, COURSE_B]);

    const result = await call({});
    expect(body(result).map((e: any) => e.courseName)).toEqual(["MA 261"]);
    // Issue #262: the failed course is named, not silently dropped.
    expect(result.content).toHaveLength(2);
    expect(result.content[1].text).toContain(String(COURSE_A.Id));
    expect(result.content[1].text).not.toContain(String(COURSE_B.Id));
    expect(result.content[1].text).toContain("could not be read");
  });

  it("names a single requested course whose calendar fails instead of an empty list read as no events", async () => {
    const { call } = sources({ "/calendar/": new Error("503 Service Unavailable") });

    const result = await call({ courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(body(result)).toEqual([]);
    expect(result.content[1].text).toContain(String(COURSE_A.Id));
    expect(result.content[1].text).toContain("Do not report");
  });

  it("adds no notice when every course's calendar loads", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      return page();
    });

    const result = await call({});
    expect(result.content).toHaveLength(1);
  });

  it("queries only the requested course when courseId is given", async () => {
    const { call, requested } = sources({ "/calendar/": page(event(3, "Lab", daysFromNow(3))) }, [COURSE_A, COURSE_B]);

    const events = body(await call({ courseId: COURSE_B.Id }));
    expect(events.map((e: any) => e.courseName)).toEqual(["MA 261"]);
    expect(requested.some((p) => p.includes(`/${COURSE_A.Id}/`))).toBe(false);
  });

  describe("all-day events (issue #221)", () => {
    beforeEach(() => {
      vi.stubEnv("TZ", "UTC");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // All-day events carry days in StartDay/EndDay and no StartDateTime.
    const allDay = (id: number, title: string, startDay: string, endDay: string | null) =>
      event(id, title, "", { StartDateTime: null, EndDateTime: null, StartDay: startDay, EndDay: endDay });

    it("keeps an all-day event happening today, though its midnight start is past", async () => {
      const { call } = calendarOf(allDay(1, "Exam day", "2026-09-02T00:00:00.000Z", "2026-09-02T00:00:00.000Z"));

      expect(body(await call({}))).toEqual([
        expect.objectContaining({ title: "Exam day", start: "2026-09-02T00:00:00.000Z", allDay: true }),
      ]);
    });

    it("keeps a multi-day all-day event that is still underway", async () => {
      const { call } = calendarOf(allDay(2, "Break", "2026-08-31T00:00:00.000Z", "2026-09-04T00:00:00.000Z"));

      expect(body(await call({})).map((e: any) => e.title)).toEqual(["Break"]);
    });

    it.each([
      ["America/Indiana/Indianapolis", "2026-12-11", "2026-12-12T05:00:00Z"],
      ["America/Indiana/Indianapolis", "2026-03-08", "2026-03-09T04:00:00Z"],
      ["America/Indiana/Indianapolis", "2026-11-01", "2026-11-02T05:00:00Z"],
      ["UTC", "2026-12-11", "2026-12-12T00:00:00Z"],
      ["Asia/Tokyo", "2026-12-11", "2026-12-11T15:00:00Z"],
    ])("keeps the last day until midnight in %s on %s", async (zone, day, midnight) => {
      vi.stubEnv("TZ", zone);
      const lastDay = day + "T00:00:00.000Z";
      const { call, requested } = calendarOf(allDay(1, "Exam day", lastDay, null));
      const lastMoment = new Date(Date.parse(midnight) - 1).toISOString();
      expect(body(await call({ from: lastMoment }))).toMatchObject([{ title: "Exam day" }]);
      const query = new URL(requested.find((p) => p.includes("/calendar/"))!, BASE).searchParams;
      expect(Date.parse(query.get("startDateTime")!)).toBeLessThanOrEqual(Date.parse(lastDay));
      expect(body(await call({ from: midnight }))).toEqual([]);
    });

    it.each([
      ["America/Indiana/Indianapolis", "2026-12-11T05:00:00Z"],
      ["Asia/Tokyo", "2026-12-10T15:00:00Z"],
    ])("includes a day only once the window reaches its local start in %s", async (zone, midnight) => {
      vi.stubEnv("TZ", zone);
      const day = "2026-12-11T00:00:00.000Z";
      const { call, requested } = calendarOf(allDay(1, "Exam day", day, day), event(2, "Lab", midnight));
      const from = new Date(Date.parse(midnight) - 1).toISOString();
      expect(body(await call({ from, to: from }))).toEqual([]);
      expect(body(await call({ from: midnight, to: midnight })).map((e: any) => e.id).sort()).toEqual([1, 2]);
      const query = new URL(requested.at(-1)!, BASE).searchParams;
      expect(Date.parse(query.get("endDateTime")!)).toBeGreaterThanOrEqual(Date.parse(day));
    });

    it("drops an all-day event whose last day was yesterday", async () => {
      const { call } = calendarOf(allDay(3, "Old break", "2026-08-28T00:00:00.000Z", "2026-09-01T00:00:00.000Z"));

      expect(body(await call({}))).toEqual([]);
    });

    it("still drops a timed event that started earlier today", async () => {
      const { call } = calendarOf(event(4, "Morning lab", "2026-09-02T08:00:00.000Z"));

      expect(body(await call({}))).toEqual([]);
    });

    it("asks the calendar from a day back so today's all-day events come back", async () => {
      const { call, requested } = calendarOf();

      await call({});
      const calendar = requested.find((p) => p.includes("/calendar/"))!;
      const query = new URL(calendar, BASE).searchParams;
      expect(Date.parse(query.get("startDateTime")!)).toBeLessThanOrEqual(NOW.getTime() - 24 * 60 * 60 * 1000);
    });
  });
});

/**
 * A sign-in that has not finished is not an empty calendar. AGENTS.md forbids
 * turning a previously successful response into an error, so the tool keeps
 * the bare-array shape it always returns and adds the authPending notice as a
 * second content block instead of changing content[0]'s shape.
 */

describe("get_calendar_events while sign-in is pending", () => {
  singleCourseAuthCases(setup, "calendar", "/calendar/", {});

  it("keeps the other course's events when only one course's sign-in is pending", async () => {
    const { call } = sources({
      [`/${COURSE_B.Id}/calendar/`]: mfaPending(),
      [`/${COURSE_A.Id}/calendar/`]: page(event(1, "Lab", daysFromNow(1))),
    }, [COURSE_A, COURSE_B]);

    const result = await call({});

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.map((e: any) => e.title)).toEqual(["Lab"]);
    expect(notice(result)).toContain(String(COURSE_B.Id));
  });

  it("still returns a bare array when the only failure is non-auth", async () => {
    const { call } = sources({
      [`/${COURSE_B.Id}/calendar/`]: new Error("Forbidden"),
      [`/${COURSE_A.Id}/calendar/`]: page(event(1, "Lab", daysFromNow(1))),
    }, [COURSE_A, COURSE_B]);

    const result = await call({});

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(notice(result)).toContain(String(COURSE_B.Id));
  });

  it("names both the pending and the failed course when each happens", async () => {
    const { call } = sources({
      [`/${COURSE_A.Id}/calendar/`]: mfaPending(),
      [`/${COURSE_B.Id}/calendar/`]: new Error("500"),
    }, [COURSE_A, COURSE_B]);

    const result = await call({});

    expect(body(result)).toEqual([]);
    expect(notice(result)).toContain("Sign-in to Brightspace is still in progress");
    expect(notice(result)).toContain(`(${COURSE_A.Id})`);
    expect(notice(result)).toContain(`(${COURSE_B.Id}) could not be read`);
  });
});

/**
 * D2L_CURRENT_ONLY, D2L_INCLUDE_COURSES and D2L_EXCLUDE_COURSES remove courses
 * the agent cannot know about. A removed course must be named, not read as a
 * course with no events (#496).
 */
describe("get_calendar_events courses hidden by the course settings", () => {
  courseFilterCases(setup, {
    args: {}, empty: () => page(), excludedId: `(${COURSE_B.Id})`,
    warning: "Do not tell the user those courses have no events",
  });
});

describe("get_calendar_events request count", () => {
  it("reads every course's calendar with one request", async () => {
    const { call, requested } = sources({
      "/calendar/events/myEvents/?orgUnitIdsCSV=": page(
        event(1, "MA 261 exam", daysFromNow(2), { OrgUnitId: COURSE_B.Id }),
        event(2, "CS 180 lab", daysFromNow(3), { OrgUnitId: COURSE_A.Id })
      ),
    }, [COURSE_A, COURSE_B]);

    const events = body(await call({}));

    expect(events.map((e: any) => [e.title, e.courseId])).toEqual([
      ["MA 261 exam", COURSE_B.Id],
      ["CS 180 lab", COURSE_A.Id],
    ]);
    expect(requested.filter((p) => p.includes("/calendar/"))).toHaveLength(1);
  });
});
