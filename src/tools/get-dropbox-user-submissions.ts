/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

// Adapted from @el2060's fork (el2060/brightspace-mcp-server, MIT) —
// permission handling rewritten to this project's ApiError/sanitizeError
// conventions and courseId naming.

import { diagnostic } from "../utils/dev-activity.js";
import { submissionDetails, type Submissions } from "./dropbox.js";
import { type DropboxSubmission, type DropboxFeedback, flattenDropboxSubmissions } from "../utils/dropbox-submissions.js";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, ApiError } from "../api/index.js";
import { GetDropboxUserSubmissionsSchema } from "./schemas.js";
import { toolResponse, errorResponse, throwIfCredentialRejected } from "./tool-helpers.js";
import { log } from "../utils/logger.js";

export function registerGetDropboxUserSubmissions(server: McpServer, apiClient: D2LApiClient): void {
  readTools(server).registerTool("get_dropbox_user_submissions", {
    title: "Get Dropbox User Submissions",
    annotations: { readOnlyHint: true },
    inputSchema: GetDropboxUserSubmissionsSchema,
    description:
      "Retrieve all submissions made by one specific student (or group) in a dropbox folder, for an " +
      "instructor or TA — useful for reviewing a single student's work before drafting feedback. " +
      "Use get_dropbox_submissions or get_roster to find the userId first. Requires instructor or TA " +
      "access to the course.",
  },
  async ({ courseId, folderId, userId, ignoreFeedback }) => {
    diagnostic()?.begin(ignoreFeedback ? "list" : "withFeedback", "submissions");
    const submissionsPath = apiClient.le(courseId, `/dropbox/folders/${folderId}/submissions/users/${userId}`);

    let rawSubmissions: DropboxSubmission[];
    try {
      const raw = await apiClient.get<Submissions | null>(submissionsPath);
      const rows = Array.isArray(raw) ? raw : raw?.Objects;
      if (!Array.isArray(rows)) {
        diagnostic()?.partial("submissions");
        return toolResponse({
          courseId,
          folderId,
          userId,
          submissions: [],
          submissionsUnavailable: true,
          note: "Brightspace did not return a readable submission list. Do not report that nothing was submitted.",
        });
      }
      rawSubmissions = flattenDropboxSubmissions(rows);
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        return errorResponse(
          "Instructor or TA access required for this course. This tool reads another user's " +
          "dropbox submissions, which Brightspace only grants to course staff.", "permission"
        );
      }
      if (error instanceof ApiError && error.status === 404) {
        diagnostic()?.fallback("submissions", "notFound");
        return toolResponse({
          courseId,
          folderId,
          userId,
          submissions: [],
          submissionsUnavailable: true,
          note: "Brightspace returned 404 for this user's submission lookup. " +
            "The user may not have submitted, the lookup may not be available for this role or tenant, or the user or folder may not exist. " +
            "Do not report this as no submission or discard a submission confirmed elsewhere. " +
            "For your own work, check get_assignments or Brightspace.",
        });
      }
      throw error;
    }

    if (rawSubmissions.length === 0) {
      return toolResponse({
        courseId,
        folderId,
        userId,
        submissions: [],
        note: "No submissions found for this user in the specified folder.",
      });
    }

    // A 404 means no feedback yet, matching the "not graded yet" default
    // below. Any other failure leaves the grading status unknown.
    let feedback: DropboxFeedback | null = null;
    let feedbackUnread = false;
    if (!ignoreFeedback) {
      diagnostic()?.step("feedback");
      try {
        const feedbackPath = apiClient.le(courseId, `/dropbox/folders/${folderId}/feedback/user/${userId}`);
        const fb = await apiClient.get<DropboxFeedback>(feedbackPath);
        if (fb != null && (typeof fb !== "object" || Array.isArray(fb))) {
          throw new Error("Brightspace did not return a readable feedback record.");
        }
        feedback = fb;
      } catch (error) {
        throwIfCredentialRejected(error);
        if (!(error instanceof ApiError && error.status === 404)) {
          diagnostic()?.caught("feedback", error);
          feedbackUnread = true;
          log("INFO", "get_dropbox_user_submissions: Feedback could not be read", { courseId, folderId, userId });
        }
      }
    }

    const submissions = rawSubmissions.map((sub) => submissionDetails(sub));

    const feedbackStatus = ignoreFeedback
      ? undefined
      : feedbackUnread
      ? null
      : feedback
      ? {
          isGraded: feedback.IsGraded,
          score: feedback.Score,
          hasFeedbackText: !!feedback.Feedback?.Text,
          feedbackText: feedback.Feedback?.Text ?? null,
        }
      : { isGraded: false, score: null, hasFeedbackText: false, feedbackText: null };

    log(
      "INFO",
      `get_dropbox_user_submissions: ${submissions.length} submissions for user ${userId} in folder ${folderId}`
    );

    return toolResponse({
      courseId,
      folderId,
      userId,
      submissions,
      feedbackStatus,
      ...(feedbackUnread
        ? { note: "Couldn't read this user's feedback, so whether this submission is graded is unknown (feedbackStatus is null)." }
        : {}),
    });
  });
}
