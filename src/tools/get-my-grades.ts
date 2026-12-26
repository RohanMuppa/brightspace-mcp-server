/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { fetchAllItems, fetchAllObjects } from "../api/paginate.js";
import { myEnrollmentsPath, filterEnrollments, myGradeValuesPath, type EnrollmentItem } from "../api/enrollments.js";
import {
  GetMyGradesSchema,
} from "./schemas.js";
import {
  toolResponse,
  sanitizeError,
  errorResponse,
  isAuthUnavailable,
  authPendingNotice,
  throwIfCredentialRejected,
} from "./tool-helpers.js";
import { log } from "../utils/logger.js";
import { coursesHiddenBySettings } from "../utils/course-filter.js";
import { gradebookUrl, quizUrl } from "../utils/deep-links.js";
import { feedbackText, FEEDBACK_UNAVAILABLE_NOTE } from "../utils/feedback.js";
import type { AppConfig } from "../types/index.js";

interface GradeValue {
  GradeObjectIdentifier: string;
  GradeObjectName: string;
  DisplayedGrade: string;
  PointsNumerator: number | null;
  PointsDenominator: number | null;
  WeightedNumerator: number | null;
  WeightedDenominator: number | null;
  Comments: { Text: string; Html: string } | null;
  PrivateComments: { Text: string; Html: string } | null;
  LastModified: string;
  ReleasedDate: string | null;
}

interface QuizListItem {
  QuizId: number;
  GradeItemId?: number | null;
}

const GRADE_COVERAGE = {
  gradeCoverage: "apiOnly",
  gradeCoverageNote:
    "Brightspace's API can omit rows you see in the gradebook, including zeros, even when it returns " +
    "category totals or an empty list. Open each gradeUrl in a browser to verify. A missing row does " +
    "not mean the item is absent. Neither a missing row nor a zero proves a missed submission.",
};

/**
 * The quiz a grade row is scored from can hold feedback the gradebook does
 * not, and the student API cannot read it: quiz attempts are refused to
 * students, and some quizzes only show feedback inside a restricted viewer.
 */
const QUIZ_FEEDBACK_NOTE =
  "The gradebook has no comment for this item, but it is scored from a quiz, and quiz " +
  "feedback lives on the quiz's own submissions page, which Brightspace does not expose " +
  "to the student API. Feedback may exist there, sometimes viewable only in a restricted " +
  "browser such as Respondus LockDown Browser. Open feedbackUrl to check; do not report " +
  "this item as having no feedback.";

/**
 * The course's quizzes, or null when the route refuses or fails. A missing
 * quiz list only costs the feedback links, never the grades themselves, but
 * the caller is told so a gradebook link isn't read as "not a quiz" (#278).
 */
async function fetchQuizzes(apiClient: D2LApiClient, courseId: number): Promise<QuizListItem[] | null> {
  try {
    // Quizzes are paged; a course with many of them spills past page one.
    return await fetchAllObjects<QuizListItem>(apiClient, apiClient.le(courseId, "/quizzes/"), {
      ttl: DEFAULT_CACHE_TTLS.assignments,
    });
  } catch (error) {
    log("DEBUG", `get_my_grades: quiz list unavailable for course ${courseId}`, error);
    return null;
  }
}

/**
 * Normalize public comments and report their retrieval status. Quiz-linked
 * rows keep the quiz source URL and note; other rows link to the gradebook.
 */
function courseGrades(
  gradeValues: GradeValue[],
  quizzes: QuizListItem[] | null,
  baseUrl: string,
  courseId: number
) {
  const gradeUrl = gradebookUrl(baseUrl, courseId);
  const quizByGradeItem = new Map<string, number>();
  if (gradeValues.length > 0 && quizzes) {
    for (const { GradeItemId, QuizId } of quizzes) {
      if (GradeItemId != null) quizByGradeItem.set(String(GradeItemId), QuizId);
    }
  }
  const renderedHtml = new Map<string, string>();
  const grades = gradeValues.map((gv) => {
    const comments = feedbackText(gv.Comments, renderedHtml);
    const quizId = quizByGradeItem.get(String(gv.GradeObjectIdentifier));
    return {
      name: gv.GradeObjectName,
      displayGrade: gv.DisplayedGrade,
      pointsNumerator: gv.PointsNumerator,
      pointsDenominator: gv.PointsDenominator,
      weightedNumerator: gv.WeightedNumerator,
      weightedDenominator: gv.WeightedDenominator,
      gradeObjectId: gv.GradeObjectIdentifier,
      comments,
      feedbackStatus: comments ? "retrieved" : "unavailable",
      feedbackUrl: quizId === undefined ? gradeUrl : quizUrl(baseUrl, courseId, quizId),
      ...(comments ? {} : { feedbackStatusNote: FEEDBACK_UNAVAILABLE_NOTE }),
      lastModified: gv.LastModified,
      ...(quizId !== undefined && !comments ? { feedbackNote: QUIZ_FEEDBACK_NOTE } : {}),
    };
  });
  return { gradeUrl, grades, ...(quizzes === null ? { quizzesUnavailable: true } : {}) };
}

function quizzesUnavailableNotice(courseIds: number[]): string {
  return (
    `The quiz list for ${courseIds.length} course(s) (${courseIds.join(", ")}) could not be read, so ` +
    "quiz-scored grade items there link to the gradebook and lack the quiz feedback note. Quiz " +
    "feedback may still exist on the quiz's own page; do not report those items as having no feedback."
  );
}

/**
 * Register get_my_grades tool
 */
export function registerGetMyGrades(server: McpServer, apiClient: D2LApiClient, config: AppConfig): void {
  readTools(server).registerTool("get_my_grades", {
      title: "Get My Grades",
      annotations: { readOnlyHint: true },
      description:
        "Fetch your grade breakdown for a specific course or all enrolled courses. Shows grade items with points, percentages, and comments. Use this when the user asks about grades, scores, marks, GPA, academic performance, or how they're doing in a class. " +
        "For a missing-credit check, relay gradeCoverageNote and share each gradeUrl. The API can omit zeros.",
      inputSchema: GetMyGradesSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "get_my_grades tool called", { args });

        // Parse and validate input
        const { courseId } = GetMyGradesSchema.parse(args);
        diagnostic()?.begin(courseId === undefined ? "acrossCourses" : "course", courseId ? "gradebook" : "enrollments");

        // Single course case
        if (courseId) {
          const path = myGradeValuesPath(apiClient, courseId);
          const quizzesPromise = fetchQuizzes(apiClient, courseId);
          let gradeValues: GradeValue[];
          try {
            gradeValues = await apiClient.get<GradeValue[]>(path, {
              ttl: DEFAULT_CACHE_TTLS.grades,
            });
          } catch (error: any) {
            // A 403 here means the tenant restricts the grade API for this
            // course (an institutional policy, not a bug). The error shape
            // stays the same plain isError text result every other tool
            // error uses -- only the text itself changes, naming the
            // gradebook URL so the student can see their grade there
            // instead.
            if (error?.status === 403) {
              const url = gradebookUrl(config.baseUrl, courseId);
              log("INFO", `get_my_grades: 403 for course ${courseId} - grade API access restricted`);
              return errorResponse(
                "Your institution restricts grade API access for this course. " +
                `View your grades directly in Brightspace: ${url}`, "permission"
              );
            }
            // A pending sign-in is not an empty gradebook: the route never
            // answered, so the result says so instead of reporting zero grades
            // as if that were a real measurement. The envelope stays a
            // success — existing callers that only read `grades` keep
            // working — with authPending/notice added for callers that want
            // to tell "no grades" apart from "couldn't check".
            if (isAuthUnavailable(error)) {
              throwIfCredentialRejected(error);
              log("DEBUG", `get_my_grades: sign-in pending for course ${courseId}`, error);
              return toolResponse({
                courseId,
                grades: [],
                authPending: true,
                notice:
                  "Sign-in to Brightspace is still in progress, so grades for this course " +
                  `could not be fetched yet. ${authPendingNotice(error)} Call get_my_grades again ` +
                  "once sign-in finishes.",
              });
            }
            throw error;
          }

          const quizzes = await quizzesPromise;
          if (!quizzes) diagnostic()?.partial("quizzes");
          const course = courseGrades(gradeValues, quizzes, config.baseUrl, courseId);
          log("INFO", `get_my_grades: Retrieved ${course.grades.length} grade items for course ${courseId}`);
          return toolResponse({
            courseId,
            ...GRADE_COVERAGE,
            ...course,
            ...(course.quizzesUnavailable ? { notice: quizzesUnavailableNotice([courseId]) } : {}),
          });
        }

        // All courses case
        // First, fetch enrolled courses. isActive=true has to track the
        // configured policy rather than being pinned on: a user who set
        // activeOnly:false is asking to see archived courses, and a query that
        // withholds them leaves applyCourseFilter nothing to let through.
        const enrollmentPath = myEnrollmentsPath(apiClient, config.courseFilter.activeOnly);
        // Enrollments arrive one page at a time; follow the bookmark chain so a
        // long enrollment history does not silently lose its later courses.
        const enrollmentItems = await fetchAllItems<EnrollmentItem>(
          apiClient,
          enrollmentPath,
          { ttl: DEFAULT_CACHE_TTLS.enrollments }
        );

        // Apply course filter
        const { enrolled, visible: filteredEnrollments } = filterEnrollments(enrollmentItems, config.courseFilter);

        // Every grade read starts before any quiz list. A grade route takes
        // about twice as long as a quiz route (measured 2026-12-07, Purdue:
        // about 110 ms against 55 ms) and the client keeps only MAX_IN_FLIGHT
        // requests on the wire, so starting the long ones first lets the
        // short ones fill the slots they leave. Only the order the requests
        // start in changes; each course is answered exactly as before.
        const gradeReads = filteredEnrollments.map((item) => {
          const read = apiClient.get<GradeValue[]>(
            myGradeValuesPath(apiClient, item.OrgUnit.Id),
            { ttl: DEFAULT_CACHE_TTLS.grades }
          );
          // Each course below awaits its read in this same tick. This only
          // keeps a rejection from counting as unhandled before it does.
          read.catch(() => undefined);
          return read;
        });
        const quizReads = filteredEnrollments.map((item) => fetchQuizzes(apiClient, item.OrgUnit.Id));

        // Fetch grades for each course (handle 403s gracefully)
        const gradePromises = filteredEnrollments.map(async (item, index) => {
          try {
            // Both reads are already on their way. The quiz list is read even
            // for a course with no grade rows: a list that fails must still
            // come back as quizzesUnavailable, and waiting for the grade rows
            // first made every course a two-step chain.
            const [gradeValues, quizzes] = await Promise.all([gradeReads[index], quizReads[index]]);

            return {
              courseId: item.OrgUnit.Id,
              courseName: item.OrgUnit.Name,
              ...courseGrades(gradeValues, quizzes, config.baseUrl, item.OrgUnit.Id),
            };
          } catch (error: any) {
            // A 403 means the tenant restricts the grade API for this course
            // (an institutional policy, not missing access like a dropped
            // past course). Rather than dropping the course with no trace,
            // it is surfaced in a separate, purely additive
            // `restrictedCourses` array; `courses` itself is unaffected.
            if (error?.status === 403) {
              log(
                "DEBUG",
                `get_my_grades: 403 Forbidden for course ${item.OrgUnit.Id} (${item.OrgUnit.Name}) - grade API access restricted`
              );
              return {
                restricted: true as const,
                courseId: item.OrgUnit.Id,
                courseName: item.OrgUnit.Name,
                gradeUrl: gradebookUrl(config.baseUrl, item.OrgUnit.Id),
              };
            }
            // A pending sign-in only means this course's route never
            // answered — it says nothing about the other courses, whose
            // requests may already have gone out independently. Mark this one
            // rather than failing the whole call and losing every course that
            // *did* answer.
            if (isAuthUnavailable(error)) {
              log(
                "DEBUG",
                `get_my_grades: sign-in pending for course ${item.OrgUnit.Id} (${item.OrgUnit.Name})`
              );
              return {
                courseId: item.OrgUnit.Id,
                courseName: item.OrgUnit.Name,
                authPending: true as const,
                authError: error,
              };
            }
            // Anything else (a 404, a 5xx, a dropped connection) still must
            // not make the course vanish: the caller would read the result
            // as every course's grades, with one silently missing (#245).
            log(
              "DEBUG",
              `get_my_grades: grades unavailable for course ${item.OrgUnit.Id} (${item.OrgUnit.Name})`,
              error
            );
            return {
              failed: true as const,
              courseId: item.OrgUnit.Id,
              courseName: item.OrgUnit.Name,
              gradeUrl: gradebookUrl(config.baseUrl, item.OrgUnit.Id),
            };
          }
        });

        diagnostic()?.step("gradebook");
        const results = await Promise.allSettled(gradePromises);
        const settled = results
          .filter((r): r is PromiseFulfilledResult<any> => r.status === "fulfilled")
          .map((r) => r.value);

        const pending = settled.filter((c) => c.authPending);
        const restrictedCourses = settled
          .filter((c) => c.restricted)
          .map(({ restricted: _restricted, ...rest }) => rest);
        const failedCourses = settled
          .filter((c) => c.failed)
          .map(({ failed: _failed, ...rest }) => rest);
        const courses = settled.filter((c) => !c.authPending && !c.restricted && !c.failed);
        if (restrictedCourses.length) diagnostic()?.partial("gradebook", "permission");
        if (failedCourses.length) diagnostic()?.partial("gradebook");
        if (courses.some(course => course.quizzesUnavailable)) diagnostic()?.partial("quizzes");

        log(
          "INFO",
          `get_my_grades: Retrieved grades for ${courses.length} courses, ` +
          `${restrictedCourses.length} restricted (out of ${enrollmentItems.length} enrolled` +
          `${pending.length > 0 ? `, ${pending.length} pending sign-in` : ""}` +
          `${failedCourses.length > 0 ? `, ${failedCourses.length} failed` : ""})`
        );

        // Pending courses keep `grades: []` so callers that read
        // `courses[i].grades` still get an array; authPending marks it as
        // unchecked rather than empty. `restrictedCourses` is always present
        // (even empty) so callers can rely on the field existing.
        const response: Record<string, unknown> = {
          ...(courses.length ? GRADE_COVERAGE : {}),
          courses: [
            ...courses,
            ...pending.map(({ courseId, courseName }) => ({
              courseId,
              courseName,
              grades: [],
              authPending: true as const,
            })),
          ],
          restrictedCourses,
        };
        const notices: string[] = [];
        if (pending.length > 0) {
          throwIfCredentialRejected(pending[0].authError);
          response.authPending = true;
          response.unavailableCourseIds = pending.map((c) => c.courseId);
          notices.push(
            "Sign-in to Brightspace is still in progress, so grades for " +
            `${pending.length} course(s) (${pending.map((c) => c.courseId).join(", ")}) could not be ` +
            `fetched yet. ${authPendingNotice(pending[0].authError)} Call get_my_grades again once ` +
            "sign-in finishes."
          );
        }
        // Only present when something failed, so the usual response shape
        // is unchanged; `courses` never includes these.
        if (failedCourses.length > 0) {
          response.failedCourses = failedCourses;
          notices.push(
            `Grades for ${failedCourses.length} course(s) ` +
            `(${failedCourses.map((c) => c.courseId).join(", ")}) could not be read from Brightspace, ` +
            "so they are listed in failedCourses instead of courses. Do not report these courses as " +
            "having no grades: open each gradeUrl, or call get_my_grades again for that courseId."
          );
        }
        // A course the settings removed was never asked for its grades. The
        // agent never sees those settings, so say which courses they hid
        // rather than let one read as a course with no grades (#486).
        const hidden = coursesHiddenBySettings(enrolled, filteredEnrollments, config.courseFilter);
        if (hidden) {
          response.hiddenCourseIds = hidden.ids;
          notices.push(
            `${hidden.ids.length} enrolled course(s) (${hidden.ids.join(", ")}) are hidden by this ` +
            `server's course settings (${hidden.settings.join(", ")}), so their grades were not read. ` +
            "Do not report these courses as having no grades or as courses the user is not in: call " +
            "get_my_grades again with that courseId, which reads a hidden course."
          );
        }
        const quizGaps = courses.filter((c) => c.quizzesUnavailable).map((c) => c.courseId);
        if (quizGaps.length > 0) notices.push(quizzesUnavailableNotice(quizGaps));
        if (notices.length > 0) response.notice = notices.join(" ");
        return toolResponse(response);
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}

