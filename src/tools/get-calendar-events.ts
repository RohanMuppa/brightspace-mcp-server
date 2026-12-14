/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient } from "../api/index.js";
import { GetCalendarEventsSchema } from "./schemas.js";
import { toolResponse, toolResponseWithNotice, errorResponse, sanitizeError, isAuthUnavailable, authPendingNotice, throwIfCredentialRejected } from "./tool-helpers.js";
import { log } from "../utils/logger.js";
import { resolveCoursesWithHidden } from "./resolve-courses.js";
import { fetchCalendarEventsByCourse } from "./calendar-events.js";
import type { AppConfig } from "../types/index.js";

const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Register get_calendar_events tool
 */
export function registerGetCalendarEvents(
  server: McpServer,
  apiClient: D2LApiClient,
  config: AppConfig
): void {
  server.registerTool(
    "get_calendar_events",
    {
      title: "Get Calendar Events",
      annotations: { readOnlyHint: true },
      description:
        "Fetch course calendar events — exams, midterms, labs, recitations, review sessions, schedule changes, and deadlines instructors typed straight onto the calendar — across all your courses or one course, in a time window (default: the next 7 days). Use this when the user asks when an exam is, what's on their calendar, or what's happening this week.",
      inputSchema: GetCalendarEventsSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "get_calendar_events tool called", { args });

        const { courseId, from, to, includeGenerated } = GetCalendarEventsSchema.parse(args);
        diagnostic()?.begin(courseId === undefined ? "acrossCourses" : "course", "validate");

        const windowStart = from ? new Date(from).getTime() : Date.now();
        const windowEnd = to ? new Date(to).getTime() : windowStart + DEFAULT_WINDOW_MS;

        // An inverted window matches nothing, and an empty list reads as "no events".
        if (windowEnd < windowStart) {
          return errorResponse(
            from
              ? `to (${to}) is before from (${from}). Pass a to that is on or after from.`
              : `to (${to}) is in the past, and from defaults to now. Pass from as well to look at past events.`, "invalidInput"
          );
        }

        diagnostic()?.step("enrollments");
        const { courses, hidden } = await resolveCoursesWithHidden(apiClient, config, courseId);

        diagnostic()?.step("events");
        const calendars = fetchCalendarEventsByCourse(apiClient, config.baseUrl, courses, windowStart, windowEnd);
        const results = await Promise.allSettled(courses.map((course) => calendars.get(course.id)!));

        // A pending sign-in only means that course's route never answered —
        // it says nothing about the other courses, whose requests may already
        // have gone out independently. Collect it rather than failing the
        // whole call and losing every course that *did* answer.
        const pendingCourseIds: number[] = [];
        const failedCourseIds: number[] = [];
        let firstAuthError: unknown = null;
        const events = results
          .flatMap((result, i) => {
            if (result.status === "fulfilled") return result.value;
            if (isAuthUnavailable(result.reason)) {
              pendingCourseIds.push(courses[i].id);
              firstAuthError ??= result.reason;
              log("DEBUG", `get_calendar_events: sign-in pending for course ${courses[i].id}`, result.reason);
              return [];
            }
            // Anything else (a 404, a 5xx, a dropped connection) still must
            // not make the course vanish: an exam missing from a list that
            // looks complete reads as "no exam" (#262).
            diagnostic()?.caught("events", result.reason);
            failedCourseIds.push(courses[i].id);
            log("DEBUG", `get_calendar_events: calendar unavailable for course ${courses[i].id}`, result.reason);
            return [];
          })
          .filter((event) => includeGenerated || !event.generatedFrom)
          .sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());

        log(
          "INFO",
          `get_calendar_events: Retrieved ${events.length} events across ${courses.length} courses` +
          (pendingCourseIds.length > 0 ? ` (${pendingCourseIds.length} pending sign-in)` : "") +
          (failedCourseIds.length > 0 ? ` (${failedCourseIds.length} failed)` : "")
        );

        // The response is always a bare array, pending sign-in or not — a
        // shape change would break every existing caller. A pending or failed
        // course instead adds a second content block carrying the notice,
        // which names which course ids are unavailable.
        const notices: string[] = [];
        if (pendingCourseIds.length > 0) {
          throwIfCredentialRejected(firstAuthError);
          notices.push(
            "Sign-in to Brightspace is still in progress, so calendar events for " +
              `${pendingCourseIds.length} course(s) (${pendingCourseIds.join(", ")}) could not be fetched ` +
              `yet. ${authPendingNotice(firstAuthError)} Call get_calendar_events again once sign-in finishes.`
          );
        }
        if (failedCourseIds.length > 0) {
          notices.push(
            `Calendar events for ${failedCourseIds.length} course(s) (${failedCourseIds.join(", ")}) ` +
              "could not be read from Brightspace, so they are missing from this list. Do not report " +
              "these courses as having no events: call get_calendar_events again with that courseId."
          );
        }
        // A course the settings removed was never asked for its calendar.
        // The agent never sees those settings, so say which courses they hid
        // rather than let one read as a course with no events (#496).
        if (hidden) {
          notices.push(
            `${hidden.ids.length} enrolled course(s) (${hidden.ids.join(", ")}) are hidden by this ` +
              `server's course settings (${hidden.settings.join(", ")}), so their calendar events were not read. ` +
              "Do not tell the user those courses have no events or that they are not in them: call " +
              "get_calendar_events again with that courseId, which reads a hidden course."
          );
        }
        if (notices.length === 0) {
          return toolResponse(events);
        }
        return toolResponseWithNotice(events, notices.join(" "));
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}
