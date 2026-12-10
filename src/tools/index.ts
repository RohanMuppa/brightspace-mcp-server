/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

// Tool registration functions - barrel export
export { registerGetMyCourses } from "./get-my-courses.js";
export { registerExportDueDatesCalendar } from "./export-due-dates-calendar.js";
export { registerGetUpcomingDueDates } from "./get-upcoming-due-dates.js";
export { registerGetCalendarEvents } from "./get-calendar-events.js";
export { registerGetMyGrades } from "./get-my-grades.js";
export { registerGetAnnouncements } from "./get-announcements.js";
export { registerGetAssignments } from "./get-assignments.js";
export { registerGetAssignmentRubric } from "./get-assignment-rubric.js";
export { registerGetAssignmentFiles } from "./get-assignment-files.js";
export { registerGetAnnouncementFiles } from "./get-announcement-files.js";
export { registerGetCourseContent } from "./get-course-content.js";
export { registerDownloadFile, COURSE_FILE_NEEDS_COOKIE } from "./download-file.js";
export { registerDownloadCourseFiles } from "./download-course-files.js";
export { registerGetWhatsNew } from "./get-whats-new.js";
export { registerMarkCourseFilesSaved } from "./mark-course-files-saved.js";
export { registerGetClasslistEmails } from "./get-classlist-emails.js";
export { registerGetRoster } from "./get-roster.js";
export { registerGetMyGroups } from "./get-my-groups.js";
export { registerGetAvailableGroups } from "./get-available-groups.js";
export { registerGetSyllabus } from "./get-syllabus.js";
export { registerGetDiscussions } from "./get-discussions.js";
export { registerGetVideoTranscript } from "./get-video-transcript.js";
export { registerGetServerInfo } from "./get-server-info.js";
export { registerSearchCourse } from "./search-course.js";
export { registerSignOut } from "./sign-out.js";
export { registerSignIn } from "./sign-in.js";

// Instructor / TA dropbox tools (read-only)
export { registerGetDropboxFolders } from "./get-dropbox-folders.js";
export { registerGetDropboxSubmissions } from "./get-dropbox-submissions.js";
export { registerGetDropboxUserSubmissions } from "./get-dropbox-user-submissions.js";
export { registerGetDropboxFeedback } from "./get-dropbox-feedback.js";
export { registerGetRubricsForObject } from "./get-rubrics-for-object.js";
export { registerDownloadDropboxSubmissionFile } from "./download-dropbox-submission-file.js";

// Re-export shared helpers and schemas for convenience
export { toolResponse, errorResponse, sanitizeError } from "./tool-helpers.js";
export { relayMfaChallenges, currentMfaAnnouncer, currentApprovalPrompt, type RelayMfaOptions } from "./mfa-relay.js";
export { signInWithApprovalPrompt } from "./mfa-prompt.js";
export { keepLegacyWire } from "./legacy-wire.js";
export * from "./schemas.js";
