/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { fetchAllItems } from "../api/paginate.js";
import { myEnrollmentsPath } from "../api/enrollments.js";
import {
  GetMyCoursesSchema,
} from "./schemas.js";
import { toolResponse, toolResponseWithNotice, sanitizeError } from "./tool-helpers.js";
import { log } from "../utils/logger.js";
import { applyCourseFilter, coursesHiddenBySettings } from "../utils/course-filter.js";
import type { AppConfig } from "../types/index.js";

interface EnrollmentItem {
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
 * Register get_my_courses tool
 */
export function registerGetMyCourses(
  server: McpServer,
  apiClient: D2LApiClient,
  config: AppConfig
): void {
  server.registerTool(
    "get_my_courses",
    {
      title: "Get My Courses",
      annotations: { readOnlyHint: true },
      description:
        "Fetch your enrolled Brightspace courses with names, codes, and IDs. Use this when the user asks about their courses, enrolled classes, what they're taking this semester, or needs a course ID for other queries.",
      inputSchema: GetMyCoursesSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "get_my_courses tool called", { args });

        // Parse and validate input
        const { activeOnly: activeOnlyArg } = GetMyCoursesSchema.parse(args);

        // An explicit per-call argument wins; otherwise fall back to the configured
        // policy. Resolving once here keeps the API query and the post-fetch filter
        // in agreement — previously the argument shaped the query but the filter
        // still used config.courseFilter.activeOnly, so activeOnly:false fetched
        // inactive courses and then discarded them.
        const activeOnly = activeOnlyArg ?? config.courseFilter.activeOnly;
        diagnostic()?.begin(activeOnly ? "active" : "all", "enrollments");

        // Build path - orgUnitTypeId=3 means "Course Offering" type
        const path = myEnrollmentsPath(apiClient, activeOnly);

        // Fetch enrollments, following the bookmark chain to the last page
        const items = await fetchAllItems<EnrollmentItem>(apiClient, path, {
          ttl: DEFAULT_CACHE_TTLS.enrollments,
        });

        // Map to clean objects and apply course filter
        const enrolled = items.map((item) => ({
          id: item.OrgUnit.Id,
          name: item.OrgUnit.Name,
          code: item.OrgUnit.Code,
          role: item.Access.ClasslistRoleName,
          isActive: item.Access.IsActive,
          canAccess: item.Access.CanAccess,
          startDate: item.Access.StartDate,
          endDate: item.Access.EndDate,
          lastAccessed: item.Access.LastAccessed,
        }));
        diagnostic()?.step("filter");
        const courses = applyCourseFilter(enrolled, { ...config.courseFilter, activeOnly });

        log("INFO", `get_my_courses: Retrieved ${courses.length} courses`);

        // The caller can lift activeOnly with the argument above, but not the
        // other course settings, and the agent never sees those settings. A
        // course they hide must not read as one the student is not in (#484).
        const notice = settingsHiddenNotice(enrolled, courses, activeOnly, config);
        if (notice) diagnostic()?.fallback("filter", "filtered");
        return notice ? toolResponseWithNotice(courses, notice) : toolResponse(courses);
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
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
