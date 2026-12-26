import { describe, it, expect } from "vitest";
import { applyCourseFilter } from "../../src/utils/course-filter.js";
import type { CourseFilterConfig } from "../../src/types/index.js";

/**
 * D2L answers every content endpoint on a closed course with 403, and it tells
 * you in advance which ones those are. Access.IsActive is about the enrollment,
 * so it stays true for a course that ended two years ago. Access.CanAccess is
 * about the course, and it goes false the moment the term closes.
 *
 * Measured on a live Purdue account: 44 active enrollments, 31 of them closed
 * past semesters. Filtering on IsActive alone kept all 44 and spent roughly 70
 * percent of every all-courses fan-out on requests that could only ever 403.
 */

const course = (id: number, isActive: boolean, canAccess?: boolean) =>
  ({ id, isActive, ...(canAccess === undefined ? {} : { canAccess }) });

describe("closed courses", () => {
  // Still enrolled in both terms, but only the first is open.
  const terms = () => [course(1, true, true), course(2, true, false)];
  const filter = (courses = terms(), options: Partial<CourseFilterConfig> = {}) =>
    applyCourseFilter(courses, { activeOnly: true, ...options });

  it("drops a course the tenant says cannot be accessed", () => {
    expect(filter().map((c) => c.id)).toEqual([1]);
  });

  it("keeps a course when canAccess is absent, since unknown is not denied", () => {
    // Older tenants may not send the field.
    expect(filter([course(1, true), course(2, true)])).toHaveLength(2);
  });

  it("still respects activeOnly false, which asks for everything", () => {
    expect(filter([course(1, true, true), course(2, false, false)], { activeOnly: false })).toHaveLength(2);
  });

  it("does not resurrect a closed course through the include list", () => {
    // The active check runs first. Passing courseId to the tool bypasses the filter entirely.
    expect(filter(terms(), { includeCourseIds: [2] })).toEqual([]);
  });

  it("returns a closed course when the caller asks for everything by id", () => {
    const result = filter(terms(), { activeOnly: false, includeCourseIds: [2] });
    expect(result.map((c) => c.id)).toEqual([2]);
  });

  it("still drops an inactive enrollment", () => {
    expect(filter([course(1, true, true), course(2, false, true)]).map((c) => c.id)).toEqual([1]);
  });

  it("reproduces the measured Purdue split", () => {
    const courses = [
      ...Array.from({ length: 13 }, (_, i) => course(100 + i, true, true)),
      ...Array.from({ length: 31 }, (_, i) => course(200 + i, true, false)),
    ];

    expect(courses).toHaveLength(44);
    expect(filter(courses)).toHaveLength(13);
  });
});

