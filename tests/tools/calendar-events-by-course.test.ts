import { describe, it, expect, vi } from "vitest";
import { fetchCalendarEventsByCourse, fetchCourseCalendarEvents } from "../../src/tools/calendar-events.js";
import type { CourseRef } from "../../src/tools/resolve-courses.js";

/**
 * One all-courses calendar request stands in for one request per course, but
 * never at the price of an event going missing: whenever the all-courses
 * answer cannot be trusted, each course is read on its own route.
 */

const BASE = "https://brightspace.example.edu";
const FROM = new Date("2026-09-02T12:00:00.000Z").getTime();
const TO = FROM + 7 * 24 * 60 * 60 * 1000;

const course = (id: number, name: string | null = `Course ${id}`): CourseRef => ({ id, name });

function raw(id: number, orgUnitId: number | undefined, title: string, startDay = 3) {
  return {
    CalendarEventId: id,
    ...(orgUnitId === undefined ? {} : { OrgUnitId: orgUnitId }),
    Title: title,
    Description: "",
    StartDateTime: `2026-09-0${startDay}T15:00:00.000Z`,
    EndDateTime: `2026-09-0${startDay}T16:00:00.000Z`,
    LocationName: "",
    AssociatedEntity: null,
  };
}

const page = (...events: unknown[]) => ({ Objects: events, Next: null });

function setup(respond: (path: string) => unknown) {
  const requested: string[] = [];
  const apiClient = {
    le: (orgUnitId: number, p: string) => `/d2l/api/le/1.0/${orgUnitId}${p}`,
    leGlobal: (p: string) => `/d2l/api/le/1.0${p}`,
    get: vi.fn(async (path: string) => {
      requested.push(path);
      return respond(path);
    }),
  };
  return { apiClient: apiClient as any, requested };
}

const settle = async (promises: Map<number, Promise<unknown>>) =>
  Object.fromEntries(
    await Promise.all(
      [...promises].map(async ([id, promise]) => [
        id,
        await promise.then(
          (events) => ({ events }),
          (error) => ({ error })
        ),
      ])
    )
  ) as Record<number, { events?: any[]; error?: any }>;

describe("fetchCalendarEventsByCourse", () => {
  it("reads several courses with one request and files each event under its course", async () => {
    const { apiClient, requested } = setup(() =>
      page(raw(1, 101, "Midterm"), raw(2, 202, "Lab"), raw(3, 101, "Review session", 4))
    );

    const byCourse = await settle(
      fetchCalendarEventsByCourse(apiClient, BASE, [course(101), course(202), course(303)], FROM, TO)
    );

    expect(requested).toHaveLength(1);
    expect(requested[0]).toContain("/d2l/api/le/1.0/calendar/events/myEvents/?orgUnitIdsCSV=101,202,303&");
    expect(byCourse[101].events!.map((e) => e.title)).toEqual(["Midterm", "Review session"]);
    expect(byCourse[202].events!.map((e) => e.title)).toEqual(["Lab"]);
    // The batch answered, so a course with no events has none.
    expect(byCourse[303].events).toEqual([]);
    expect(byCourse[101].events![0]).toMatchObject({ courseId: 101, courseName: "Course 101" });
  });

  it("applies the exact window to events, as the per-course read does", async () => {
    const { apiClient } = setup(() => page(raw(1, 101, "Too late", 9), raw(2, 101, "In window", 4)));

    const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, [course(101), course(202)], FROM, TO));

    expect(byCourse[101].events!.map((e) => e.title)).toEqual(["In window"]);
  });

  it("ignores an event of a course nobody asked about", async () => {
    const { apiClient } = setup(() => page(raw(1, 999, "Someone else's"), raw(2, 101, "Mine")));

    const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, [course(101), course(202)], FROM, TO));

    expect(byCourse[101].events!.map((e) => e.title)).toEqual(["Mine"]);
    expect(byCourse[202].events).toEqual([]);
  });

  it("asks for a single course on its own route", async () => {
    const { apiClient, requested } = setup(() => page(raw(1, undefined, "Midterm")));

    const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, [course(101)], FROM, TO));

    expect(requested).toHaveLength(1);
    expect(requested[0]).toContain("/d2l/api/le/1.0/101/calendar/events/myEvents/");
    expect(requested[0]).not.toContain("orgUnitIdsCSV");
    expect(byCourse[101].events!.map((e) => e.title)).toEqual(["Midterm"]);
  });

  it("splits a long course list into requests of 25 courses", async () => {
    const courses = Array.from({ length: 30 }, (_, i) => course(1000 + i));
    const { apiClient, requested } = setup(() => page(raw(1, 1000, "First"), raw(2, 1029, "Last")));

    const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, courses, FROM, TO));

    expect(requested).toHaveLength(2);
    expect(requested[0].match(/orgUnitIdsCSV=([\d,]+)&/)![1].split(",")).toHaveLength(25);
    expect(requested[1].match(/orgUnitIdsCSV=([\d,]+)&/)![1].split(",")).toHaveLength(5);
    expect(byCourse[1000].events!.map((e) => e.title)).toEqual(["First"]);
    expect(byCourse[1029].events!.map((e) => e.title)).toEqual(["Last"]);
  });

  describe("when the all-courses answer cannot be trusted", () => {
    const perCourse = (path: string) => /\/\d+\/calendar\/events\/myEvents\//.test(path);
    const courseOf = (path: string) => Number(path.match(/\/(\d+)\/calendar/)![1]);

    it("reads each course on its own when the all-courses request fails", async () => {
      const { apiClient, requested } = setup((path) => {
        if (!perCourse(path)) throw Object.assign(new Error("Server error"), { status: 500 });
        return page(raw(courseOf(path), undefined, `Event of ${courseOf(path)}`));
      });

      const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, [course(101), course(202)], FROM, TO));

      expect(requested.filter(perCourse)).toHaveLength(2);
      expect(byCourse[101].events!.map((e) => e.title)).toEqual(["Event of 101"]);
      expect(byCourse[202].events!.map((e) => e.title)).toEqual(["Event of 202"]);
    });

    it("reports a failure only for the course whose own read failed", async () => {
      const { apiClient } = setup((path) => {
        if (!perCourse(path)) throw Object.assign(new Error("Server error"), { status: 500 });
        if (courseOf(path) === 202) throw Object.assign(new Error("Forbidden"), { status: 403 });
        return page(raw(1, undefined, "Midterm"));
      });

      const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, [course(101), course(202)], FROM, TO));

      expect(byCourse[101].events!.map((e) => e.title)).toEqual(["Midterm"]);
      expect(byCourse[202].error).toMatchObject({ status: 403 });
    });

    it("never takes an empty answer for 'no events' until a course's own route agrees", async () => {
      const { apiClient, requested } = setup((path) =>
        perCourse(path) && courseOf(path) === 202 ? page(raw(7, undefined, "Exam")) : page()
      );

      const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, [course(202), course(101)], FROM, TO));

      // The batch, the first course's own route, then the rest. The first course's answer is reused.
      expect(requested.filter(perCourse).map(courseOf).sort()).toEqual([101, 202]);
      expect(requested).toHaveLength(3);
      expect(byCourse[101].events).toEqual([]);
      expect(byCourse[202].events!.map((e) => e.title)).toEqual(["Exam"]);
    });

    it("reads the other courses on their own when the course that confirms the empty answer fails", async () => {
      const { apiClient, requested } = setup((path) => {
        if (!perCourse(path)) return page();
        if (courseOf(path) === 101) throw Object.assign(new Error("Forbidden"), { status: 403 });
        return page(raw(7, undefined, "Exam"));
      });

      const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, [course(101), course(202)], FROM, TO));

      expect(byCourse[101].error).toMatchObject({ status: 403 });
      expect(byCourse[202].events!.map((e) => e.title)).toEqual(["Exam"]);
      expect(requested).toHaveLength(3);
      expect(requested.filter((p) => perCourse(p) && courseOf(p) === 101)).toHaveLength(1);
    });

    it("reads each course on its own when an event has no course to be filed under", async () => {
      const { apiClient, requested } = setup((path) =>
        perCourse(path) ? page() : page(raw(1, 101, "Midterm"), raw(2, undefined, "Orphan"))
      );

      const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, [course(101), course(202)], FROM, TO));

      expect(requested.filter(perCourse)).toHaveLength(2);
      expect(byCourse[101].events).toEqual([]);
    });
  });

  describe("when nothing is on the calendar", () => {
    const thirteen = Array.from({ length: 13 }, (_, i) => course(100 + i));
    const perCourse = (path: string) => /\/\d+\/calendar\/events\/myEvents\//.test(path);

    it("confirms an empty all-courses answer with one course's own route, so 13 courses take 2 requests", async () => {
      const { apiClient, requested } = setup(() => page());

      const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, thirteen, FROM, TO));

      expect(requested).toHaveLength(2);
      expect(requested.filter(perCourse)).toHaveLength(1);
      expect(requested.filter(perCourse)[0]).toContain("/d2l/api/le/1.0/100/calendar/events/myEvents/");
      for (const c of thirteen) expect(byCourse[c.id].events).toEqual([]);
    });

    it("confirms each batch of 25 on its own, so 30 courses take 4 requests", async () => {
      const thirty = Array.from({ length: 30 }, (_, i) => course(1000 + i));
      const { apiClient, requested } = setup(() => page());

      const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, thirty, FROM, TO));

      expect(requested).toHaveLength(4);
      for (const c of thirty) expect(byCourse[c.id].events).toEqual([]);
    });

    it("falls back to every course when the confirming course has events the batch left out", async () => {
      const respond = (path: string) =>
        perCourse(path) && path.includes("/100/") ? page(raw(7, undefined, "Exam")) : page();
      const { apiClient, requested } = setup(respond);

      const byCourse = await settle(fetchCalendarEventsByCourse(apiClient, BASE, thirteen, FROM, TO));

      // The batch, then each of the 13 courses once: the confirming course is not read twice.
      expect(requested).toHaveLength(14);
      expect(byCourse[100].events!.map((e) => e.title)).toEqual(["Exam"]);
    });

    it.each([
      ["an empty batch that is confirmed", () => page()],
      [
        "an empty batch that is contradicted",
        (path: string) => (perCourse(path) && /\/10[07]\//.test(path) ? page(raw(7, undefined, "Exam")) : page()),
      ],
      [
        "a failed batch",
        (path: string) => {
          if (!perCourse(path)) throw Object.assign(new Error("Server error"), { status: 500 });
          return /\/105\//.test(path) ? page(raw(8, undefined, "Lab")) : page();
        },
      ],
    ])("answers what reading each course alone answers, for %s", async (_name, respond) => {
      const grouped = await settle(
        fetchCalendarEventsByCourse(setup(respond).apiClient, BASE, thirteen, FROM, TO)
      );
      const alone = setup(respond);
      const each = Object.fromEntries(
        await Promise.all(
          thirteen.map(async (c) => [c.id, { events: await fetchCourseCalendarEvents(alone.apiClient, BASE, c, FROM, TO) }])
        )
      );

      expect(grouped).toEqual(each);
    });
  });
});
