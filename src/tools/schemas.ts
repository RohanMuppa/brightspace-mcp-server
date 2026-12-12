/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { z } from "zod";

/**
 * Zod schemas for MCP tool input validation.
 * Passed directly to MCP SDK as inputSchema — SDK detects Zod v4 via ._zod property.
 * Also used in tool handlers for runtime parsing via .parse(args).
 */

export const GetMyCoursesSchema = z.object({
  // Intentionally has no default: omitting it falls back to the configured
  // D2L_ACTIVE_ONLY / config.json policy (true unless the user changed it).
  // A default here would silently override that configuration on every call.
  activeOnly: z
    .boolean()
    .optional()
    .describe(
      "Only return currently active courses. Defaults to the server's configured activeOnly setting (true unless overridden)."
    ),
});

export const GetUpcomingDueDatesSchema = z.object({
  daysAhead: z.coerce.number().int().min(1).max(90).default(7).describe("Number of days ahead to look for due dates"),
  courseId: z.coerce.number().int().positive().optional().describe("Filter to a specific course ID"),
});

export const ExportDueDatesCalendarSchema = z.object({
  daysAhead: z.coerce.number().int().min(1).max(365).default(30)
    .describe("How many days ahead to include, 1-365 (default 30)."),
  courseId: z.coerce.number().int().positive().optional()
    .describe("Only this course. If omitted, every enrolled course the server's course settings allow."),
  reminderMinutesBefore: z.coerce.number().int().min(0).max(40320).optional()
    .describe("Add an alert this many minutes before each deadline (0 alerts at the due time, at most 40320 = 4 weeks). Omit for no alerts."),
  downloadPath: z.string().min(1).optional()
    .describe("Absolute path of an existing folder to save the .ics file in. If omitted, the file goes in ~/Documents/Brightspace, which is created if missing."),
});

export const GetCalendarEventsSchema = z.object({
  courseId: z.coerce.number().int().positive().optional()
    .describe("Course ID to get calendar events for. If omitted, returns events across all enrolled courses."),
  from: z.string().datetime({ offset: true, message: "from must be an ISO 8601 datetime, e.g. 2026-01-15T00:00:00Z" }).optional()
    .describe("Start of the window, ISO 8601 (e.g. 2026-01-15T00:00:00Z). Defaults to now."),
  to: z.string().datetime({ offset: true, message: "to must be an ISO 8601 datetime, e.g. 2026-01-22T00:00:00Z" }).optional()
    .describe("End of the window, ISO 8601 (e.g. 2026-01-22T00:00:00Z). Defaults to 7 days after from."),
  includeGenerated: z.boolean().default(false)
    .describe("Include the events Brightspace generates from assignment, quiz, and discussion due dates (marked with generatedFrom). Off by default because get_upcoming_due_dates and get_assignments already report those."),
});

export const GetMyGradesSchema = z.object({
  courseId: z.coerce.number().int().positive().optional().describe("Course ID to get grades for. If omitted, returns grades for all enrolled courses."),
});

export const GetAnnouncementsSchema = z.object({
  courseId: z.coerce.number().int().positive().optional().describe("Course ID to get announcements for. If omitted, returns recent announcements across all courses."),
  count: z.coerce.number().int().min(1).max(50).default(10).describe("Announcements per page: 1-50 (default 10)."),
  offset: z.coerce.number().int().min(0).default(0).describe("Announcement offset after filtering and sorting. Continue with pagination.nextOffset; restart at 0 after a failed course becomes available."),
  modifiedSince: z.string().datetime({ offset: true, message: "modifiedSince must be an ISO 8601 datetime, e.g. 2026-01-15T00:00:00Z" }).optional()
    .describe("Only return announcements last modified at or after this ISO 8601 datetime (e.g. 2026-01-15T00:00:00Z). Announcements with no modified timestamp are always included. When set, the response reports how many announcements were filtered out."),
});

export const GetAssignmentsSchema = z.object({
  courseId: z.coerce.number().int().positive().optional()
    .describe("Course ID to get assignments for. If omitted, returns assignments for all enrolled courses."),
});

export const GetCourseContentSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to get content tree for."),
  typeFilter: z.enum(["file", "link", "html", "video", "all"]).default("all").optional()
    .describe("Optional filter to narrow results by content type."),
  moduleTitle: z.string().optional()
    .describe("Case-insensitive substring match on module titles at any depth, including modules nested inside other modules (e.g. 'Labs', 'Staff', 'HW12'). Each matching module is returned with its full subtree and a path such as 'Homeworks > HW12'; a module inside a match is not listed again. If no title matches, the response says so: that does not mean the module is empty, try search_course."),
  maxDepth: z.coerce.number().int().min(1).max(10).optional()
    .describe("Limit recursive depth of the content tree, counted from the course root even when moduleTitle is set. Depth 1 returns top-level modules with direct children only. Useful for getting a table of contents without all nested content."),
  modifiedSince: z.string().datetime({ offset: true, message: "modifiedSince must be an ISO 8601 datetime, e.g. 2026-01-15T00:00:00Z" }).optional()
    .describe("Only return topics last modified at or after this ISO 8601 datetime (e.g. 2026-01-15T00:00:00Z), plus any module that contains a matching topic. Topics with no modified timestamp are always included. When set, the response reports how many topics were filtered out, and each kept module lists the topics it lost in hiddenByFilter. lastModified is when the instructor last edited the item, not when it became visible to the student, so files uploaded early and released later are missed. Never use this filter to conclude a file is absent: to check one assignment's files, call without modifiedSince or use search_course."),
});

export const GetClasslistEmailsSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to get emails for."),
});

export const DownloadFileSchema = z.object({
  source: z.enum(["submission", "assignmentAttachment"]).optional()
    .describe("For folderId + fileId: assignmentAttachment downloads an instructor-provided handout from get_assignment_files; submission (default) downloads your own submitted file. Do not combine source with topicId or newsId."),
  courseId: z.coerce.number().int().positive()
    .describe("Course ID the file belongs to."),
  topicId: z.coerce.number().int().positive().optional()
    .describe("Content topic ID to download (for course content files)."),
  coursePath: z.string().min(1).max(1024).optional()
    .describe("A file in the course's file store, for files an instructor linked inside a module or page description instead of adding as a content topic (get_course_content lists them as courseFiles on the module). Pass one of those paths (e.g. 'Notes/Lecture 1.pdf'), the whole quickLink URL, or a '/content/enforced/<course folder>/...' link exactly as another tool (e.g. get_assignments) returned it. Not combined with topicId, folderId, or newsId."),
  folderId: z.coerce.number().int().positive().optional()
    .describe("Dropbox folder ID. Downloads your submission by default; set source to assignmentAttachment for an instructor-provided handout."),
  fileId: z.coerce.number().int().positive().optional()
    .describe("Specific file ID within a dropbox submission, instructor assignment attachment (with source: assignmentAttachment), or announcement attachment (with newsId)."),
  newsId: z.coerce.number().int().positive().optional()
    .describe("Announcement (news item) ID whose attachment to download. Requires fileId."),
  downloadPath: z.string().min(1).optional()
    .describe("Absolute path to an existing directory where the file should be saved on disk. The directory must already exist; it is not created for you, so create it first if needed. Omit this to receive the file inline in the tool response instead — the right choice in clients like Claude Desktop, whose analysis/sandbox tools cannot see files an MCP server writes to its own host filesystem. Inline mode returns text for PDFs, Office documents and text files, source cells for Jupyter notebooks (.ipynb, never executed), an image block for jpeg/png/gif/webp, and a short description (pointing back to disk mode) for anything else, capped at 10MB and 400,000 characters of extracted text."),
  customFilename: z.string().max(255).optional()
    .describe("Custom filename for the downloaded file (include extension). If not provided, uses the original filename from Brightspace."),
});

/**
 * A boolean that also accepts the strings "true" and "false" (any case, trimmed). A client that cached an
 * older tool list has no schema for a newer argument and may send it as text. Any other string is still
 * refused; z.coerce.boolean() would turn "false" into true. The advertised JSON schema stays `boolean` with default false.
 */
export const looseBoolean = () =>
  z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const text = value.trim().toLowerCase();
    return text === "true" ? true : text === "false" ? false : value;
    // The default sits inside the preprocess so the advertised schema keeps `type: boolean` and `default: false`.
  }, z.boolean({ error: "Expected true or false" }).default(false));

export const DownloadCourseFilesSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to download every file from."),
  downloadPath: z.string().min(1)
    .describe("Absolute path to an existing directory on the HOST filesystem where the course is saved. The directory must already exist; it is not created for you, so create it first if needed. Folders named after the course's modules are created inside it. Ask the user where to save the course before calling this; never guess a directory."),
  existing: z.enum(["skip", "replace", "keep_both"]).default("skip")
    .describe("What to do with a file that is already on disk. skip (default): leave it alone, so running this again only fetches what is new and never overwrites the user's annotated copies. replace: download it again over the old one. keep_both: save the new copy as 'name (1).ext' beside it, unless a copy of the same size is already there."),
  moduleId: z.coerce.number().int().positive().optional()
    .describe("Only download this module and the modules inside it (a module id from get_course_content). Omit to download the whole course."),
  dryRun: looseBoolean()
    .describe("List the files that would be downloaded without downloading anything or creating any folder. Use it first on a large course."),
  maxFiles: z.coerce.number().int().min(1).max(5000).default(300)
    .describe("Most files to download in one call (default 300). Files already on disk do not count. The rest are reported as not attempted: call again to continue, since existing files are skipped."),
  maxMinutes: z.coerce.number().int().min(1).max(120).default(8)
    .describe("Wall-clock limit for this call in minutes (default 8). When it passes, the call stops cleanly and reports the rest as not attempted; call it again to continue, since files already on disk are skipped. Raise it only if the client allows long tool calls."),
  maxTotalMB: z.coerce.number().int().min(1).max(1048576).default(5120)
    .describe("Most megabytes to download in one call (default 5120, i.e. 5 GB). The rest is reported as not attempted; call again to continue."),
  includeSubmissions: looseBoolean()
    .describe("Also save the student's own submitted files, a feedback.md per assignment (score, instructor comments, rubric) and the feedback attachments Brightspace lists, under Assignments/<assignment>/. Off by default."),
  includeAssignmentFiles: looseBoolean()
    .describe("Also save the instructor's attachments on each assignment, under Assignments/<assignment>/assignment files/. Off by default."),
  includeAnnouncementFiles: looseBoolean()
    .describe("Also save the files attached to announcements, under Announcements/<date title>/. Off by default."),
  everything: looseBoolean()
    .describe("Shorthand that turns on includeSubmissions, includeAssignmentFiles and includeAnnouncementFiles. Use it when the user asks for the whole course or for everything. The syllabus is not included."),
});

export const GetSyllabusSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to get syllabus for."),
  downloadPath: z.string().min(1).optional()
    .describe("Absolute path to an existing directory where the attachment should be saved. The directory must already exist; it is not created for you, so create it first if needed."),
});

export const GetDiscussionsSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to get discussion boards for."),
  forumId: z.coerce.number().int().positive().optional()
    .describe("Specific forum ID to get topics and posts for. If omitted, returns all forums."),
  topicId: z.coerce.number().int().positive().optional()
    .describe("Specific topic ID to get posts for. Requires forumId."),
});

export const GetAssignmentFilesSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID whose assignment attachments to look at."),
  folderId: z.coerce.number().int().positive().optional()
    .describe("Assignment (dropbox folder) ID. Omit to list every assignment in the course that has attachments."),
  fileId: z.coerce.number().int().positive().optional()
    .describe("Attachment file ID to read. Requires folderId. Omit to list the files without reading them."),
  extractText: z.boolean().default(true)
    .describe("Extract readable text from the file. Works for PDF, DOCX, XLSX, PPTX, plain text and Jupyter notebooks (.ipynb, source cells only, never executed)."),
  maxChars: z.coerce.number().int().positive().max(100000).default(12000)
    .describe("Maximum characters of extracted text to return. The response reports whether it was truncated."),
});

export const GetAnnouncementFilesSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID whose announcement attachments to look at."),
  newsId: z.coerce.number().int().positive().optional()
    .describe("Announcement (news item) ID. Omit to list every announcement in the course that has attachments."),
  fileId: z.coerce.number().int().positive().optional()
    .describe("Attachment file ID to read. Requires newsId. Omit to list the files without reading them."),
  extractText: z.boolean().default(true)
    .describe("Extract readable text from the file. Works for PDF, DOCX, XLSX, PPTX, plain text and Jupyter notebooks (.ipynb, source cells only, never executed)."),
  maxChars: z.coerce.number().int().positive().max(100000).default(12000)
    .describe("Maximum characters of extracted text to return. The response reports whether it was truncated."),
});

export const GetVideoTranscriptSchema = z.object({
  courseId: z.coerce.number().int().positive().optional()
    .describe("Course ID the video belongs to. Required together with topicId unless videoUrl is given directly."),
  topicId: z.coerce.number().int().positive().optional()
    .describe("Content topic ID (from get_course_content) whose embedded video to transcribe. Requires courseId."),
  videoUrl: z.string().url().optional()
    .describe("Direct video URL to transcribe, e.g. the url field get_course_content already returned. Use instead of courseId/topicId when you already have the link."),
  offset: z.coerce.number().int().min(0).default(0)
    .describe("Character offset into the transcript to resume from. Pass back nextOffset from a truncated response to fetch the next piece."),
  maxChars: z.coerce.number().int().positive().max(100000).default(12000)
    .describe("Maximum characters of transcript text to return in one call, from 1 to 100000 (default 12000). The response reports whether it was truncated; to read past this limit, page with offset/nextOffset."),
});

export const GetRosterSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to get roster for."),
  includeStudents: z.boolean().default(false)
    .describe("Include students in results. Default is instructors and TAs only."),
  searchTerm: z.string().max(200).optional()
    .describe("Optional search term to filter by name."),
  limit: z.coerce.number().int().positive().max(1000).default(100)
    .describe("Maximum users to return. Default 100. The response reports the true total and whether it was truncated."),
});

export const SearchCourseSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to search within."),
  query: z.string().min(2).max(200)
    .describe("Keyword(s) to search for, e.g. 'midterm review slides' or 'office hours'."),
  limit: z.coerce.number().int().positive().max(50).default(10)
    .describe("Maximum number of results to return, highest scoring first."),
});

export const GetAssignmentRubricSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID the assignment belongs to."),
  assignmentId: z.coerce.number().int().positive()
    .describe("Assignment (dropbox folder) ID, as returned by get_assignments."),
});

export const GetMyGroupsSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to list the current user's project/discussion groups for."),
});

export const GetAvailableGroupsSchema = z.object({
  courseId: z.coerce.number().int().positive().optional()
    .describe("Course ID to list joinable groups for. If omitted, checks courses that started in the last 12 months."),
  includeOlder: z.boolean().default(false)
    .describe("Without courseId, also check older and undated courses. Schools that never close a course keep years of finished courses whose sign-ups still look open."),
});

export const GetServerInfoSchema = z.object({});

export const SignOutSchema = z.object({
  scope: z.enum(["this_computer", "everywhere"]).optional()
    .describe("How far to sign out. Ask the user \"Sign out of Brightspace on this computer only, or everywhere?\" before calling, and always pass their answer. \"this_computer\": delete this computer's saved session only. \"everywhere\": also end that session on the school's Brightspace server. Neither deletes the saved password or authenticator key."),
});

export const SignInSchema = z.object({
  visible: z.boolean().optional()
    .describe("Open a browser window for the user to sign in by hand. Omit it: a window then opens by itself only when no password is saved on this computer, because a sign-in with no window has nothing to type into the school's form and would only time out. Pass true ONLY when the user asks for a window, or an error says a step needs the user's own hands (an unsupported sign-in, or no saved password). Do NOT pass true after a \"could not be reached\", stuck, or timeout failure: just call sign_in again, because the saved password is typed in the background and a window adds nothing. Pass false to insist on a background sign-in."),
});

// ── Instructor / TA dropbox tools ──────────────────────────────────────────
// Read-only, instructor/TA-side views of a course's dropbox (assignment)
// folders and the submissions inside them. These answer "who has/hasn't
// submitted" and "what feedback has already been given", distinct from the
// student-facing tools above which only ever see the caller's own work.

export const GetDropboxFoldersSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to list dropbox (assignment) folders for."),
});

export const GetDropboxSubmissionsSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID the dropbox folder belongs to."),
  folderId: z.coerce.number().int().positive()
    .describe("Dropbox folder ID to list submissions for. Use get_dropbox_folders to find it."),
  activeOnly: z.boolean().default(false)
    .describe("When true, skip submissions that have already been fully graded (feedback published with a score). Default false: returns every submission, graded and ungraded."),
  ignoreFeedback: z.boolean().default(false)
    .describe("When true, omit feedback status from each submission entry to reduce response size."),
  limit: z.coerce.number().int().positive().max(1000).default(100)
    .describe("Maximum submissions to return. Default 100. The response reports the true total and whether it was truncated; feedback is only fetched for the returned slice."),
});

export const GetDropboxUserSubmissionsSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID the dropbox folder belongs to."),
  folderId: z.coerce.number().int().positive()
    .describe("Dropbox folder ID."),
  userId: z.coerce.number().int().positive()
    .describe("Brightspace user ID (or group ID for a group folder) whose submissions to retrieve."),
  ignoreFeedback: z.boolean().default(false)
    .describe("When true, omit feedback status from the response."),
});

export const GetDropboxFeedbackSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID the dropbox folder belongs to."),
  folderId: z.coerce.number().int().positive()
    .describe("Dropbox folder ID."),
  entityType: z.enum(["user", "group"]).optional()
    .describe("Whether entityId identifies an individual user or a group. Omit both entityType and entityId to read your own feedback."),
  entityId: z.coerce.number().int().positive().optional()
    .describe("User ID or group ID whose existing feedback to retrieve. Omit to read the signed-in user's own feedback."),
});

export const GetRubricsForObjectSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID the dropbox folder belongs to."),
  folderId: z.coerce.number().int().positive()
    .describe("Dropbox folder ID whose rubric(s) to retrieve full criteria/level detail for."),
});

export const DownloadDropboxSubmissionFileSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID the dropbox folder belongs to."),
  folderId: z.coerce.number().int().positive()
    .describe("Dropbox folder ID."),
  submissionId: z.coerce.number().int().positive()
    .describe("Submission ID, from get_dropbox_submissions or get_dropbox_user_submissions."),
  fileId: z.coerce.number().int().positive()
    .describe("File ID within that submission."),
  downloadPath: z.string().min(1)
    .describe("Absolute path to an existing local directory where the file should be saved. The directory must already exist; it is not created for you, so create it first if needed."),
  customFilename: z.string().max(255).optional()
    .describe("Custom filename for the downloaded file (include extension). If omitted, uses the original submission filename."),
});

export const GetWhatsNewSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID to compare against what has been saved."),
  moduleId: z.coerce.number().int().positive().optional()
    .describe("Only compare this module and the modules inside it. Use a module id from get_course_content."),
  syncFolder: z.string().min(1).optional()
    .describe("Absolute path of a folder the student ran download_course_files (or the sync command) into, that the server has not synced into itself: only that folder's .brightspace-sync.json is read, for this call only. It is not remembered, so pass it again on every call. It must exist. Not needed for files saved with download_file, or for folders the server synced into itself."),
});

export const MarkCourseFilesSavedSchema = z.object({
  courseId: z.coerce.number().int().positive()
    .describe("Course ID the topics belong to."),
  topics: z.array(z.object({
    topicId: z.coerce.number().int().positive()
      .describe("Content topic ID, from get_whats_new."),
    path: z.string().min(1).max(4096).optional()
      .describe("Absolute path of the student's own copy, when known. It must exist now. Omit it when the student has the file but you do not know where."),
  })).min(1).max(1000).optional()
    .describe("Topics the student already has. Name exactly one of topics, allUnsaved or unmarkTopicIds."),
  allUnsaved: z.boolean().optional()
    .describe("true marks every topic that is unsaved right now. Only after the student has said they already have all of them; never a default. Refused when the saved records could not be read."),
  unmarkTopicIds: z.array(z.coerce.number().int().positive()).min(1).max(1000).optional()
    .describe("Topic IDs to forget the record for (undo). Never deletes a file."),
});
