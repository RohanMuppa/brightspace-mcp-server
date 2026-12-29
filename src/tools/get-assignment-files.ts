/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { GetAssignmentFilesSchema } from "./schemas.js";
import { errorResponse, toolResponse } from "./tool-helpers.js";
import { describeAttachment, readAttachment } from "./attachment-reader.js";
import type { FolderList } from "./dropbox.js";
import { assignmentLinkResolver } from "./assignment-links.js";
import { log } from "../utils/logger.js";

export { fileKind } from "./attachment-reader.js";

/**
 * The files an instructor attached to an assignment: the spec PDF, the starter
 * workbook, the rubric. Brightspace embeds these in the dropbox folder object
 * itself. The dedicated /attachments/ listing endpoint answers 404 on the
 * tenant this was measured against, so the embedded list is the only index,
 * and the per-file download path is what actually serves the bytes.
 *
 * This tool returns content. download_file saves content to disk. A student
 * asking what they have to do wants the former.
 */

export function registerGetAssignmentFiles(server: McpServer, apiClient: D2LApiClient, baseUrl?: string): void {
  readTools(server).registerTool("get_assignment_files", {
    title: "Get Assignment Files",
    annotations: { readOnlyHint: true },
    inputSchema: GetAssignmentFilesSchema,
    description:
      "Read the files an instructor attached to an assignment: the spec or instructions PDF, a starter workbook, a rubric document. Call it with just courseId to see which assignments have attachments, then with folderId and fileId to read one. Use this when the user asks what an assignment requires, what the instructions say, or to summarize a handout. Returns the text itself. Use download_file instead when the user wants the file saved to disk.",
  },
  async ({ courseId, folderId, fileId, extractText, maxChars }) => {
    diagnostic()?.begin(fileId === undefined ? "list" : extractText ? "extract" : "metadata", "listing");

    if (fileId !== undefined && folderId === undefined) {
      diagnostic()?.fail("invalidInput");
      return toolResponse({
        courseId,
        error: "folderId is required when fileId is given.",
      });
    }

    const raw = await apiClient.get<FolderList | null>(apiClient.le(courseId, "/dropbox/folders/"), {
      ttl: DEFAULT_CACHE_TTLS.assignments,
    });
    const listedFolders = Array.isArray(raw) ? raw : raw?.Objects;
    // Keep the existing invalid-argument path when fileId has no folderId.
    if (!Array.isArray(listedFolders) && (fileId === undefined || folderId !== undefined)) {
      diagnostic()?.fail("unreadable");
      return errorResponse(
        "Brightspace returned an unreadable assignment folder list. Do not treat this as no folders " +
        "or as a missing assignment. Check the course in Brightspace.", "unknown"
      );
    }
    const folders = (listedFolders ?? [])
      .filter((folder) => folder.IsHidden !== true)
      .filter((folder) => folderId === undefined || folder.Id === folderId);
    const assignmentLink = assignmentLinkResolver(apiClient, baseUrl, courseId);

    if (folderId !== undefined && folders.length === 0) {
      diagnostic()?.fail("notFound");
      return toolResponse({
        courseId,
        folderId,
        error: `No visible assignment with id ${folderId} in course ${courseId}.`,
      });
    }

    // Read one file.
    if (fileId !== undefined) {
      const folder = folders[0];
      const attachment = (folder.Attachments ?? []).find((a) => a.FileId === fileId);
      if (!attachment) {
        diagnostic()?.fail("notFound");
        return toolResponse({
          courseId,
          folderId,
          fileId,
          error: `No attachment with id ${fileId} on assignment "${folder.Name}".`,
          available: (folder.Attachments ?? []).map((attachment) => ({
            ...describeAttachment(attachment),
            downloadArgs: { courseId, folderId, fileId: attachment.FileId, source: "assignmentAttachment" },
          })),
        });
      }
      const file = await readAttachment(
        apiClient,
        apiClient.le(courseId, `/dropbox/folders/${folderId}/attachments/${fileId}`),
        attachment,
        extractText,
        maxChars
      );
      file.downloadArgs = { courseId, folderId, fileId, source: "assignmentAttachment" };
      return toolResponse({
        courseId,
        folderId,
        folderName: folder.Name,
        ...await assignmentLink(folder),
        file,
      });
    }

    // Discovery: which assignments have files, without downloading any.
    const withFiles = await Promise.all(folders
      .filter((folder) => (folder.Attachments ?? []).length > 0)
      .map(async (folder) => ({
        folderId: folder.Id,
        folderName: folder.Name,
        dueDate: folder.DueDate,
        ...await assignmentLink(folder),
        attachments: (folder.Attachments ?? []).map((attachment) => ({
          ...describeAttachment(attachment),
          downloadArgs: { courseId, folderId: folder.Id, fileId: attachment.FileId, source: "assignmentAttachment" },
        })),
      })));

    log(
      "INFO",
      `get_assignment_files: ${withFiles.length} assignments with attachments in course ${courseId}`
    );
    return toolResponse({
      courseId,
      assignments: withFiles,
      ...(withFiles.length === 0
        ? { note: "No assignment in this course has an attached file." }
        : {}),
    });
  });
}
