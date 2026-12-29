/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * The announcements phase of a full-course sync: the files attached to each
 * published announcement, in a folder named by its date and title.
 */

import { effectiveDate, type NewsItem } from "../tools/get-announcements.js";
import { log } from "../utils/logger.js";
import type { NotRunReason, PhaseContext } from "./extras-types.js";
import { isRecord, type AnnouncementRecord } from "./manifest.js";
import { sanitizeComponent } from "./names.js";
import { attachmentSaver, positiveId, readFileList, readPhase } from "./submissions-sync.js";

export interface AnnouncementsOutcome {
  /** The top-level folder the announcement files were saved in. */
  folder: string;
  /** Set when the phase did not run because the run had already stopped: nothing was read, so no count here means anything. */
  notRun?: NotRunReason;
  /** Published announcements listed. `read + notReached + unusable` equals this. */
  listed: number;
  /** Published announcements read. */
  read: number;
  /** Announcements whose entry had no usable id. Each is also in `unknown`. */
  unusable: number;
  withFiles: number;
  filesDownloaded: number;
  /** Announcements whose attachments could not be listed: never to be reported as "no attachments". */
  unknown: Array<{ newsId: number; title: string; reason: string }>;
  /** Set when the announcement list itself could not be read. */
  listUnreadable?: string;
  /** Announcements the run stopped before reaching. */
  notReached: number;
  /** Announcements the run stopped in the middle of: some of their files were not saved. */
  partlySaved: number;
}

export const emptyAnnouncementsOutcome = (folder = "Announcements"): AnnouncementsOutcome => ({
  folder, listed: 0, read: 0, unusable: 0, withFiles: 0, filesDownloaded: 0, unknown: [], notReached: 0, partlySaved: 0,
});

export async function syncAnnouncements(ctx: PhaseContext): Promise<AnnouncementsOutcome> {
  const root = ctx.roots.announcements;
  const out = emptyAnnouncementsOutcome(root);
  const { apiClient, courseId, manifest } = ctx;

  const phase = await readPhase(ctx, "announcements", out);
  if (!phase) return out;
  const { entries, dirNames, caps } = phase;

  for (const rawItem of entries) {
    if (isRecord(rawItem) && rawItem.IsPublished === false) continue;
    const newsId = isRecord(rawItem) ? positiveId(rawItem.Id) : null;
    const title = isRecord(rawItem) && typeof rawItem.Title === "string" ? rawItem.Title : "";
    out.listed++;
    if (!isRecord(rawItem) || newsId === null) {
      out.unusable++;
      out.unknown.push({ newsId: 0, title, reason: "this announcement had no usable id, so its files were not looked for" });
      continue;
    }
    const item = rawItem as unknown as NewsItem;
    if (ctx.notRunReason()) {
      out.notReached++;
      continue;
    }
    out.read++;

    const list = readFileList(rawItem.Attachments, "Brightspace listed an attachment in a shape the sync does not read");
    if ("unreadable" in list) {
      out.unknown.push({ newsId, title, reason: list.unreadable });
      continue;
    }
    const { files } = list;
    if (files.length === 0) continue;
    out.withFiles++;

    try {
      const existingRecord = manifest.findAnnouncement(courseId, newsId);
      let dirRel = existingRecord?.dir;
      if (!dirRel) {
        const date = /^\d{4}-\d{2}-\d{2}/.exec(effectiveDate(item) ?? "")?.[0] ?? "undated";
        dirRel = `${root}/${dirNames.add(sanitizeComponent(`${date} ${title}`, `${date} Announcement ${newsId}`, caps.dir), true, caps.dir)}`;
      }
      const record: AnnouncementRecord = ctx.dryRun
        ? existingRecord ?? { dir: dirRel, files: Object.create(null) }
        : manifest.announcement(courseId, newsId);
      if (!ctx.dryRun && record.dir !== dirRel) {
        record.dir = dirRel;
        manifest.touch();
      }
      const save = attachmentSaver(ctx, record, caps.file);
      let incomplete = false;
      for (const file of files) {
        const result = await save(file, String(file.fileId), () => apiClient.le(courseId, `/news/${newsId}/attachments/${file.fileId}`));
        if (result.status === "saved") out.filesDownloaded++;
        if (result.status === "notAttempted") incomplete = true;
      }
      if (incomplete) out.partlySaved++;
    } catch (error) {
      if (ctx.handleStop(error)) {
        out.partlySaved++;
        continue;
      }
      log("WARN", `Course sync: announcement ${newsId} could not be saved`, error);
      out.unknown.push({ newsId, title, reason: "Unexpected error" });
    }
  }
  return out;
}
