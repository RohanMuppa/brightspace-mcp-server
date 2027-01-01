/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import type { D2LApiClient } from "../api/index.js";
import { enrollmentFields, readEnrollments } from "../api/enrollments.js";
import { GetMyCoursesSchema } from "./schemas.js";
import { toolResponse, toolResponseWithNotice } from "./tool-helpers.js";
import { log } from "../utils/logger.js";
import { applyCourseFilter, coursesHiddenBySettings } from "../utils/course-filter.js";
import type { AppConfig } from "../types/index.js";

export function registerGetMyCourses(server: McpServer, apiClient: D2LApiClient, config: AppConfig): void {
  readTools(server).registerTool("get_my_courses", {
    title: "Get My Courses",
    annotations: { readOnlyHint: true },
    inputSchema: GetMyCoursesSchema,
    description:
      "Fetch your enrolled Brightspace courses with names, codes, and IDs. Use this when the user asks about their courses, enrolled classes, what they're taking this semester, or needs a course ID for other queries.",
  },
  async ({ activeOnly: activeOnlyArg }) => {
    // An explicit per-call argument wins; otherwise fall back to the configured
    // policy. Resolving once here keeps the API query and the post-fetch filter
    // in agreement — previously the argument shaped the query but the filter
    // still used config.courseFilter.activeOnly, so activeOnly:false fetched
    // inactive courses and then discarded them.
    const activeOnly = activeOnlyArg ?? config.courseFilter.activeOnly;
    diagnostic()?.begin(activeOnly ? "active" : "all", "enrollments");

    const items = await readEnrollments(apiClient, activeOnly);
    const enrolled = items.map((item) => {
      const { id, name, code, ...access } = enrollmentFields(item);
      return { id, name, code, role: item.Access.ClasslistRoleName, ...access, lastAccessed: item.Access.LastAccessed };
    });
    diagnostic()?.step("filter");
    const filtered = applyCourseFilter(enrolled, { ...config.courseFilter, activeOnly });
    // A complete later enrollment page can repeat an earlier course row. Compare the actual
    // JSON projection, not just id, so differing roles, dates, or other details stay visible.
    const seen = new Set<string>();
    const courses = filtered.filter((course) => {
      const key = JSON.stringify(course);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    log("INFO", `get_my_courses: Retrieved ${courses.length} courses`);

    // The caller can lift activeOnly with the argument above, but not the
    // other course settings, and the agent never sees those settings. A
    // course they hide must not read as one the student is not in (#484).
    const notice = settingsHiddenNotice(enrolled, filtered, activeOnly, config);
    if (notice) diagnostic()?.fallback("filter", "filtered");
    return notice ? toolResponseWithNotice(courses, notice) : toolResponse(courses);
  });
}

/**
 * A notice naming the courses that D2L_CURRENT_ONLY, D2L_INCLUDE_COURSES or
 * D2L_EXCLUDE_COURSES removed, or null when those settings removed none.
 */
function settingsHiddenNotice(
  enrolled: Parameters<typeof applyCourseFilter>[0],
  shown: Array<{ id: number }>,
  activeOnly: boolean,
  config: AppConfig
): string | null {
  const hidden = coursesHiddenBySettings(enrolled, shown, { ...config.courseFilter, activeOnly });
  if (!hidden) return null;

  const are = hidden.ids.length === 1 ? "course is" : "courses are";
  return (
    `${hidden.ids.length} enrolled ${are} hidden by this server's course settings ` +
    `(${hidden.settings.join(", ")}), so not listed: ${hidden.ids.join(", ")}. Do not tell the user they ` +
    "are not enrolled in a course missing from this list. Other tools still read a hidden course " +
    "when given its courseId."
  );
}
