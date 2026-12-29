/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import type { D2LApiClient } from "../api/index.js";
import { enrollmentFields, readEnrollments, type EnrollmentItem } from "../api/enrollments.js";
import { log } from "../utils/logger.js";
import { applyCourseFilter, coursesHiddenBySettings, type SettingsHiddenCourses } from "../utils/course-filter.js";
import type { AppConfig } from "../types/index.js";

export interface CourseRef {
  id: number;
  name: string | null;
  /** The enrollment's access start, when Brightspace has one. */
  startDate?: string | null;
}

export interface ResolvedCourses {
  courses: CourseRef[];
  /**
   * Enrolled courses that D2L_CURRENT_ONLY, D2L_INCLUDE_COURSES or
   * D2L_EXCLUDE_COURSES removed, or null when they removed none. Always null
   * for a tool-level courseId, which bypasses those settings.
   */
  hidden: SettingsHiddenCourses | null;
}

/**
 * Resolve which courses to query, and their names.
 *
 * A tool-level courseId bypasses the configured course filter, but enrollments
 * are still fetched so the course can be named.
 */
export async function resolveCourses(
  apiClient: D2LApiClient,
  config: AppConfig,
  courseId?: number
): Promise<CourseRef[]> {
  return (await resolveCoursesWithHidden(apiClient, config, courseId)).courses;
}

/**
 * resolveCourses, plus which enrolled courses the course settings hid.
 *
 * **Why:** the agent never sees those settings, so a hidden course read as one
 * with nothing due (#492), no calendar events (#496) or no open groups (#499).
 */
export async function resolveCoursesWithHidden(
  apiClient: D2LApiClient,
  config: AppConfig,
  courseId?: number,
  onIncomplete?: () => void,
): Promise<ResolvedCourses> {
  let items: EnrollmentItem[] = [];

  try {
    items = await readEnrollments(apiClient, config.courseFilter.activeOnly, onIncomplete);
  } catch (error) {
    // Without enrollments there is no course list to walk, so only the explicit
    // single-course case can continue (with an unnamed course).
    if (!courseId) throw error;
    log("DEBUG", "resolveCourses: could not fetch enrollments for course name", error);
  }

  if (courseId) {
    const match = items.find((item) => item.OrgUnit.Id === courseId);
    return {
      courses: [{ id: courseId, name: match?.OrgUnit.Name ?? null, startDate: match?.Access.StartDate ?? null }],
      hidden: null,
    };
  }

  const enrolled = items.map(enrollmentFields);
  // Even a final, complete page can repeat a course from an earlier page. Filtered first, so a repeat that
  // says "no access" cannot take the place of the row that has it.
  const filtered = [...new Map(applyCourseFilter(enrolled, config.courseFilter).map((course) => [course.id, course])).values()];

  return {
    courses: filtered.map((course) => ({ id: course.id, name: course.name, startDate: course.startDate })),
    hidden: coursesHiddenBySettings(enrolled, filtered, config.courseFilter),
  };
}
