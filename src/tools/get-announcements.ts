/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { fetchAllItems } from "../api/paginate.js";
import { myEnrollmentsPath, courseNewsPath } from "../api/enrollments.js";
import {
  GetAnnouncementsSchema,
} from "./schemas.js";
import { toolResponse, toolResponseWithNotice, sanitizeError, isAuthUnavailable, authPendingNotice, throwIfCredentialRejected } from "./tool-helpers.js";
import { log } from "../utils/logger.js";
import { applyCourseFilter, coursesHiddenBySettings } from "../utils/course-filter.js";
import { matchesModifiedSince } from "../utils/modified-since.js";
import { convertHtmlToMarkdown } from "../utils/html-converter.js";
import type { AppConfig } from "../types/index.js";

function pageInfo(offset: number, count: number, returned: number, total: number | null, unavailableCourseIds: number[] = []) {
  const nextOffset = total !== null && offset + returned < total ? offset + returned : null;
  return { offset, count, returned, total, nextOffset, truncated: nextOffset !== null,
    coverageComplete: total !== null && unavailableCourseIds.length === 0, unavailableCourseIds };
}

interface UnreadCourse {
  courseId: number;
  courseName: string;
  status: number | null;
}

// Preserve the original array in content[0] and existing auth notices, while
// exposing machine-readable continuation metadata in a separate text block.
// unreadCourses rides in that same block, after pagination, so content[0]
// stays a bare array for existing callers.
function arrayPage(
  items: unknown[],
  pagination: ReturnType<typeof pageInfo>,
  notice?: string,
  unreadCourses: UnreadCourse[] = [],
  hiddenCourseIds: number[] = []
) {
  const result = notice ? toolResponseWithNotice(items, notice) : toolResponse(items);
  result.content.push({
    type: "text",
    text: JSON.stringify({
      pagination,
      ...(unreadCourses.length > 0 ? { unreadCourses } : {}),
      ...(hiddenCourseIds.length > 0 ? { hiddenCourseIds } : {}),
    }),
  });
  return result;
}

function unreadCoursesNotice(unreadCourses: UnreadCourse[]): string {
  return (
    `Announcements for ${unreadCourses.length} course(s) could not be read from Brightspace ` +
    `(${unreadCourses.map((c) => `"${c.courseName}" ${c.courseId}${c.status !== null ? ` (HTTP ${c.status})` : ""}`).join(", ")}), ` +
    "so they are missing from this list. Do not tell the user those courses have no announcements: " +
    "call get_announcements again with that courseId, or tell them to check Brightspace."
  );
}

export interface NewsItem {
  Id: number;
  Title: string;
  Body: { Text?: string | null; Html?: string | null } | null;
  CreatedBy: { Identifier: string; DisplayName: string } | null;
  CreatedDate: string | null;
  LastModifiedBy: { Identifier: string; DisplayName: string };
  LastModifiedDate: string;
  StartDate: string | null;
  EndDate: string | null;
  IsPublished?: boolean;
  IsPinned: boolean;
  IsGlobal: boolean;
  Attachments?: Array<{ FileId: number; FileName: string; Size: number }> | null;
}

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
 * A date the runtime can actually order, or null. Unreadable and absent are the
 * same answer, so a caller can fall through to the next best.
 */
function readableDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return Number.isNaN(new Date(raw).getTime()) ? null : raw;
}

/**
 * The date a post was actually scheduled for. StartDate is when the instructor
 * scheduled it, which is the honest date whenever there is one; CreatedDate is
 * the fallback for a post nobody scheduled.
 */
export function effectiveDate(item: NewsItem): string | null {
  return readableDate(item.StartDate) ?? readableDate(item.CreatedDate);
}

/**
 * False only for a draft the instructor has not posted. The test is an explicit
 * false, never a falsy read: an item that omits the field is a shape the tenant
 * has never sent, and treating unknown as unpublished would empty the section
 * the day D2L renames or drops the field.
 */
export function isPublishedNewsItem(item: NewsItem): boolean {
  return item.IsPublished !== false;
}

/**
 * Newest first by the scheduled date, undated last. An undated item sorts to
 * the end rather than to 1970, where a null read as an epoch would put it:
 * ahead of nothing, but behind everything real. Equal dates return 0 and keep
 * the server's own order, which is what makes the slice deterministic when a
 * course posts twice in one minute.
 */
export function newestFirst(
  a: { date: string | null },
  b: { date: string | null }
): number {
  if (a.date === b.date) return 0;
  if (a.date === null) return 1;
  if (b.date === null) return -1;
  return new Date(b.date).getTime() - new Date(a.date).getTime();
}

/**
 * Fetch the raw news items for a course. Shared with search_course so both
 * tools hit the same endpoint (and cache entry) instead of duplicating it.
 */
export async function fetchCourseNews(
  apiClient: D2LApiClient,
  courseId: number
): Promise<NewsItem[]> {
  return apiClient.get<NewsItem[]>(courseNewsPath(apiClient, courseId), {
    ttl: DEFAULT_CACHE_TTLS.announcements,
  });
}

/**
 * The announcement text a reader should see. D2L's RichText.Text is only "the
 * plaintext form of the text": it carries no link targets, and the API makes
 * no promise that it is present or equal to Html. The Html is the post as the
 * instructor wrote it, so it leads (as markdown, keeping links, lists and
 * tables); Text is the fallback for a text-only post or Html with nothing
 * readable in it.
 */
export function newsBodyText(body: NewsItem["Body"]): string {
  if (!body) return "";
  const markdown = body.Html ? convertHtmlToMarkdown(body.Html).markdown.trim() : "";
  return markdown || body.Text || "";
}

/**
 * Map a raw D2L news item to a clean announcement object.
 */
export function mapNewsItem(item: NewsItem) {
  const attachments = (item.Attachments ?? []).map((file) => ({
    fileId: file.FileId,
    fileName: file.FileName,
    size: file.Size,
  }));
  return {
    id: item.Id,
    title: item.Title,
    body: newsBodyText(item.Body),
    createdBy: item.CreatedBy?.DisplayName ?? "Unknown",
    date: effectiveDate(item),
    isPinned: item.IsPinned,
    lastModified: item.LastModifiedDate ?? null,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/**
 * Register get_announcements tool
 */
export function registerGetAnnouncements(
  server: McpServer,
  apiClient: D2LApiClient,
  config: AppConfig
): void {
  server.registerTool(
    "get_announcements",
    {
      title: "Get Announcements",
      annotations: { readOnlyHint: true },
      description:
        "Fetch announcements from one course with courseId, or all courses when omitted, newest first. count is 1-50 per page. Each body is the full announcement text as markdown (links kept); pagination.truncated only means more announcements remain, never that a body was cut. Continue with offset= pagination.nextOffset until it is null. Pagination metadata is in a separate JSON text block for array responses, or the pagination field with modifiedSince. A false coverageComplete means some courses were not fetched: retry from offset 0 after recovery. Without courseId, courses in unreadCourses could not be read at all; never report them as having no announcements. Offsets reflect the current filtered list; new posts can shift pages. Attachments are listed per announcement; fetch them with download_file (newsId + fileId) or read them with get_announcement_files.",
      inputSchema: GetAnnouncementsSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "get_announcements tool called", { args });

        // Parse and validate input
        const { courseId, count, offset, modifiedSince } = GetAnnouncementsSchema.parse(args);
        diagnostic()?.begin(courseId === undefined ? "acrossCourses" : "course", courseId ? "news" : "enrollments");
        const cutoff = modifiedSince ? new Date(modifiedSince) : null;

        // Single course case
        if (courseId) {
          try {
            const newsItems = await fetchCourseNews(apiClient, courseId);

            // Drop drafts, then map to clean objects
            const published = newsItems.filter(isPublishedNewsItem).map(mapNewsItem);
            const matched = cutoff
              ? published.filter((a) => matchesModifiedSince(a.lastModified, cutoff))
              : published;
            const announcements = matched.sort(newestFirst).slice(offset, offset + count);
            const pagination = pageInfo(offset, count, announcements.length, matched.length);
            if (pagination.truncated) diagnostic()?.step("pagination");

            log(
              "INFO",
              `get_announcements: Retrieved ${announcements.length} announcements for course ${courseId}`
            );
            return modifiedSince
                ? toolResponse({
                    announcements,
                    pagination,
                    modifiedSince,
                    returned: announcements.length,
                    filteredOut: published.length - matched.length,
                  })
                : arrayPage(announcements, pagination);
          } catch (error) {
            // A pending sign-in is not an empty course: the route never
            // answered, so the result says so instead of reporting zero
            // announcements as if that were a real measurement.
            if (isAuthUnavailable(error)) {
              throwIfCredentialRejected(error);
              log("DEBUG", `get_announcements: sign-in pending for course ${courseId}`, error);
              const notice =
                "Sign-in to Brightspace is still in progress, so announcements for this course " +
                `could not be fetched yet. ${authPendingNotice(error)} Call get_announcements again ` +
                "once sign-in finishes.";
              // With modifiedSince the response is already an object (that is
              // the shape those callers already get), so authPending/notice
              // join the rest of the JSON there. Without it the response is
              // always a bare array — a shape change would break every
              // existing caller — so the empty array stays content[0] and the
              // notice becomes a second content block instead.
              if (modifiedSince) {
                return toolResponse({
                  announcements: [],
                  modifiedSince,
                  returned: 0,
                  filteredOut: 0,
                  authPending: true,
                  pagination: pageInfo(offset, count, 0, null, [courseId]),
                  notice,
                });
              }
              return arrayPage([], pageInfo(offset, count, 0, null, [courseId]), notice);
            }
            throw error;
          }
        }

        // All courses case
        // First, fetch enrolled courses. isActive=true is the configured
        // policy, not a constant: with activeOnly off the user asked to see
        // past courses, and the server would otherwise drop them before
        // applyCourseFilter ever saw them.
        const enrollmentPath = myEnrollmentsPath(apiClient, config.courseFilter.activeOnly);
        // myenrollments is bookmark-paged; reading only the first page hides
        // every course past it, and with it every announcement they carry.
        const enrollmentItems = await fetchAllItems<EnrollmentItem>(
          apiClient,
          enrollmentPath,
          { ttl: DEFAULT_CACHE_TTLS.enrollments }
        );

        // Apply course filter
        const enrolled = enrollmentItems.map((item) => ({
          id: item.OrgUnit.Id,
          name: item.OrgUnit.Name,
          code: item.OrgUnit.Code,
          isActive: item.Access.IsActive,
          canAccess: item.Access.CanAccess,
          startDate: item.Access.StartDate,
          endDate: item.Access.EndDate,
          ...item,
        }));
        const filteredEnrollments = applyCourseFilter(enrolled, config.courseFilter);

        // Fetch announcements for each course (handle 403s gracefully)
        const announcementPromises = filteredEnrollments.map(
          async (item) => {
            try {
              const newsItems = await fetchCourseNews(apiClient, item.OrgUnit.Id);

              return newsItems
                .filter(isPublishedNewsItem)
                .map((newsItem) => ({
                  ...mapNewsItem(newsItem),
                  courseId: item.OrgUnit.Id,
                  courseName: item.OrgUnit.Name,
                }));
            } catch (error: any) {
              // 403 means no access (past course, etc). The course is left
              // out of the list but named in unreadCourses below.
              if (error?.status === 403) {
                log(
                  "DEBUG",
                  `get_announcements: 403 Forbidden for course ${item.OrgUnit.Id} (${item.OrgUnit.Name}) - skipping`
                );
                return { unavailable: true as const, courseId: item.OrgUnit.Id, status: 403 };
              }
              // A pending sign-in only means this course's route never
              // answered — it says nothing about the other courses, whose
              // requests may already have gone out independently. Mark this
              // one rather than failing the whole call and losing every
              // course that *did* answer.
              if (isAuthUnavailable(error)) {
                log(
                  "DEBUG",
                  `get_announcements: sign-in pending for course ${item.OrgUnit.Id} (${item.OrgUnit.Name})`
                );
                return { authPending: true as const, courseId: item.OrgUnit.Id, authError: error };
              }
              throw error; // Re-throw other errors
            }
          }
        );

        diagnostic()?.step("news");
        const results = await Promise.allSettled(announcementPromises);
        const settled = results
          .filter(
            (r): r is PromiseFulfilledResult<any> => r.status === "fulfilled"
          )
          .map((r) => r.value);

        const pending = settled.filter(
          (v): v is { authPending: true; courseId: number; authError: unknown } =>
            !Array.isArray(v) && v?.authPending === true
        );
        const allAnnouncements = settled.filter((v): v is any[] => Array.isArray(v)).flat();
        const unavailableCourseIds = results.flatMap((result, index) =>
          result.status === "rejected" || (!Array.isArray(result.value) && result.value?.courseId)
            ? [filteredEnrollments[index].OrgUnit.Id] : []
        );

        // A course whose news route failed (a 403, a 5xx, a network error) is
        // not a course with no announcements. It stays out of the list and
        // is named here, with a notice.
        // **Why:** such a course was only a bare id in
        // pagination.unavailableCourseIds, so "anything new?" read it as
        // nothing new (#456).
        const unreadCourses: UnreadCourse[] = results.flatMap((result, index) => {
          const item = filteredEnrollments[index];
          if (result.status === "rejected") {
            log("INFO", `get_announcements: could not read course ${item.OrgUnit.Id} (${item.OrgUnit.Name})`, result.reason);
            const status = typeof result.reason?.status === "number" ? result.reason.status : null;
            return [{ courseId: item.OrgUnit.Id, courseName: item.OrgUnit.Name, status }];
          }
          if (!Array.isArray(result.value) && result.value?.unavailable === true) {
            return [{ courseId: item.OrgUnit.Id, courseName: item.OrgUnit.Name, status: result.value.status }];
          }
          return [];
        });

        if (unreadCourses.length) diagnostic()?.partial("news", unreadCourses.some(c => c.status === 403) ? "permission" : "unreadable");
        const allMatched = cutoff
          ? allAnnouncements.filter((a) => matchesModifiedSince(a.lastModified, cutoff))
          : allAnnouncements;

        // Sort by the scheduled date and slice to count
        const announcements = allMatched
          .sort(newestFirst)
          .slice(offset, offset + count);
        const pagination = pageInfo(offset, count, announcements.length, allMatched.length, unavailableCourseIds);
        if (pagination.truncated) diagnostic()?.step("pagination");

        log(
          "INFO",
          `get_announcements: Retrieved ${announcements.length} announcements (out of ${allAnnouncements.length} total ` +
          `across ${enrollmentItems.length} courses${pending.length > 0 ? `, ${pending.length} pending sign-in` : ""})`
        );

        // With modifiedSince the response is already an object (the shape
        // those callers already get), so authPending/unavailableCourseIds/
        // notice join the rest of the JSON there. Without it the response is
        // always a bare array — a shape change would break every existing
        // caller — so a pending course adds a second content block carrying
        // the notice instead of changing content[0].
        if (pending.length > 0) throwIfCredentialRejected(pending[0].authError);
        const notices: string[] = [];
        if (pending.length > 0) {
          notices.push(
            "Sign-in to Brightspace is still in progress, so announcements for " +
              `${pending.length} course(s) (${pending.map((c) => c.courseId).join(", ")}) could not be ` +
              `fetched yet. ${authPendingNotice(pending[0].authError)} Call get_announcements again once ` +
              "sign-in finishes."
          );
        }
        if (unreadCourses.length > 0) notices.push(unreadCoursesNotice(unreadCourses));
        // A course the settings removed was never asked for its news. The
        // agent never sees those settings, so say which courses they hid
        // rather than let one read as a course with nothing new (#490).
        const hidden = coursesHiddenBySettings(enrolled, filteredEnrollments, config.courseFilter);
        const hiddenCourseIds = hidden?.ids ?? [];
        if (hidden) {
          notices.push(
            `${hidden.ids.length} enrolled course(s) (${hidden.ids.join(", ")}) are hidden by this ` +
            `server's course settings (${hidden.settings.join(", ")}), so their announcements were not read. ` +
            "Do not tell the user those courses have no announcements or that they are not in them: call " +
            "get_announcements again with that courseId, which reads a hidden course."
          );
        }
        const notice = notices.length > 0 ? notices.join(" ") : undefined;
        if (!modifiedSince) {
          return arrayPage(announcements, pagination, notice, unreadCourses, hiddenCourseIds);
        }

        const response: Record<string, unknown> = {
          announcements,
          pagination,
          modifiedSince,
          returned: announcements.length,
          filteredOut: allAnnouncements.length - allMatched.length,
        };
        if (pending.length > 0) {
          response.authPending = true;
          response.unavailableCourseIds = pending.map((c) => c.courseId);
        }
        if (unreadCourses.length > 0) response.unreadCourses = unreadCourses;
        if (hiddenCourseIds.length > 0) response.hiddenCourseIds = hiddenCourseIds;
        if (notice) response.notice = notice;
        return toolResponse(response);
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}

