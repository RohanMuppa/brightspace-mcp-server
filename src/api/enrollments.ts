/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { fetchAllItems } from "./paginate.js";
import type { D2LApiClient } from "./client.js";
import { DEFAULT_CACHE_TTLS, type WarmUpRead } from "./types.js";
import type { CourseFilterConfig } from "../types/index.js";
import { applyCourseFilter } from "../utils/course-filter.js";

/** One row of the course list, as much of it as the course-wide tools read. */
export interface EnrollmentItem {
  OrgUnit: {
    Id: number;
    Name: string;
    Code: string;
  };
  Access: {
    ClasslistRoleName: string;
    IsActive: boolean;
    CanAccess?: boolean;
    StartDate: string | null;
    EndDate: string | null;
    LastAccessed: string | null;
  };
}

/**
 * The first page of the course list, as a path to hand to `get()` or
 * `fetchAllItems()` (orgUnitTypeId=3 is "Course Offering").
 *
 * `activeOnly` has to follow the configured policy rather than be pinned on:
 * a user who set it off is asking to see archived courses, and a query that
 * withholds them leaves the course filter nothing to let through.
 *
 * One function builds this for every tool and for the runtime's warm-up. The
 * response cache is keyed by this exact string, so a tool that spelled it a
 * little differently would miss the read the warm-up already made.
 */
export function myEnrollmentsPath(apiClient: Pick<D2LApiClient, "lp">, activeOnly: boolean): string {
  return apiClient.lp(`/enrollments/myenrollments/?orgUnitTypeId=3${activeOnly ? "&isActive=true" : ""}`);
}

/** Follow every bookmark. The first page alone can omit entire courses. */
export function readEnrollments(apiClient: D2LApiClient, activeOnly: boolean, onIncomplete?: () => void) {
  return fetchAllItems<EnrollmentItem>(apiClient, myEnrollmentsPath(apiClient, activeOnly), {
    ttl: DEFAULT_CACHE_TTLS.enrollments,
  }, onIncomplete);
}

/** The enrollment fields shared by course responses and the configured course filter. */
export function enrollmentFields({ OrgUnit, Access }: EnrollmentItem) {
  const { Id: id, Name: name, Code: code } = OrgUnit;
  const { IsActive: isActive, CanAccess: canAccess, StartDate: startDate, EndDate: endDate } = Access;
  return { id, name, code, isActive, canAccess, startDate, endDate };
}

/** Keep the full list too so a tool can tell the caller which courses its settings hid. */
export function filterEnrollments(items: EnrollmentItem[], courseFilter: CourseFilterConfig) {
  const enrolled = items.map((item) => ({ ...enrollmentFields(item), ...item }));
  return { enrolled, visible: applyCourseFilter(enrolled, courseFilter) };
}

/** A course's own grade rows. One path for get_my_grades and the warm-up, for the same reason as the course list. */
export function myGradeValuesPath(apiClient: Pick<D2LApiClient, "le">, courseId: number): string {
  return apiClient.le(courseId, "/grades/values/myGradeValues/");
}

/** A course's announcements. One path for get_announcements, search_course and the warm-up, for the same reason as the course list. */
export function courseNewsPath(apiClient: Pick<D2LApiClient, "le">, courseId: number): string {
  return apiClient.le(courseId, "/news/");
}

/**
 * The reads the runtime's warm-up makes ahead of the first call.
 *
 * First the course list: the same path and TTL that get_my_courses,
 * get_my_grades, get_announcements, get_assignments and the due-date tools
 * pass, so their first call is answered from the cache.
 *
 * Then, from that answer, each course's grade rows with the TTL get_my_grades
 * passes: one request per course, the slowest read that tool makes (about
 * twice a quiz list), so its first call finds them done. The quiz lists are
 * left to the call. After the grade reads come each course's announcements,
 * with the TTL get_announcements passes, so its first all-courses call finds
 * those done too. Both kinds share the client's cap on requests in flight.
 * Nothing is read for a course the filter hides.
 */
export function enrollmentsToPrefetch(
  apiClient: Pick<D2LApiClient, "lp" | "le">,
  courseFilter: CourseFilterConfig,
): WarmUpRead[] {
  return [{
    path: myEnrollmentsPath(apiClient, courseFilter.activeOnly),
    ttl: DEFAULT_CACHE_TTLS.enrollments,
    then: (page) => {
      const items = (page as { Items?: EnrollmentItem[] | null } | null)?.Items ?? [];
      const visible = filterEnrollments(items, courseFilter).visible;
      return [
        ...visible.map((course) => ({
          path: myGradeValuesPath(apiClient, course.OrgUnit.Id),
          ttl: DEFAULT_CACHE_TTLS.grades,
        })),
        ...visible.map((course) => ({
          path: courseNewsPath(apiClient, course.OrgUnit.Id),
          ttl: DEFAULT_CACHE_TTLS.announcements,
        })),
      ];
    },
  }];
}
