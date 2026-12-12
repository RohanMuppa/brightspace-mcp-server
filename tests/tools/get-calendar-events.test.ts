import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { registerGetCalendarEvents } from "../../src/tools/get-calendar-events.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * Issue #49: the course calendar holds exams, labs, and hand-typed deadlines
 * that no other tool can see.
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

  registerGetCalendarEvents(server as any, apiClient as any, config);
  return { call: (args: unknown) => handler!(args), requested };
}

const enrollments = (...courses: Array<typeof COURSE_A>) => ({
  Items: courses.map((c) => ({
    OrgUnit: c,
    Access: { ClasslistRoleName: "Student", IsActive: true, LastAccessed: null },
  })),
});

const page = (...events: unknown[]) => ({ Objects: events, Next: null });

const parse = (result: any): any => JSON.parse(result.content[0].text);

function event(id: number, title: string, start: string, extra: Record<string, unknown> = {}) {
  return {
    CalendarEventId: id,
    Title: title,
    Description: "",
    StartDateTime: start,
    EndDateTime: start,
    LocationName: "",
    IsAssociatedWithEntity: false,
    AssociatedEntity: null,
    ...extra,
  };
}

const generated = (id: number, title: string, start: string) =>
  event(id, title, start, {
    IsAssociatedWithEntity: true,
    AssociatedEntity: { AssociatedEntityType: "D2L.LE.Quizzing.Quiz", AssociatedEntityId: 77 },
  });

describe("get_calendar_events", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the next seven days by default", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) {
        return page(
          event(1, "Lab 2", daysFromNow(6)),
          event(2, "Lab 3", daysFromNow(8)),
          event(3, "Lab 1", daysFromNow(-1))
        );
      }
      return [];
    });

    const events = parse(await call({}));
    expect(events.map((e: any) => e.title)).toEqual(["Lab 2"]);
  });

  it("returns one event with its course, times, location, description, and link", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) {
        return page(
          event(900, "Midterm", "2026-09-04T23:30:00.000Z", {
            EndDateTime: "2026-09-05T01:30:00.000Z",
            LocationName: "WTHR 200",
            Description: "<p>Bring a <strong>calculator</strong></p>",
          })
        );
      }
      return [];
    });

    expect(parse(await call({}))).toEqual([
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
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) {
        return page(event(5, "Review session", daysFromNow(1), { EndDateTime: null }));
      }
      return [];
    });

    const [only] = parse(await call({}));
    expect(Object.keys(only).sort()).toEqual(
      ["courseId", "courseName", "id", "start", "title", "url"]
    );
  });

  it("hides generated due-date events by default", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) {
        return page(event(1, "Midterm", daysFromNow(2)), generated(2, "Quiz 3 - Due", daysFromNow(3)));
      }
      return [];
    });

    const events = parse(await call({}));
    expect(events.map((e: any) => e.title)).toEqual(["Midterm"]);
  });

  it("shows generated events with generatedFrom when includeGenerated is true", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) {
        return page(generated(2, "Quiz 3 - Due", daysFromNow(3)));
      }
      return [];
    });

    const [only] = parse(await call({ includeGenerated: true }));
    expect(only.generatedFrom).toEqual({ type: "quiz", id: 77 });
  });

  it("rejects a malformed from with a message naming the format", async () => {
    const { call } = setup(() => []);

    const result = await call({ from: "next tuesday" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/ISO 8601/);
  });

  it("rejects a malformed to with a message naming the format", async () => {
    const { call } = setup(() => []);

    const result = await call({ to: "2026-13-45" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/ISO 8601/);
  });

  it("rejects a to earlier than from without querying Brightspace", async () => {
    const { call, requested } = setup(() => []);

    const result = await call({ from: daysFromNow(10), to: daysFromNow(1) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/before from/);
    expect(requested).toEqual([]);
  });

  it("explains that from defaults to now when only a past to is given", async () => {
    const { call, requested } = setup(() => []);

    const result = await call({ to: daysFromNow(-3) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/from defaults to now/);
    expect(requested).toEqual([]);
  });

  it("accepts a zero-length window", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) return page(event(1, "Final", daysFromNow(2)));
      return [];
    });

    const result = await call({ from: daysFromNow(2), to: daysFromNow(2) });
    expect(result.isError).toBeUndefined();
    expect(parse(result).map((e: any) => e.title)).toEqual(["Final"]);
  });

  it("uses an explicit from and to window", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) {
        return page(event(1, "Final", daysFromNow(30)), event(2, "Lab", daysFromNow(1)));
      }
      return [];
    });

    const events = parse(await call({ from: daysFromNow(29), to: daysFromNow(31) }));
    expect(events.map((e: any) => e.title)).toEqual(["Final"]);
  });

  it("merges every course's events sorted by start", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_A.Id}/calendar/`)) {
        return page(event(1, "A day 5", daysFromNow(5)), event(2, "A day 1", daysFromNow(1)));
      }
      if (path.includes(`/${COURSE_B.Id}/calendar/`)) {
        return page(event(3, "B day 3", daysFromNow(3)));
      }
      return [];
    });

    const events = parse(await call({}));
    expect(events.map((e: any) => e.title)).toEqual(["A day 1", "B day 3", "A day 5"]);
  });

  it("keeps the other courses when one course's calendar fails", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_A.Id}/calendar/`)) throw new Error("Forbidden");
      if (path.includes(`/${COURSE_B.Id}/calendar/`)) return page(event(3, "Lab", daysFromNow(3)));
      return [];
    });

    const result = await call({});
    expect(parse(result).map((e: any) => e.courseName)).toEqual(["MA 261"]);
    // Issue #262: the failed course is named, not silently dropped.
    expect(result.content).toHaveLength(2);
    expect(result.content[1].text).toContain(String(COURSE_A.Id));
    expect(result.content[1].text).not.toContain(String(COURSE_B.Id));
    expect(result.content[1].text).toContain("could not be read");
  });

  it("names a single requested course whose calendar fails instead of an empty list read as no events", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) throw new Error("503 Service Unavailable");
      return [];
    });

    const result = await call({ courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual([]);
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
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes("/calendar/")) return page(event(3, "Lab", daysFromNow(3)));
      return [];
    });

    const events = parse(await call({ courseId: COURSE_B.Id }));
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

    const calendarOf = (...events: unknown[]) =>
      setup((path) => {
        if (path.includes("/enrollments/")) return enrollments(COURSE_A);
        if (path.includes("/calendar/")) return page(...events);
        return [];
      });

    it("keeps an all-day event happening today, though its midnight start is past", async () => {
      const { call } = calendarOf(allDay(1, "Exam day", "2026-09-02T00:00:00.000Z", "2026-09-02T00:00:00.000Z"));

      expect(parse(await call({}))).toEqual([
        expect.objectContaining({ title: "Exam day", start: "2026-09-02T00:00:00.000Z", allDay: true }),
      ]);
    });

    it("keeps a multi-day all-day event that is still underway", async () => {
      const { call } = calendarOf(allDay(2, "Break", "2026-08-31T00:00:00.000Z", "2026-09-04T00:00:00.000Z"));

      expect(parse(await call({})).map((e: any) => e.title)).toEqual(["Break"]);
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
      expect(parse(await call({ from: lastMoment }))).toMatchObject([{ title: "Exam day" }]);
      const query = new URL(requested.find((p) => p.includes("/calendar/"))!, BASE).searchParams;
      expect(Date.parse(query.get("startDateTime")!)).toBeLessThanOrEqual(Date.parse(lastDay));
      expect(parse(await call({ from: midnight }))).toEqual([]);
    });

    it.each([
      ["America/Indiana/Indianapolis", "2026-12-11T05:00:00Z"],
      ["Asia/Tokyo", "2026-12-10T15:00:00Z"],
    ])("includes a day only once the window reaches its local start in %s", async (zone, midnight) => {
      vi.stubEnv("TZ", zone);
      const day = "2026-12-11T00:00:00.000Z";
      const { call, requested } = calendarOf(allDay(1, "Exam day", day, day), event(2, "Lab", midnight));
      const from = new Date(Date.parse(midnight) - 1).toISOString();
      expect(parse(await call({ from, to: from }))).toEqual([]);
      expect(parse(await call({ from: midnight, to: midnight })).map((e: any) => e.id).sort()).toEqual([1, 2]);
      const query = new URL(requested.at(-1)!, BASE).searchParams;
      expect(Date.parse(query.get("endDateTime")!)).toBeGreaterThanOrEqual(Date.parse(day));
    });

    it("drops an all-day event whose last day was yesterday", async () => {
      const { call } = calendarOf(allDay(3, "Old break", "2026-08-28T00:00:00.000Z", "2026-09-01T00:00:00.000Z"));

      expect(parse(await call({}))).toEqual([]);
    });

    it("still drops a timed event that started earlier today", async () => {
      const { call } = calendarOf(event(4, "Morning lab", "2026-09-02T08:00:00.000Z"));

      expect(parse(await call({}))).toEqual([]);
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

import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { ApiError } from "../../src/api/errors.js";

const mfaPending = () => new AuthProcessError("mfaPending", "MFA approval pending");
const notice = (result: any): string => result.content[1].text;

describe("get_calendar_events while sign-in is pending", () => {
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

    const result = await call({ courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(parse(result))).toBe(true);
    expect(parse(result)).toEqual([]);
    expect(notice(result)).toContain(String(COURSE_A.Id));
    expect(notice(result)).toContain("Approve the sign-in request");
  });

  it("reports authPending when the calendar route is rejected with 401", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes("/calendar/")) throw new ApiError(401, path, "expired");
      return [];
    });

    const result = await call({ courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(parse(result))).toBe(true);
    expect(notice(result)).toContain("Authentication expired");
  });

  it("keeps the other course's events when only one course's sign-in is pending", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_B.Id}/calendar/`)) throw mfaPending();
      if (path.includes(`/${COURSE_A.Id}/calendar/`)) return page(event(1, "Lab", daysFromNow(1)));
      return [];
    });

    const result = await call({});

    expect(result.isError).toBeUndefined();
    const parsed = parse(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.map((e: any) => e.title)).toEqual(["Lab"]);
    expect(notice(result)).toContain(String(COURSE_B.Id));
  });

  it("still returns a bare array when the only failure is non-auth", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_B.Id}/calendar/`)) throw new Error("Forbidden");
      if (path.includes(`/${COURSE_A.Id}/calendar/`)) return page(event(1, "Lab", daysFromNow(1)));
      return [];
    });

    const result = await call({});

    expect(result.isError).toBeUndefined();
    const parsed = parse(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(notice(result)).toContain(String(COURSE_B.Id));
  });

  it("names both the pending and the failed course when each happens", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_A.Id}/calendar/`)) throw mfaPending();
      if (path.includes(`/${COURSE_B.Id}/calendar/`)) throw new Error("500");
      return [];
    });

    const result = await call({});

    expect(parse(result)).toEqual([]);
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
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const withFilter = (filter: Partial<AppConfig["courseFilter"]>) =>
    ({ ...makeConfig(), courseFilter: { activeOnly: true, ...filter } }) as AppConfig;
  const twoCourses: Responder = (path) =>
    path.includes("/enrollments/") ? enrollments(COURSE_A, COURSE_B) : page();

  it("names an excluded course in the notice and does not query it", async () => {
    const { call, requested } = setup(twoCourses, withFilter({ excludeCourseIds: [COURSE_B.Id] }));

    const result = await call({});

    expect(Array.isArray(parse(result))).toBe(true);
    expect(result.content).toHaveLength(2);
    expect(result.content[1].text).toContain("D2L_EXCLUDE_COURSES");
    expect(result.content[1].text).toContain(`(${COURSE_B.Id})`);
    expect(result.content[1].text).toContain("Do not tell the user those courses have no events");
    expect(requested.some((p) => p.includes(`/${COURSE_B.Id}/`))).toBe(false);
  });

  it("names a course left out of D2L_INCLUDE_COURSES", async () => {
    const { call } = setup(twoCourses, withFilter({ includeCourseIds: [COURSE_A.Id] }));

    const result = await call({});

    expect(result.content[1].text).toContain("D2L_INCLUDE_COURSES");
    expect(result.content[1].text).toContain(`(${COURSE_B.Id})`);
  });

  it("adds nothing when the settings hide no course", async () => {
    const { call } = setup(twoCourses, withFilter({ excludeCourseIds: [999] }));

    const result = await call({});

    expect(result.content).toHaveLength(1);
  });

  it("adds nothing for a courseId, which bypasses the settings", async () => {
    const { call, requested } = setup(twoCourses, withFilter({ excludeCourseIds: [COURSE_B.Id] }));

    const result = await call({ courseId: COURSE_B.Id });

    expect(result.content).toHaveLength(1);
    expect(requested.some((p) => p.includes(`/${COURSE_B.Id}/`))).toBe(true);
  });

  it("does not count a course that only activeOnly removed", async () => {
    const { call } = setup((path) => {
      if (!path.includes("/enrollments/")) return page();
      const items = enrollments(COURSE_A, COURSE_B).Items;
      items[1].Access.IsActive = false;
      return { Items: items };
    }, withFilter({ excludeCourseIds: [COURSE_A.Id] }));

    const result = await call({});

    expect(result.content[1].text).toContain(`(${COURSE_A.Id})`);
    expect(result.content[1].text).not.toContain(String(COURSE_B.Id));
  });
});

describe("get_calendar_events request count", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads every course's calendar with one request", async () => {
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes("/calendar/events/myEvents/?orgUnitIdsCSV=")) {
        return page(
          event(1, "MA 261 exam", daysFromNow(2), { OrgUnitId: COURSE_B.Id }),
          event(2, "CS 180 lab", daysFromNow(3), { OrgUnitId: COURSE_A.Id })
        );
      }
      return [];
    });

    const events = parse(await call({}));

    expect(events.map((e: any) => [e.title, e.courseId])).toEqual([
      ["MA 261 exam", COURSE_B.Id],
      ["CS 180 lab", COURSE_A.Id],
    ]);
    expect(requested.filter((p) => p.includes("/calendar/"))).toHaveLength(1);
  });
});
