import { expect, it } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { COURSE_A, COURSE_B, body, daysFromNow, enrollments, mfaPending, notice, withFilter, type courseTool } from "./course-tool-fixtures.js";

type Setup = ReturnType<typeof courseTool>;

export const folder = (Id: number, Name: string, days: number | null, extra: object = {}) =>
  ({ Id, Name, DueDate: days === null ? null : daysFromNow(days), IsHidden: false, ...extra });
export const dueQuiz = (QuizId: number, Name: string, days: number | null) =>
  ({ QuizId, Name, StartDate: null, EndDate: null, DueDate: days === null ? null : daysFromNow(days), IsActive: true });

export const page = (...Objects: unknown[]) => ({ Objects, Next: null });
export const event = (CalendarEventId: number, Title: string, start: string, extra: object = {}) => ({
  CalendarEventId, Title, Description: "", StartDateTime: start, EndDateTime: start,
  LocationName: "", IsAssociatedWithEntity: false, AssociatedEntity: null, ...extra,
});

// Match the first path fragment, so a course-specific response can override the general one.
export function calendarSources(setup: Setup) {
  return (routes: Record<string, unknown> = {}, courses = [COURSE_A]) => setup(path => {
    if (path.includes("/enrollments/")) return enrollments(...courses);
    for (const [fragment, response] of Object.entries(routes)) {
      if (!path.includes(fragment)) continue;
      const value = typeof response === "function" ? response(path) : response;
      if (value instanceof Error) throw value;
      return value;
    }
    return [];
  });
}

export function singleCourseAuthCases(setup: Setup, source: string, route: string, args: object) {
  it("reports authPending for a single course instead of an empty list read as success", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      throw mfaPending();
    });

    const result = await call({ ...args, courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(body(result))).toBe(true);
    expect(body(result)).toEqual([]);
    expect(notice(result)).toContain(String(COURSE_A.Id));
    expect(notice(result)).toContain("Approve the sign-in request");
  });

  it(`reports authPending when the ${source} route is rejected with 401`, async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.includes(route)) throw new ApiError(401, path, "expired");
      return [];
    });

    const result = await call({ ...args, courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(body(result))).toBe(true);
    expect(notice(result)).toContain("Authentication expired");
  });
}

interface FilterCases {
  args: object;
  empty: () => unknown;
  excludedId: string;
  warning: string;
}

export function courseFilterCases(setup: Setup, { args, empty, excludedId, warning }: FilterCases) {
  const twoCourses = (path: string) => path.includes("/enrollments/") ? enrollments(COURSE_A, COURSE_B) : empty();

  it("names an excluded course in the notice and does not query it", async () => {
    const { call, requested } = setup(twoCourses, withFilter({ excludeCourseIds: [COURSE_B.Id] }));

    const result = await call(args);

    expect(Array.isArray(body(result))).toBe(true);
    expect(result.content).toHaveLength(2);
    expect(result.content[1].text).toContain("D2L_EXCLUDE_COURSES");
    expect(result.content[1].text).toContain(excludedId);
    expect(result.content[1].text).toContain(warning);
    expect(requested.some((p) => p.includes(`/${COURSE_B.Id}/`))).toBe(false);
  });

  it("names a course left out of D2L_INCLUDE_COURSES", async () => {
    const { call } = setup(twoCourses, withFilter({ includeCourseIds: [COURSE_A.Id] }));

    const result = await call(args);

    expect(result.content[1].text).toContain("D2L_INCLUDE_COURSES");
    expect(result.content[1].text).toContain(`(${COURSE_B.Id})`);
  });

  it("adds nothing when the settings hide no course", async () => {
    const { call } = setup(twoCourses, withFilter({ excludeCourseIds: [999] }));

    const result = await call(args);

    expect(result.content).toHaveLength(1);
  });

  it("adds nothing for a courseId, which bypasses the settings", async () => {
    const { call, requested } = setup(twoCourses, withFilter({ excludeCourseIds: [COURSE_B.Id] }));

    const result = await call({ ...args, courseId: COURSE_B.Id });

    expect(result.content).toHaveLength(1);
    expect(requested.some((p) => p.includes(`/${COURSE_B.Id}/`))).toBe(true);
  });

  it("does not count a course that only activeOnly removed", async () => {
    const { call } = setup((path) => {
      if (!path.includes("/enrollments/")) return empty();
      const items = enrollments(COURSE_A, COURSE_B).Items;
      items[1].Access.IsActive = false;
      return { Items: items };
    }, withFilter({ excludeCourseIds: [COURSE_A.Id] }));

    const result = await call(args);

    expect(result.content[1].text).toContain(`(${COURSE_A.Id})`);
    expect(result.content[1].text).not.toContain(String(COURSE_B.Id));
  });
}

