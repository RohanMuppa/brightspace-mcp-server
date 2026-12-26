/**
 * Unit tests for applyCourseFilter, with particular focus on the currentOnly
 * date-window filter. activeOnly/includeCourseIds/excludeCourseIds are also
 * covered here for interaction with currentOnly; canAccess has its own
 * dedicated coverage in course-filter-access.test.ts.
 *
 * Adapted from LunaParker/brightspace-mcp-server (MIT), tests/utils/course-filter.test.ts,
 * with the "both dates null" case corrected to match the documented behavior
 * (undated org units are excluded from currentOnly, not treated as open-ended).
 */

import { describe, it, expect } from "vitest";
import { applyCourseFilter, coursesHiddenBySettings } from "../../src/utils/course-filter.js";
import type { CourseFilterConfig } from "../../src/types/index.js";

const NOW = Date.parse("2026-04-10T12:00:00.000Z");
const cfg = (overrides: Partial<CourseFilterConfig> = {}): CourseFilterConfig =>
  ({ activeOnly: false, currentOnly: false, ...overrides });

function course(id: number, name: string, startDate: string | null, endDate: string | null, isActive = true) {
  return { id, name, isActive, startDate, endDate };
}

const sampleCourses = [
  course(1, "Past term (Fall 2022)", "2022-09-03T04:00:00.000Z", "2022-12-18T04:59:59.000Z"),
  course(2, "Current term (Winter 2026)", "2026-01-12T05:00:00.000Z", "2026-05-01T04:59:59.000Z"),
  course(3, "Future term (Fall 2026)", "2026-09-01T04:00:00.000Z", "2026-12-18T04:59:59.000Z"),
  course(4, "Undated org unit (Academic Integrity)", null, null),
  course(5, "Inactive past course", "2021-01-01T00:00:00.000Z", "2021-04-30T00:00:00.000Z", false),
  course(6, "Active course, open-ended start", null, "2027-12-31T00:00:00.000Z"),
  course(7, "Active course, open-ended end", "2026-01-01T00:00:00.000Z", null),
];

const ids = (filters?: Partial<CourseFilterConfig>) =>
  applyCourseFilter(sampleCourses, cfg(filters), NOW).map((c) => c.id);

describe("applyCourseFilter", () => {
  describe("with all filters disabled", () => {
    it("returns every course untouched", () => {
      expect(ids()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });
  });

  describe("activeOnly", () => {
    it("drops inactive enrollments", () => {
      // Only course 5 is inactive
      expect(ids({ activeOnly: true }).sort()).toEqual([1, 2, 3, 4, 6, 7]);
    });
  });

  describe("currentOnly", () => {
    it("drops past and future term courses, and undated org units", () => {
      // Expected to keep:
      //   2 (Winter 2026, in window)
      //   6 (no start, end in 2027)
      //   7 (start in 2026-01, no end)
      // NOT 1 (2022 ended), NOT 3 (2026-09 not started),
      // NOT 4 (both dates null -- undated org unit, not a real course),
      // NOT 5 (2021 ended -- window doesn't care that it's inactive too)
      expect(ids({ currentOnly: true }).sort()).toEqual([2, 6, 7]);
    });

    const start = "2025-01-01T00:00:00.000Z";
    it.each([
      ["excludes a course with both start and end dates null", course(4, "Academic Integrity", null, null), 0],
      ["keeps a course whose endDate is exactly now", course(100, "ends exactly now", start, new Date(NOW).toISOString()), 1],
      ["drops a course whose endDate is 1 ms before now", course(101, "just ended", start, new Date(NOW - 1).toISOString()), 0],
      ["ignores malformed dates gracefully (treats as open-ended)", course(200, "garbage dates", "not-a-date", "also-garbage"), 1],
    ])("%s", (_, input, count) => {
      expect(applyCourseFilter([input], cfg({ currentOnly: true }), NOW)).toHaveLength(count);
    });

    it("defaults to false — does not change behavior when omitted", () => {
      expect(ids()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });

    it("stacks with activeOnly: drops inactive, out-of-window, and undated courses", () => {
      // Start from activeOnly: [1,2,3,4,6,7], then currentOnly drops 1, 3, 4
      expect(ids({ activeOnly: true, currentOnly: true }).sort()).toEqual([2, 6, 7]);
    });
  });

  describe("includeCourseIds", () => {
    it("keeps only whitelisted course IDs", () => {
      expect(ids({ includeCourseIds: [2, 4] }).sort()).toEqual([2, 4]);
    });

    it("applies after activeOnly and currentOnly (an excluded ID stays excluded)", () => {
      // 4 was already dropped by currentOnly, so only 2 survives.
      expect(ids({ activeOnly: true, currentOnly: true, includeCourseIds: [2, 4] })).toEqual([2]);
    });
  });

  describe("excludeCourseIds", () => {
    it("drops blacklisted course IDs", () => {
      expect(ids({ excludeCourseIds: [4, 6] }).sort()).toEqual([1, 2, 3, 5, 7]);
    });
  });
});

describe("coursesHiddenBySettings", () => {
  const hidden = (config: CourseFilterConfig) =>
    coursesHiddenBySettings(sampleCourses, applyCourseFilter(sampleCourses, config, NOW), config, NOW);

  it("returns null when no course setting is on", () => {
    expect(hidden(cfg({ activeOnly: true }))).toBeNull();
  });

  it("names the courses D2L_CURRENT_ONLY removed, and not those activeOnly removed", () => {
    // Course 5 is inactive: activeOnly hides it, which the caller can lift, so
    // it is not reported as hidden by the settings.
    expect(hidden(cfg({ activeOnly: true, currentOnly: true }))).toEqual({
      settings: ["D2L_CURRENT_ONLY"],
      ids: [1, 3, 4],
    });
  });

  it("names every setting in effect and the courses they removed together", () => {
    expect(hidden(cfg({ includeCourseIds: [2, 3, 6], excludeCourseIds: [3] }))).toEqual({
      settings: ["D2L_INCLUDE_COURSES", "D2L_EXCLUDE_COURSES"],
      ids: [1, 3, 4, 5, 7],
    });
  });

  it("returns null when a setting is on but removed nothing", () => {
    expect(hidden(cfg({ excludeCourseIds: [999] }))).toBeNull();
  });
});

