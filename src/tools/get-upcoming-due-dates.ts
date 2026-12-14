/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { fetchAllObjects } from "../api/paginate.js";
import {
  GetUpcomingDueDatesSchema,
} from "./schemas.js";
import { toolResponse, toolResponseWithNotice, sanitizeError, isAuthUnavailable, authPendingNotice, throwIfCredentialRejected } from "./tool-helpers.js";
import { log } from "../utils/logger.js";
import { quizUrl, discussionUrl } from "../utils/deep-links.js";
import { assignmentLinkResolver } from "./assignment-links.js";
import { dueIn } from "../utils/due-in.js";
import type { AppConfig } from "../types/index.js";
import { resolveCoursesWithHidden, type CourseRef, type ResolvedCourses } from "./resolve-courses.js";
import { fetchCalendarEventsByCourse, eventEndsAt, type CalendarEvent } from "./calendar-events.js";

interface DropboxFolder {
  GroupTypeId?: number | null;
  Id: number;
  Name: string;
  DueDate: string | null;
  IsHidden: boolean;
  /** When the folder opens and stops taking submissions. */
  Availability?: { StartDate: string | null; EndDate: string | null } | null;
}

interface QuizReadData {
  QuizId: number;
  Name: string;
  StartDate: string | null;
  EndDate: string | null;
  DueDate: string | null;
  IsActive: boolean;
}

interface DiscussionForum {
  ForumId: number;
  Name: string;
  IsHidden: boolean;
}

interface DiscussionTopic {
  TopicId: number;
  Name: string;
  DueDate: string | null;
  IsHidden: boolean;
}

export interface UpcomingItem {
  type: "assignment" | "quiz" | "discussion" | "event";
  id: number;
  title: string;
  courseId: number;
  courseName: string | null;
  dueDate: string;
  /** Relative phrasing of dueDate ("in 3 days", "yesterday"), so a caller never has to do its own date math. */
  dueIn: string | null;
  startDate: string | null;
  endDate: string | null;
  /** Present on an all-day event: dueDate and endDate are its first and last day. */
  allDay?: true;
  location?: string;
  url: string;
}

/** The sources one course's upcoming items are read from. */
export type DueSource = "assignments" | "quizzes" | "discussions" | "calendar";

/** An item left out of a window because its due date is not a date. */
export interface UnreadableDueDate {
  type: "assignment" | "quiz" | "discussion";
  courseId: number;
  courseName: string | null;
  title: string;
  dueDate: string;
}

const unparseable = (date: string): boolean => !Number.isFinite(new Date(date).getTime());

/** One course's upcoming items, and the sources that could not be read. */
interface CourseDueItems {
  items: UpcomingItem[];
  unavailable: DueSource[];
  /** Assignments, quizzes and discussions were all refused (403), so nothing about the course is known. */
  refused: boolean;
  unreadableDates: UnreadableDueDate[];
}

/**
 * Whether a failed source must be reported rather than skipped. A 403 means
 * the tool is restricted or switched off in that course (a past course, a
 * course with no quizzes): nothing was missed. Anything else (a 404, a 5xx, a
 * dropped connection) leaves a hole the caller would read as "nothing due".
 */
function isReportableFailure(error: unknown): boolean {
  return (error as { status?: unknown } | null)?.status !== 403;
}

/** D2L list endpoints return either a paged { Objects: [...] } or a flat array. */
function unwrapList<T>(raw: unknown): T[] {
  return Array.isArray(raw) ? (raw as T[]) : ((raw as any)?.Objects ?? []);
}

/**
 * Collect every graded, dated discussion topic for one course.
 *
 * Forums carry no due date themselves; it lives on each topic. A hidden forum
 * hides everything inside it, however visible its topics claim to be, so it is
 * skipped without asking for its topics at all. A forum whose topics fail to
 * load (e.g. no access) is skipped rather than failing the whole course,
 * matching `getForumsOverview` in get-discussions.ts; `incomplete` marks a
 * skip that was not a 403, so the caller can say topics may be missing.
 */
async function fetchDiscussionDueTopics(
  apiClient: D2LApiClient,
  courseId: number
): Promise<{ topics: DiscussionTopic[]; incomplete: boolean }> {
  const forums = await apiClient.get<{ Objects: DiscussionForum[] } | DiscussionForum[]>(
    apiClient.le(courseId, "/discussions/forums/"),
    { ttl: DEFAULT_CACHE_TTLS.assignments }
  );

  // Every forum's topics are asked at once: they are independent, and one
  // after another they were the longest chain in a course's fetch.
  const answers = await Promise.all(
    unwrapList<DiscussionForum>(forums)
      .filter((forum) => forum.IsHidden !== true)
      .map(async (forum) => {
        try {
          const forumTopics = await apiClient.get<
            { Objects: DiscussionTopic[] } | DiscussionTopic[]
          >(
            apiClient.le(courseId, `/discussions/forums/${forum.ForumId}/topics/`),
            { ttl: DEFAULT_CACHE_TTLS.assignments }
          );
          return { forum, topics: unwrapList<DiscussionTopic>(forumTopics) };
        } catch (error) {
          return { forum, error };
        }
      })
  );

  const topics: DiscussionTopic[] = [];
  let incomplete = false;
  for (const answer of answers) {
    if ("error" in answer) {
      if (isAuthUnavailable(answer.error)) throw answer.error;
      if (isReportableFailure(answer.error)) incomplete = true;
      log(
        "DEBUG",
        `get_upcoming_due_dates: failed to fetch topics for forum ${answer.forum.ForumId} in course ${courseId}`,
        answer.error
      );
      continue;
    }
    topics.push(...answer.topics);
  }

  return { topics, incomplete };
}

/**
 * Calendar events as upcoming items, minus the ones Brightspace generated from
 * an item already in `items` — that item is the better record of the same
 * deadline. Hand-made events (exams, labs) have no source item and always stay.
 */
function calendarItems(events: CalendarEvent[], items: UpcomingItem[]): UpcomingItem[] {
  const listed = new Set(items.map((item) => `${item.type}:${item.id}`));
  return events
    .filter((event) => !event.generatedFrom || !listed.has(`${event.generatedFrom.type}:${event.generatedFrom.id}`))
    .map((event) => ({
      type: "event",
      id: event.id,
      title: event.title,
      courseId: event.courseId,
      courseName: event.courseName,
      dueDate: event.start,
      dueIn: dueIn(event.start),
      startDate: null,
      endDate: event.end ?? null,
      ...(event.allDay ? { allDay: true as const } : {}),
      ...(event.location ? { location: event.location } : {}),
      url: event.url,
    }));
}

/**
 * Collect every dated assignment, quiz, graded discussion topic, and calendar
 * event starting in [from, to] for one course.
 *
 * No submissions or attempts: the due date lives on the item itself, which is
 * what makes this cheap enough to run across all enrolled courses. A
 * discussion topic counts only when it has a DueDate — an ungraded chat forum
 * has none and should not clutter the list.
 */
async function fetchCourseDueItems(
  apiClient: D2LApiClient,
  baseUrl: string,
  course: CourseRef,
  from: number,
  to: number,
  calendar: Promise<CalendarEvent[]>
): Promise<CourseDueItems> {
  const [dropboxResult, quizResult, discussionResult, calendarResult] = await Promise.allSettled([
    apiClient.get<{ Objects: DropboxFolder[] } | DropboxFolder[]>(
      apiClient.le(course.id, "/dropbox/folders/"),
      { ttl: DEFAULT_CACHE_TTLS.assignments }
    ),
    // Quizzes are paged; a course with many of them spills past page one.
    fetchAllObjects<QuizReadData>(apiClient, apiClient.le(course.id, "/quizzes/"), {
      ttl: DEFAULT_CACHE_TTLS.assignments,
    }),
    fetchDiscussionDueTopics(apiClient, course.id),
    calendar,
  ]);

  // Each route may fail on its own without costing the others, but a failed
  // sign-in means none of them answered: report that, not an empty course.
  for (const result of [dropboxResult, quizResult, discussionResult, calendarResult]) {
    if (result.status === "rejected" && isAuthUnavailable(result.reason)) throw result.reason;
  }

  const items: UpcomingItem[] = [];
  const unavailable: DueSource[] = [];
  const unreadableDates: UnreadableDueDate[] = [];
  const unreadable = (type: UnreadableDueDate["type"], title: string, dueDate: string) =>
    unreadableDates.push({ type, courseId: course.id, courseName: course.name, title, dueDate });
  const refused = [dropboxResult, quizResult, discussionResult].every(
    (result) => result.status === "rejected" && !isReportableFailure(result.reason)
  );
  const assignmentLink = assignmentLinkResolver(apiClient, baseUrl, course.id);

  if (dropboxResult.status === "fulfilled") {
    const dated: Array<{ folder: DropboxFolder; dueDate: string; endDate: string | null }> = [];
    for (const folder of unwrapList<DropboxFolder>(dropboxResult.value)) {
      if (folder.IsHidden === true) continue;
      // An instructor who sets only an availability end date still has a
      // deadline: the folder stops taking submissions then. Quizzes get the
      // same fallback below.
      // **Why:** #460, such an assignment was missing or showed up only as a
      // generic calendar event.
      const endDate = folder.Availability?.EndDate ?? null;
      const dueDate = folder.DueDate ?? endDate;
      if (!dueDate) continue;
      // Check the window before resolving the link: a group folder's link
      // costs group-membership requests, wasted on an item the handler's
      // window filter would drop anyway (issue #230).
      if (unparseable(dueDate)) unreadable("assignment", folder.Name, dueDate);
      const due = new Date(dueDate).getTime();
      if (!Number.isFinite(due) || due < from || due > to) continue;
      dated.push({ folder, dueDate, endDate });
    }

    // Links are resolved together; the resolver asks for each group category once.
    const links = await Promise.all(dated.map(({ folder }) => assignmentLink(folder)));
    dated.forEach(({ folder, dueDate, endDate }, i) => {
      const link = links[i];
      items.push({
        type: "assignment",
        id: folder.Id,
        title: folder.Name,
        courseId: course.id,
        courseName: course.name,
        dueDate,
        dueIn: dueIn(dueDate),
        startDate: null,
        endDate,
        ...link,
        url: link.url!,
      });
    });
  } else {
    // 403 for past courses and similar: log and keep the other courses.
    if (isReportableFailure(dropboxResult.reason)) {
      diagnostic()?.caught("assignments", dropboxResult.reason);
      unavailable.push("assignments");
    }
    log("DEBUG", `get_upcoming_due_dates: failed to fetch dropbox folders for course ${course.id}`, dropboxResult.reason);
  }

  if (quizResult.status === "fulfilled") {
    for (const quiz of quizResult.value) {
      if (quiz.IsActive === false) continue;

      // Many instructors set only an End Date, which is the effective deadline.
      const dueDate = quiz.DueDate ?? quiz.EndDate;
      if (!dueDate) continue;
      if (unparseable(dueDate)) unreadable("quiz", quiz.Name, dueDate);

      items.push({
        type: "quiz",
        id: quiz.QuizId,
        title: quiz.Name,
        courseId: course.id,
        courseName: course.name,
        dueDate,
        dueIn: dueIn(dueDate),
        startDate: quiz.StartDate ?? null,
        endDate: quiz.EndDate ?? null,
        url: quizUrl(baseUrl, course.id, quiz.QuizId),
      });
    }
  } else {
    if (isReportableFailure(quizResult.reason)) {
      diagnostic()?.caught("quizzes", quizResult.reason);
      unavailable.push("quizzes");
    }
    log("DEBUG", `get_upcoming_due_dates: failed to fetch quizzes for course ${course.id}`, quizResult.reason);
  }

  if (discussionResult.status === "fulfilled") {
    if (discussionResult.value.incomplete) unavailable.push("discussions");
    for (const topic of discussionResult.value.topics) {
      if (topic.IsHidden === true) continue;
      if (!topic.DueDate) continue;
      if (unparseable(topic.DueDate)) unreadable("discussion", topic.Name, topic.DueDate);

      items.push({
        type: "discussion",
        id: topic.TopicId,
        title: topic.Name,
        courseId: course.id,
        courseName: course.name,
        dueDate: topic.DueDate,
        dueIn: dueIn(topic.DueDate),
        startDate: null,
        endDate: null,
        url: discussionUrl(baseUrl, course.id, topic.TopicId),
      });
    }
  } else {
    if (isReportableFailure(discussionResult.reason)) {
      diagnostic()?.caught("discussions", discussionResult.reason);
      unavailable.push("discussions");
    }
    log("DEBUG", `get_upcoming_due_dates: failed to fetch discussions for course ${course.id}`, discussionResult.reason);
  }

  if (calendarResult.status === "fulfilled") {
    items.push(...calendarItems(calendarResult.value, items));
  } else {
    if (isReportableFailure(calendarResult.reason)) {
      diagnostic()?.caught("calendar", calendarResult.reason);
      unavailable.push("calendar");
    }
    log("DEBUG", `get_upcoming_due_dates: failed to fetch calendar events for course ${course.id}`, calendarResult.reason);
  }

  return { items, unavailable, refused, unreadableDates };
}

/** What one read of the upcoming items across courses found, and what it could not read. */
export interface UpcomingRead {
  /** Inside the window, soonest first. */
  items: UpcomingItem[];
  courses: CourseRef[];
  hidden: ResolvedCourses["hidden"];
  /** Courses whose routes never answered because sign-in is still in progress. */
  pendingCourseIds: number[];
  firstAuthError: unknown;
  /** Courses where some or all sources failed, with the sources that did. */
  failedCourses: Array<{ courseId: number; sources: DueSource[] }>;
  /** Courses that refused (403) their assignments, quizzes and discussions. */
  refusedCourseIds: number[];
  unreadableDates: UnreadableDueDate[];
}

/**
 * Every dated assignment, quiz and graded discussion topic (and, with
 * `includeEvents`, calendar event) due from now to `daysAhead` days out, across
 * the enrolled courses or just `courseId`. A source that could not be read is
 * reported in the result, never dropped, so no caller reads it as "nothing due".
 */
export async function readUpcomingItems(
  apiClient: D2LApiClient,
  config: AppConfig,
  { daysAhead, courseId, includeEvents = true }: { daysAhead: number; courseId?: number; includeEvents?: boolean }
): Promise<UpcomingRead> {
  // Build time window
  const now = Date.now();
  const windowEnd = now + daysAhead * 24 * 60 * 60 * 1000;

  diagnostic()?.step("enrollments");
  const { courses, hidden } = await resolveCoursesWithHidden(apiClient, config, courseId);
  log("DEBUG", `get_upcoming_due_dates: querying ${courses.length} course(s), window=${daysAhead} days`);

  // One calendar request covers many courses; each course still gets
  // its own answer, or its own failure, to report.
  const calendars = includeEvents
    ? fetchCalendarEventsByCourse(apiClient, config.baseUrl, courses, now, windowEnd)
    : null;

  // Fetch every course in parallel; the API client rate limits itself
  diagnostic()?.step("deadlines");
  const results = await Promise.allSettled(
    courses.map((course) =>
      fetchCourseDueItems(apiClient, config.baseUrl, course, now, windowEnd, calendars?.get(course.id) ?? Promise.resolve([]))
    )
  );

  // A pending sign-in only means that course's routes never answered -
  // it says nothing about the other courses, whose requests may already
  // have gone out independently. Collect it rather than failing the
  // whole call and losing every course that *did* answer.
  const pendingCourseIds: number[] = [];
  // Anything else that failed still must not make items vanish: an
  // assignment missing from a list that looks complete reads as
  // "nothing due" (#383).
  const failedCourses: Array<{ courseId: number; sources: DueSource[] }> = [];
  let firstAuthError: unknown = null;
  const refusedCourseIds: number[] = [];
  const unreadableDates: UnreadableDueDate[] = [];
  const items = results.flatMap((result, i) => {
    if (result.status === "fulfilled") {
      if (result.value.refused) refusedCourseIds.push(courses[i].id);
      unreadableDates.push(...result.value.unreadableDates);
      if (result.value.unavailable.length > 0) {
        failedCourses.push({ courseId: courses[i].id, sources: result.value.unavailable });
      }
      return result.value.items;
    }
    if (isAuthUnavailable(result.reason)) {
      pendingCourseIds.push(courses[i].id);
      firstAuthError ??= result.reason;
      log("DEBUG", `get_upcoming_due_dates: sign-in pending for course ${courses[i].id}`, result.reason);
      return [];
    }
    failedCourses.push({
      courseId: courses[i].id,
      sources: includeEvents
        ? ["assignments", "quizzes", "discussions", "calendar"]
        : ["assignments", "quizzes", "discussions"],
    });
    log("DEBUG", "get_upcoming_due_dates: skipping course after fetch failure", result.reason);
    return [];
  });

  // Keep what falls inside the window, soonest first. An all-day
  // event counts until its last day ends, not just until its midnight start.
  const upcoming = items
    .filter((item) => {
      const due = new Date(item.dueDate).getTime();
      const until = item.allDay
        ? eventEndsAt({ start: item.dueDate, end: item.endDate ?? undefined, allDay: true })
        : due;
      return Number.isFinite(due) && until >= now && due <= windowEnd;
    })
    .sort(
      (a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime()
    );

  if (refusedCourseIds.length) diagnostic()?.partial("deadlines", "permission");
  if (failedCourses.length) diagnostic()?.partial("deadlines");
  if (unreadableDates.length) diagnostic()?.partial("dates");
  if (hidden) diagnostic()?.partial("enrollments", "filtered");
  return { items: upcoming, courses, hidden, pendingCourseIds, firstAuthError, failedCourses, refusedCourseIds, unreadableDates };
}

/**
 * Register get_upcoming_due_dates tool
 */
export function registerGetUpcomingDueDates(
  server: McpServer,
  apiClient: D2LApiClient,
  config: AppConfig
): void {
  server.registerTool(
    "get_upcoming_due_dates",
    {
      title: "Get Upcoming Due Dates",
      annotations: { readOnlyHint: true },
      description:
        "Fetch upcoming due dates across all your courses, derived from the due dates on assignments (dropbox folders), quizzes, and graded discussion topics themselves, plus course calendar events such as exams and labs (type: event). Use this when the user asks about deadlines, what's due, upcoming work, or what they need to do this week.",
      inputSchema: GetUpcomingDueDatesSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "get_upcoming_due_dates tool called", { args });

        // Parse and validate input
        const { daysAhead, courseId } = GetUpcomingDueDatesSchema.parse(args);
        diagnostic()?.begin(courseId === undefined ? "acrossCourses" : "course", "enrollments");

        const { items: upcoming, courses, hidden, pendingCourseIds, firstAuthError, failedCourses } =
          await readUpcomingItems(apiClient, config, { daysAhead, courseId });

        log(
          "INFO",
          `get_upcoming_due_dates: Retrieved ${upcoming.length} items across ${courses.length} courses` +
          (pendingCourseIds.length > 0 ? ` (${pendingCourseIds.length} pending sign-in)` : "") +
          (failedCourses.length > 0 ? ` (${failedCourses.length} incomplete)` : "")
        );

        // The response is always a bare array, pending sign-in or not — a
        // shape change would break every existing caller. A pending or
        // incomplete course instead adds a second content block carrying the
        // notice, which names which course ids are unavailable.
        const notices: string[] = [];
        if (pendingCourseIds.length > 0) {
          throwIfCredentialRejected(firstAuthError);
          notices.push(
            "Sign-in to Brightspace is still in progress, so upcoming due dates for " +
              `${pendingCourseIds.length} course(s) (${pendingCourseIds.join(", ")}) could not be fetched ` +
              `yet. ${authPendingNotice(firstAuthError)} Call get_upcoming_due_dates again once sign-in finishes.`
          );
        }
        if (failedCourses.length > 0) {
          const listed = failedCourses
            .map(({ courseId, sources }) => `${courseId} (${sources.join(", ")})`)
            .join("; ");
          notices.push(
            `Some upcoming items could not be read from Brightspace, so they may be missing from this list: ${listed}. ` +
              "Do not report these as having nothing due: call get_upcoming_due_dates again with that courseId."
          );
        }
        // A course the settings removed was never asked for its deadlines.
        // The agent never sees those settings, so say which courses they hid
        // rather than let one read as a course with nothing due (#492).
        if (hidden) {
          notices.push(
            `${hidden.ids.length} enrolled course(s) (${hidden.ids.join(", ")}) are hidden by this ` +
              `server's course settings (${hidden.settings.join(", ")}), so their due dates were not read. ` +
              "Do not tell the user those courses have nothing due or that they are not in them: call " +
              "get_upcoming_due_dates again with that courseId, which reads a hidden course."
          );
        }
        if (notices.length === 0) {
          return toolResponse(upcoming);
        }
        return toolResponseWithNotice(upcoming, notices.join(" "));
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}
