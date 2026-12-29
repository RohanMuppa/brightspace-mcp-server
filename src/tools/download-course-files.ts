/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient } from "../api/index.js";
import { DownloadCourseFilesSchema } from "./schemas.js";
import { errorResponse, sanitizeError, withUpdateNotice, FIND_NEW_FILES_GUIDANCE } from "./tool-helpers.js";
import { log } from "../utils/logger.js";
import { validateContentId } from "../utils/file-validator.js";
import { SyncInputError, syncCourse, type SyncOptions, type SyncProgress } from "../sync/course-sync.js";
import { outsideRequest } from "./mfa-relay.js";
import { isNetworkOrDevicePath, sensitiveDestination, sensitiveDestinationMessage } from "../utils/sensitive-paths.js";
import { requestAcceptsTasks, type TaskStore } from "./tasks.js";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { summarizeSync, CONTENT_ONLY_SCOPE } from "../sync/summary.js";
import path from "node:path";
import fs from "node:fs/promises";

/**
 * Register download_course_files tool.
 *
 * `tasks` is given only to a server built for a 2026-07-28 request (see
 * createMcpServer). Then a call from a client that declared the Tasks
 * extension is answered at once with a task and runs in the background; every
 * other call (an older client, a client without the extension, a dry run)
 * runs to the end and answers with the result, as it always did.
 */
export function registerDownloadCourseFiles(
  server: McpServer,
  apiClient: D2LApiClient,
  tasks?: TaskStore,
  /**
   * One cheap authenticated read made inside the request, true when it worked.
   * A task is made only after it did. A session that needs signing in (or a
   * token Brightspace has revoked, which only a real read finds out) goes
   * through the call's own sign-in, with its approval prompt, where the client
   * can answer it. Once that sign-in has finished, the read works and the task
   * is made then; if it did not, the call runs on as it always did.
   */
  sessionReady: () => Promise<boolean> = async () => true,
): void {
  /** The answer a call gives for a finished sync: the same whether it ran in the request or in a task. */
  const runSync = async (options: SyncOptions, onAuthError?: () => void): Promise<CallToolResult> => {
    let result;
    try {
      diagnostic()?.step("sync");
      result = await syncCourse(apiClient, options);
    } catch (error) {
      if (error instanceof SyncInputError) return errorResponse(error.message, "invalidInput");
      throw error;
    }
    const trace = diagnostic();
    if (result.authError) trace?.fail("auth");
    else if (result.stopped) trace?.partial("sync", result.stopped);
    else if (result.failed.length) trace?.partial("sync", "fileFailed");
    else if (result.notAttempted) trace?.partial("sync", "fileCap");
    else if (result.tocTruncated) trace?.partial("sync", "truncated");
    else if (result.tocUnreadEntries) trace?.partial("sync", "unreadable");
    else if (result.assignments?.listUnreadable || result.assignments?.unknown.length || result.assignments?.notRun) trace?.partial("assignments");
    else if (result.announcements?.listUnreadable || result.announcements?.unknown.length || result.announcements?.notRun) trace?.partial("announcements");
    const response = withUpdateNotice([{ type: "text", text: summarizeSync(result) }]);
    if (result.authError) {
      response.isError = true;
      onAuthError?.();
    }
    return response;
  };

  server.registerTool(
    "download_course_files",
    {
      title: "Download Course Files",
      description:
        "Download a course's files to a folder on the host computer. By default this saves the Content area only, in sub-folders named after the modules. " + CONTENT_ONLY_SCOPE + " " +
        "TO SAVE MORE IN THE SAME CALL, set everything: true: use it whenever the user asks for the whole course or for everything. It also saves, under the same limits, the student's own assignment submissions, a feedback.md per assignment (score, instructor comments, rubric), the feedback attachments Brightspace lists, the instructor's assignment attachments and announcement attachments. includeSubmissions, includeAssignmentFiles and includeAnnouncementFiles pick them one by one; they cover the whole course even with moduleId. With any of them on, the answer lists only what it still did not look at. The syllabus is never saved by this tool: use get_syllabus for it. " +
        "Layout: Assignments/<assignment>/feedback.md, my files/ (group assignments: submission files/, naming who submitted), assignment files/, feedback files/ (saved when Brightspace lists them), and Announcements/<date title>/. Existing Content is never moved; a module that would share the extras folder's name is saved under the next free name (\"Assignments (2)\"), and the answer names the folder used. " +
        "A rerun skips files already on disk and never overwrites the user's annotated copies. feedback.md is rewritten in place on a rerun when the feedback changed (after grading, say) and the user has not edited it. If they edited it, skip and replace leave it alone and report it; keep_both writes the new text to feedback (2).md and updates that copy from then on (if that copy is edited too, it is left alone and reported). A deleted feedback.md is written again. " +
        "Use this when the user wants a course (or one module) saved, not download_file once per file. Ask where to save before calling; never guess a directory. Use dryRun first on a large course. The answer counts what was downloaded, skipped, failed and not attempted, and what was not a file (links, embedded videos, broken or locked items): do not report those as missing. " +
        "If the run stopped (time limit, size limit, file cap, cancel or an expired session) the extra phases may be incomplete or not have run at all, and the answer says so: call it again to continue. If the answer lists anything as unknown or says the course is not fully saved, Brightspace did not answer for it: tell the user exactly which, and never report it as none, empty or not submitted. " +
        "This tool saves in a folder layout that mirrors the modules; if the student keeps their own layout (they saved with download_file and customFilename), do not use it to pull what is new. " + FIND_NEW_FILES_GUIDANCE,
      inputSchema: DownloadCourseFilesSchema,
    },
    async (args: any, ctx?: any) => {
      try {
        log("DEBUG", "download_course_files tool called", { args });
        const { courseId, downloadPath, existing, moduleId, dryRun, maxFiles, maxMinutes, maxTotalMB, everything, ...include } = DownloadCourseFilesSchema.parse(args);
        const extended = everything || include.includeSubmissions || include.includeAssignmentFiles || include.includeAnnouncementFiles;
        diagnostic()?.begin(dryRun ? "preview" : extended ? "extended" : "content", "destination");
        validateContentId(courseId);

        // Same rules as download_file's disk mode: an absolute path to a directory that exists.
        if (!path.isAbsolute(downloadPath)) {
          return errorResponse(
            "Download path must be an absolute path (e.g., /Users/username/Downloads on Mac or C:\\Users\\username\\Downloads on Windows)", "invalidInput"
          );
        }
        // A network path is judged before it is opened: statting \\host\share makes Windows sign in to that host.
        // invalidInput, as syncCourse answers any refused destination.
        const networkReason = isNetworkOrDevicePath(downloadPath) ? await sensitiveDestination(downloadPath) : null;
        if (networkReason) return errorResponse(sensitiveDestinationMessage(downloadPath, networkReason), "invalidInput");
        try {
          if (!(await fs.stat(downloadPath)).isDirectory()) {
            return errorResponse(`Download path is not a directory: ${downloadPath}`, "destination");
          }
        } catch (error: any) {
          if (error?.code === "ENOENT") {
            return errorResponse(
              `Download directory does not exist: ${downloadPath}. Create it, then retry, or choose an existing directory.`, "destination"
            );
          }
          throw error;
        }

        const syncOptions: SyncOptions = {
          courseId,
          destination: downloadPath,
          existing,
          moduleId,
          includeSubmissions: everything || include.includeSubmissions,
          includeAssignmentFiles: everything || include.includeAssignmentFiles,
          includeAnnouncementFiles: everything || include.includeAnnouncementFiles,
          dryRun,
          maxFiles,
          maxTotalBytes: maxTotalMB * 1024 * 1024,
          deadlineMs: maxMinutes * 60_000,
        };

        // A whole-course pull can take minutes. A client that declared the Tasks
        // extension on this request gets a task handle now and polls it. The work
        // is the same call, ended by tasks/cancel instead of the request's signal
        // (the request is over by then). A dry run only lists, so it answers
        // directly. When the store has no room the call just runs to the end.
        if (tasks && !dryRun && requestAcceptsTasks(ctx) && await sessionReady().catch(() => false)) {
          // Why: the initiating request can end during readiness, before it has a task ID.
          if (ctx?.mcpReq?.signal?.aborted) {
            diagnostic()?.fail("cancelled");
            log("INFO", "Course download cancelled before the background task started");
            return errorResponse("The download was cancelled before it started.");
          }
          const task = tasks.create((run) =>
            // No request's prompt or announcer: nothing may be asked of, or sent
            // to, a call that has already returned.
            outsideRequest(async () => {
              try {
                return await runSync({
                  ...syncOptions,
                  signal: run.signal,
                  onProgress: (event) => run.progress(progressMessage(event)),
                // A session that ended mid-run is answered with the approval number, which is kept only until read.
                }, () => run.markSensitive());
              } catch (error) {
                return sanitizeError(error);
              }
            }),
            { maxRunMs: syncOptions.deadlineMs },
          );
          if (task) return task as unknown as CallToolResult;
        }

        // A client that sent a progress token sees each file as it is handled, and a
        // client that cancels the call (or a deadline) ends the run cleanly.
        const progressToken = ctx?.mcpReq?._meta?.progressToken;
        return await runSync({
          ...syncOptions,
          signal: ctx?.mcpReq?.signal,
          onProgress: progressToken === undefined || typeof ctx?.mcpReq?.notify !== "function"
            ? undefined
            : (event) => {
                void ctx.mcpReq.notify({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: event.done,
                    total: event.total,
                    message: `${event.type} ${JSON.stringify(event.path)}`,
                  },
                }).catch(() => {});
              },
        });
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}

/** "14 of 37 files": how far a background run is, with no file names in it. */
function progressMessage(event: SyncProgress): string {
  return `${event.done} of ${event.total} file${event.total === 1 ? "" : "s"}`;
}
