/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

// Adapted from @el2060's fork (el2060/brightspace-mcp-server, MIT) —
// permission handling rewritten to this project's ApiError/sanitizeError
// conventions, and the download itself routed through this project's
// secureStreamDownload/DISK_MAX_FILE_SIZE (magic-byte file-type validation,
// path containment, filename conflict resolution, streamed to disk like
// download_file's disk mode) instead of writing the buffer directly as the
// fork did.

import { diagnostic } from "../utils/dev-activity.js";
import { flattenDropboxSubmissions, submissionFileUrl } from "../utils/dropbox-submissions.js";
import { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, ApiError } from "../api/index.js";
import { DownloadDropboxSubmissionFileSchema } from "./schemas.js";
import { toolResponse, sanitizeError, errorResponse } from "./tool-helpers.js";
import { sensitiveDestination, sensitiveDestinationMessage } from "../utils/sensitive-paths.js";
import { log } from "../utils/logger.js";
import { validateContentId, DISK_MAX_FILE_SIZE } from "../utils/file-validator.js";
import { secureStreamDownload, expectedLength } from "../utils/download-helpers.js";
import { DownloadError } from "../utils/download-errors.js";
import path from "node:path";
import fs from "node:fs/promises";

interface D2LSubmissionFile {
  FileId: number;
  FileName: string;
  Size: number;
}

interface D2LSubmission {
  Id: number;
  Files: D2LSubmissionFile[];
}

/** The refusal for a file over the disk download cap. */
function tooLargeResponse(bytes: number) {
  return errorResponse(
    `File too large (${Math.round(bytes / 1024 / 1024)}MB). ` +
      `Maximum allowed: ${DISK_MAX_FILE_SIZE / 1024 / 1024}MB`, "rejectedFile"
  );
}

/**
 * Register download_dropbox_submission_file tool.
 */
export function registerDownloadDropboxSubmissionFile(
  server: McpServer,
  apiClient: D2LApiClient
): void {
  server.registerTool(
    "download_dropbox_submission_file",
    {
      title: "Download Dropbox Submission File",
      description:
        "Download a specific file from a student's (or group's) dropbox submission to an existing local directory " +
        "(it is not created for you), " +
        "for an instructor or TA. Use get_dropbox_submissions or get_dropbox_user_submissions first to " +
        "find submissionId and fileId. Requires instructor or TA access to the course. " +
        "IMPORTANT: Ask the user where they want to save the file before calling this tool. " +
        "After identifying the file, suggest a clean readable filename and ask if they'd like to rename it.",
      inputSchema: DownloadDropboxSubmissionFileSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "download_dropbox_submission_file tool called", { args });

        const { courseId, folderId, submissionId, fileId, downloadPath, customFilename } =
          DownloadDropboxSubmissionFileSchema.parse(args);
        diagnostic()?.begin("staffSubmission", "destination");

        diagnostic()?.file("disk", "disk2GiB");
        validateContentId(courseId);
        validateContentId(folderId);
        validateContentId(submissionId);
        validateContentId(fileId);

        if (!path.isAbsolute(downloadPath)) {
          return errorResponse(
            "downloadPath must be an absolute path (e.g., /Users/username/Downloads or C:\\Users\\username\\Downloads)", "invalidInput"
          );
        }

        try {
          const stats = await fs.stat(downloadPath);
          if (!stats.isDirectory()) {
            diagnostic()?.fail("notDirectory");
            return errorResponse(`downloadPath is not a directory: ${downloadPath}`, "destination");
          }
        } catch (error: any) {
          if (error?.code === "ENOENT") {
            diagnostic()?.fail("missingDirectory");
            return errorResponse(`Download directory does not exist: ${downloadPath}. Create it, then retry, or choose an existing directory.`, "destination");
          }
          throw error;
        }
        const protectedReason = await sensitiveDestination(downloadPath);
        if (protectedReason) {
          diagnostic()?.fail("forbiddenDestination");
          return errorResponse(sensitiveDestinationMessage(downloadPath, protectedReason), "destination");
        }

        // Fetch submission metadata to get the file list and validate fileId.
        diagnostic()?.step("metadata");
        const submissionsPath = apiClient.le(
          courseId,
          `/dropbox/folders/${folderId}/submissions/`
        );

        let targetFile: D2LSubmissionFile | null = null;
        try {
          const raw = await apiClient.get<{ Objects: D2LSubmission[] } | D2LSubmission[]>(
            submissionsPath
          );
          const allSubmissions: D2LSubmission[] = flattenDropboxSubmissions(raw);

          const submission = allSubmissions.find((s) => s.Id === submissionId);
          if (!submission) {
            return errorResponse(
              `Submission ${submissionId} not found in folder ${folderId}. ` +
                "Use get_dropbox_submissions to list available submissions.", "notFound"
            );
          }
          targetFile = (submission.Files ?? []).find((f) => f.FileId === fileId) ?? null;
          if (!targetFile) {
            const available = (submission.Files ?? []).map((f) => `${f.FileName} (ID: ${f.FileId})`).join(", ");
            return errorResponse(
              `File ID ${fileId} not found in submission ${submissionId}. Available files: ${available}`, "notFound"
            );
          }
        } catch (error) {
          if (error instanceof ApiError && error.status === 403) {
            return errorResponse(
              "Instructor or TA access required for this course. This tool downloads another user's " +
              "dropbox submission file, which Brightspace only grants to course staff.", "permission"
            );
          }
          if (error instanceof ApiError && error.status === 404) {
            return errorResponse(`Folder ${folderId} not found in course ${courseId}.`, "notFound");
          }
          throw error;
        }

        // Check the size Brightspace reported before downloading anything.
        diagnostic()?.measure(targetFile.Size, "metadata");
        if (targetFile.Size > DISK_MAX_FILE_SIZE) {
          diagnostic()?.fail("tooLarge");
          return tooLargeResponse(targetFile.Size);
        }

        // One file of a submission; D2L's route has no "/download" suffix (see download-file.ts).
        const downloadApiPath = submissionFileUrl(apiClient, courseId, folderId, submissionId, fileId);

        let response: Response;
        try {
          diagnostic()?.step("fetch");
          response = await apiClient.getRaw(downloadApiPath);
        } catch (error) {
          if (error instanceof ApiError && error.status === 403) {
            return errorResponse(
              "Instructor or TA access required for this course. Brightspace refused this download.", "permission"
            );
          }
          if (error instanceof ApiError && error.status === 404) {
            return errorResponse("File not found on the server. It may have been deleted.", "notFound");
          }
          throw error;
        }

        // Check Content-Length before reading the body.
        diagnostic()?.header(response);
        const contentLength = parseInt(response.headers.get("Content-Length") ?? "0", 10);
        if (contentLength > DISK_MAX_FILE_SIZE) {
          diagnostic()?.fail("tooLarge");
          return tooLargeResponse(contentLength);
        }

        if (!response.body) {
          throw new DownloadError("undetectableType", "File is empty (0 bytes)");
        }

        const originalFilename = targetFile.FileName;
        const effectiveFilename = customFilename || originalFilename;

        // secureStreamDownload streams the body to a temporary file in the
        // target directory, applies this project's path-containment and
        // magic-byte file-type checks there, enforces the disk size cap on the
        // bytes actually received, and resolves filename conflicts; a refused
        // or failed download leaves nothing behind.
        const result = await secureStreamDownload({
          targetDir: downloadPath,
          filename: effectiveFilename,
          originalFilename,
          body: response.body,
          diagnostic: diagnostic(),
          maxBytes: DISK_MAX_FILE_SIZE,
          expectedBytes: expectedLength(response),
        });

        log(
          "INFO",
          `download_dropbox_submission_file: saved ${result.path} (${result.size} bytes, ${result.mime})`
        );

        return toolResponse({
          success: true,
          filePath: result.path,
          fileSize: result.size,
          mimeType: result.mime,
          originalFilename,
          message: `File downloaded successfully to ${result.path}`,
        });
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}
