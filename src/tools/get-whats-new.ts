/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient } from "../api/index.js";
import { GetWhatsNewSchema } from "./schemas.js";
import { errorResponse, sanitizeError, toolResponse, FIND_NEW_FILES_GUIDANCE, isAuthUnavailable, authPendingNotice, throwIfCredentialRejected } from "./tool-helpers.js";
import { resolveCoursesWithHidden, type CourseRef } from "./resolve-courses.js";
import type { SettingsHiddenCourses } from "../utils/course-filter.js";
import type { AppConfig } from "../types/index.js";
import { log } from "../utils/logger.js";
import { validateContentId } from "../utils/file-validator.js";
import { isNetworkOrDevicePath } from "../utils/sensitive-paths.js";
import { SyncInputError, planFiles, type Plan, type PlannedFile } from "../sync/course-sync.js";
import { SavedFileChecks, SavedFileError } from "../sync/saved-files.js";
import { readSavedState, type SavedCandidate, type SavedState } from "../sync/saved-topics.js";
import { CONTENT_ONLY_SCOPE, NOT_COVERED } from "../sync/summary.js";

export type Listed = {
  topicId: number;
  fileName: string;
  title: string;
  lastModified?: string;
  modulePath: string[];
  downloadArgs: { courseId: number; topicId: number };
};

type Presence =
  | { kind: "present"; path: string; marked: boolean }
  | { kind: "marked" }
  | { kind: "missing"; path: string }
  | { kind: "unchecked"; path: string; reason: string };

async function presenceOf(candidates: SavedCandidate[], checks: SavedFileChecks): Promise<Presence> {
  let missing: Presence | undefined;
  let unchecked: Presence | undefined;
  let marked = false;
  for (const candidate of candidates) {
    if (candidate.path === undefined) {
      marked = true;
      continue;
    }
    try {
      const found = await checks.find(candidate.path, candidate);
      if (found) return { kind: "present", path: found, marked: candidate.marked === true };
      missing ??= { kind: "missing", path: candidate.path };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      let reason = "it could not be checked";
      if (error instanceof SavedFileError) reason = error.message;
      else if (code === "ENOENT" || code === "ENOTDIR") reason = "the folder it was saved in was not found (moved, deleted, or its drive is not connected)";
      else if (typeof code === "string") reason += ` (${code})`;
      unchecked ??= { kind: "unchecked", path: candidate.path, reason };
    }
  }
  if (marked) return { kind: "marked" };
  return unchecked ?? missing!;
}

export interface CourseDiff {
  plan: Plan;
  state: SavedState;
  repeatedFileEntries: number;
  topicIdCollisions: number[];
  unsaved: Listed[];
  savedFileMissing: Array<Listed & { savedTo: string }>;
  couldNotCheck: Array<Listed & { savedTo: string; reason: string }>;
  /** Includes renamed files and topics marked saved without a path. */
  savedCount: number;
  /** Of those, topics the student marked saved (with or without a path). Without a path the server never checked a file. */
  markedSavedCount: number;
  /** The marked topics' ids, at most MAX_MARKED_IDS. */
  markedTopicIds: number[];
}

const MAX_MARKED_IDS = 500;
const FILE_CHECK_BATCH = 16;

/** Bucket possible repeats in the same module; compare the actual rows before collapsing. */
function fileEntryIdentity(file: PlannedFile): string | undefined {
  const topic = file.sources.at(-1);
  if (topic === undefined) return undefined;
  try {
    return JSON.stringify([file.segments, topic]);
  } catch {
    return undefined;
  }
}

function fileEntriesForDiff(files: PlannedFile[]) {
  const seen = new Map<number, { first: PlannedFile; identities?: Map<string | undefined, PlannedFile> }>();
  const collisions = new Set<number>();
  const checked = files.filter((file) => {
    const previous = seen.get(file.topicId);
    if (!previous) {
      seen.set(file.topicId, { first: file });
      return true;
    }
    const identities = previous.identities ??= new Map([[fileEntryIdentity(previous.first), previous.first]]);
    const identity = fileEntryIdentity(file);
    const matching = identity === undefined ? undefined : identities.get(identity);
    if (matching && isDeepStrictEqual(file.segments, matching.segments) &&
      isDeepStrictEqual(file.sources.at(-1), matching.sources.at(-1))) return false;
    if (identity !== undefined && !matching) identities.set(identity, file);
    collisions.add(file.topicId);
    return true;
  });
  return { checked, repeatedFileEntries: files.length - checked.length, topicIdCollisions: [...collisions] };
}

/** The course's current file topics, set against everything recorded as saved. Shared with mark_course_files_saved. */
export async function diffCourse(apiClient: D2LApiClient, courseId: number, moduleId: number | undefined, extraRoots: string[]): Promise<CourseDiff> {
  // Read fresh, like the sync: a cached copy would hide what the instructor released since.
  // A failure here propagates (sign-in guidance included), never an empty list.
  const toc = await apiClient.get<unknown>(apiClient.le(courseId, "/content/toc"));
  const plan = planFiles(toc, moduleId, new Map());
  const checks = new SavedFileChecks();
  const state = await readSavedState(apiClient.origin, courseId, extraRoots, checks);

  const { checked, repeatedFileEntries, topicIdCollisions } = fileEntriesForDiff(plan.files);
  const diff: CourseDiff = {
    plan, state, repeatedFileEntries, topicIdCollisions,
    unsaved: [], savedFileMissing: [], couldNotCheck: [], savedCount: 0, markedSavedCount: 0, markedTopicIds: [],
  };
  const results = new Map<number, Presence>();
  for (let start = 0; start < checked.length; start += FILE_CHECK_BATCH) {
    await Promise.all(checked.slice(start, start + FILE_CHECK_BATCH).map(async ({ topicId }) => {
      const candidates = state.topics.get(topicId);
      if (candidates) results.set(topicId, await presenceOf(candidates, checks));
    }));
  }
  for (const file of checked) {
    const listed: Listed = {
      topicId: file.topicId,
      fileName: file.name,
      title: file.title,
      ...(file.lastModified ? { lastModified: file.lastModified } : {}),
      modulePath: file.segments,
      downloadArgs: { courseId, topicId: file.topicId },
    };
    const presence = results.get(file.topicId);
    if (!presence) {
      diff.unsaved.push(listed);
      continue;
    }
    if (presence.kind === "present" || presence.kind === "marked") {
      diff.savedCount++;
      if (presence.kind === "marked" || presence.marked) {
        diff.markedSavedCount++;
        if (diff.markedTopicIds.length < MAX_MARKED_IDS) diff.markedTopicIds.push(file.topicId);
      }
    } else if (presence.kind === "missing") diff.savedFileMissing.push({ ...listed, savedTo: presence.path });
    else diff.couldNotCheck.push({ ...listed, savedTo: presence.path, reason: presence.reason });
  }
  return diff;
}

const UNSAVED_NOTE =
  "unsaved lists topics the server has no record of saving. A file the student already has from before this version, or saved another way (browser download, manual copy), appears here too, so ask before downloading everything again. For files the student says they already have, ask which ones and record them with mark_course_files_saved instead of downloading them. A listed topic may not be open yet (locked, hidden or outside its release dates); download_file says why when it can. " + CONTENT_ONLY_SCOPE;

/** What the counters cover: the whole table, or only the module asked for. */
function tocNote(moduleId: number | undefined): string {
  const sum = "topics is every topic counted: fileTopicCount plus link, media, broken and other in nonFileCounts. topicTypes counts topics by Brightspace's TypeIdentifier (the kind of item, such as File or Link), followed by a slash and its numeric TopicType only when Brightspace gives one; unknown means it gave no TypeIdentifier.";
  return moduleId === undefined
    ? `${sum} If get_course_content shows more topics than this, Brightspace's table of contents does not include them (they are in none of these lists); use get_course_content to see them.`
    : `${sum} These counts are for module ${moduleId} and the modules inside it only, not the whole course. Compare them with get_course_content for that module, and leave moduleId out to count the whole table.`;
}

const ALL_COURSES_CONCURRENCY = 4;

/** One course's answer, and the notices that go with it. */
interface CourseAnswer {
  body: Record<string, unknown>;
  notices: string[];
  complete: boolean;
}

/**
 * What one course's diff says. With `shared` set (the all-courses answer), the notes that are the
 * same for every course are left out here and given once at the top.
 */
function describeCourse(courseId: number, moduleId: number | undefined, diff: CourseDiff, shared: boolean): CourseAnswer {
  const { plan, state, unsaved, savedFileMissing, couldNotCheck, savedCount, markedSavedCount, markedTopicIds, repeatedFileEntries, topicIdCollisions } = diff;

  const notices: string[] = [];
  if (state.unreadable.length > 0) {
    notices.push(
      "Some records of what is saved could not be read (see stateUnreadable). The topics in unsaved have no readable record and may already be saved. " +
      "Do not tell the user nothing is new, or that these files are missing; say the records could not be read, and ask before downloading again."
    );
  }
  if (state.unreadable.some((entry) => entry.lostRecords)) {
    notices.push("The saved-topic ledger was damaged and set aside, so earlier saves are unknown: files saved before then are listed in unsaved even if the student has them.");
  }
  if (markedSavedCount > 0) {
    notices.push(`${markedSavedCount} topic${markedSavedCount === 1 ? " is" : "s are"} marked saved (the student said they have them) and counted in savedCount, but the server never checked a file for the ones marked without a path. Their ids are in markedTopicIds.`);
  }
  if (savedFileMissing.length > 0) {
    notices.push("savedFileMissing lists files missing from the recorded path with no matching rename found. Ask about moves or renames before downloading again. If the student confirms a new path, use mark_course_files_saved.");
  }
  if (couldNotCheck.length > 0) {
    notices.push("couldNotCheck lists topics recorded as saved whose file or folder could not be checked (for example a drive that is not connected). Do not report them as saved or as missing.");
  }
  if (plan.truncated) {
    notices.push("The course's table of contents is larger than is read, so part of it was cut off. Topics beyond the cut-off are in none of these lists.");
  }
  if (plan.unreadEntries > 0) {
    notices.push(`${plan.unreadEntries} entr${plan.unreadEntries === 1 ? "y" : "ies"} in the table of contents could not be read as topics or modules, so they are in none of these lists.`);
  }
  if (topicIdCollisions.length > 0) {
    const ids = topicIdCollisions.slice(0, 8).join(", ");
    const more = topicIdCollisions.length > 8 ? ", and others" : "";
    notices.push(`Distinct file entries share a topic ID (${ids}${more}). Identical downloadArgs refer to the same download.`);
  }
  if (state.unreadable.length) diagnostic()?.partial("ledger");
  if (couldNotCheck.length) diagnostic()?.partial("verifyFiles");
  if (plan.truncated || plan.unreadEntries) diagnostic()?.partial("inventory", plan.truncated ? "truncated" : "unreadable");
  const complete = state.unreadable.length === 0 && couldNotCheck.length === 0 && !plan.truncated && plan.unreadEntries === 0;

  log("INFO", `get_whats_new: course ${courseId}: ${unsaved.length} unsaved, ${savedFileMissing.length} saved but missing, ${savedCount} saved${complete ? "" : " (incomplete)"}`);

  // `unavailable` is left out of the counts: this tool does not read each topic's release state, so it would always be 0.
  const { unavailable: _notRead, ...nonFileCounts } = plan.nonFiles;
  const body = {
    courseId,
    ...(moduleId !== undefined ? { moduleId } : {}),
    complete,
    fileTopicCount: plan.files.length,
    ...(repeatedFileEntries > 0 ? { repeatedFileEntries } : {}),
    savedCount,
    markedSavedCount,
    ...(markedTopicIds.length > 0 ? { markedTopicIds } : {}),
    ...(markedSavedCount > markedTopicIds.length ? { markedTopicIdsTruncated: true } : {}),
    ...(shared ? {} : { unsavedNote: UNSAVED_NOTE, notCovered: NOT_COVERED }),
    unsaved,
    savedFileMissing,
    ...(couldNotCheck.length > 0 ? { couldNotCheck } : {}),
    ...(state.unreadable.length > 0 ? { stateUnreadable: state.unreadable } : {}),
    ...(plan.truncated ? { tocTruncated: true } : {}),
    nonFileCounts,
    tableOfContents: {
      modules: plan.modulesSeen,
      topics: plan.topicsSeen,
      unreadEntries: plan.unreadEntries,
      topicTypes: plan.typeCounts,
      ...(shared ? {} : { note: tocNote(moduleId) }),
    },
  };
  return { body, notices, complete };
}

async function checkSyncFolder(syncFolder: string): Promise<ReturnType<typeof errorResponse> | undefined> {
  if (isNetworkOrDevicePath(syncFolder)) return errorResponse("syncFolder is a network or device path (starting with \\\\ or //), which is never opened. Use a local folder or a mapped drive letter.", "invalidInput");
  if (!path.isAbsolute(syncFolder)) return errorResponse("syncFolder must be an absolute path.", "invalidInput");
  try {
    await new SavedFileChecks().requireFolder(path.resolve(syncFolder));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOTDIR") return errorResponse(`syncFolder is not a folder: ${syncFolder}`, "invalidInput");
    return errorResponse(
      code === "ENOENT"
        ? `syncFolder does not exist: ${syncFolder}. Check the path (or that its drive is connected), then retry.`
        : `syncFolder could not be opened: ${syncFolder}${typeof code === "string" ? ` (${code})` : ""}.`,
      "invalidInput",
    );
  }
  return undefined;
}

type CourseOutcome = { course: CourseRef; diff: CourseDiff } | { course: CourseRef; error: unknown };

/** Read every course, at most ALL_COURSES_CONCURRENCY at a time. A course that fails is kept, never dropped. */
async function diffCourses(apiClient: D2LApiClient, courses: CourseRef[], extraRoots: string[]): Promise<CourseOutcome[]> {
  const outcomes: CourseOutcome[] = new Array(courses.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < courses.length) {
      const index = next++;
      const course = courses[index];
      try {
        outcomes[index] = { course, diff: await diffCourse(apiClient, course.id, undefined, extraRoots) };
      } catch (error) {
        outcomes[index] = { course, error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(ALL_COURSES_CONCURRENCY, courses.length) }, worker));
  return outcomes;
}

interface UnreadCourse {
  courseId: number;
  courseName: string | null;
  reason: string;
  status?: number;
}

function whyUnread(error: unknown): { reason: string; status?: number } {
  if (isAuthUnavailable(error)) return { reason: "sign-in to Brightspace was still in progress" };
  const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : undefined;
  if (status === 403) return { reason: "Brightspace refused access to this course's contents", status };
  return { reason: status === undefined ? "Brightspace could not be read for this course" : `Brightspace answered with an error for this course (${status})`, ...(status === undefined ? {} : { status }) };
}

async function whatsNewAcrossCourses(apiClient: D2LApiClient, config: AppConfig, syncFolder: string | undefined) {
  diagnostic()?.step("inventory");
  let enrollmentListIncomplete = false;
  const { courses, hidden } = await resolveCoursesWithHidden(apiClient, config, undefined, () => { enrollmentListIncomplete = true; });
  // Even a final, complete page can repeat a course from a previous page.
  const distinct = [...new Map(courses.map((course) => [course.id, course])).values()];
  const outcomes = await diffCourses(apiClient, distinct, syncFolder === undefined ? [] : [syncFolder]);

  const read: Array<Record<string, unknown>> = [];
  const unread: UnreadCourse[] = [];
  const notFull: number[] = [];
  const pending: unknown[] = [];
  let unsavedTotal = 0;
  for (const outcome of outcomes) {
    const { course } = outcome;
    if ("error" in outcome) {
      throwIfCredentialRejected(outcome.error);
      if (isAuthUnavailable(outcome.error)) pending.push(outcome.error);
      else log("INFO", `get_whats_new: could not read course ${course.id}`, outcome.error);
      unread.push({ courseId: course.id, courseName: course.name, ...whyUnread(outcome.error) });
      continue;
    }
    const answer = describeCourse(course.id, undefined, outcome.diff, true);
    unsavedTotal += outcome.diff.unsaved.length;
    if (!answer.complete) notFull.push(course.id);
    read.push({
      ...answer.body,
      courseName: course.name,
      ...(answer.notices.length > 0 ? { notice: answer.notices.join(" ") } : {}),
    });
  }
  if (enrollmentListIncomplete || unread.length > 0) diagnostic()?.partial("inventory", "unreadable");

  const notices: string[] = [];
  if (enrollmentListIncomplete) {
    notices.push("Brightspace did not return a complete course list. Some courses may be missing. Do not report this as everything new across all courses; retry or ask for a known course by courseId.");
  } else if (courses.length === 0) {
    notices.push("No enrolled courses were left to check (none are active, or the course settings hide them all), so this list is empty because nothing was read, not because nothing is new.");
  }
  if (unread.length > 0) {
    notices.push(
      `${unread.length} course(s) (${unread.map((course) => course.courseId).join(", ")}) could not be read (see unreadCourses), so what is new in them is unknown. ` +
      "Do not tell the user those courses have nothing new: say they could not be read, or call get_whats_new again with that courseId."
    );
  }
  if (pending.length > 0) notices.push(authPendingNotice(pending[0]));
  if (notFull.length > 0) {
    notices.push(`Course(s) ${notFull.join(", ")} were read but not in full (complete is false in each; read that course's notice). Do not tell the user those courses have nothing new.`);
  }
  if (hidden) notices.push(hiddenNotice(hidden));
  if (unsavedTotal > 0) {
    notices.push("To pull what is new, ask the student where to save, then call download_file for each listed topic with its downloadArgs. Ask before downloading anything the student may already have (see unsavedNote).");
  }

  return toolResponse({
    allCourses: true,
    complete: !enrollmentListIncomplete && unread.length === 0 && notFull.length === 0,
    ...(enrollmentListIncomplete ? { enrollmentListIncomplete: true } : {}),
    courseCount: read.length,
    unsavedTotal,
    unsavedNote: UNSAVED_NOTE,
    notCovered: NOT_COVERED,
    tableOfContentsNote: tocNote(undefined),
    courses: read,
    ...(unread.length > 0 ? { unreadCourses: unread } : {}),
    ...(hidden ? { hiddenByCourseSettings: hidden } : {}),
    ...(notices.length > 0 ? { notice: notices.join(" ") } : {}),
  });
}

function hiddenNotice(hidden: SettingsHiddenCourses): string {
  return `${hidden.ids.length} enrolled course(s) (${hidden.ids.join(", ")}) are hidden by this server's course settings (${hidden.settings.join(", ")}), so they were not checked. ` +
    "Do not tell the user those courses have nothing new or that they are not enrolled: call get_whats_new with that courseId, which reads a hidden course.";
}

/**
 * Register get_whats_new tool
 */
export function registerGetWhatsNew(server: McpServer, apiClient: D2LApiClient, config: AppConfig): void {
  readTools(server).registerTool("get_whats_new", {
      title: "Get What's New",
      annotations: { readOnlyHint: true },
      description:
        "PULL what is new: list the course files the student has not downloaded yet, for every active course in one call (leave courseId out) or for one course (courseId). This tool only lists; it downloads nothing, so after it you must pull the files with download_file, using each listed topic's downloadArgs, once the student says where to save them. " +
        "Say what is new in a course: the file topics in its Content area that the student has not saved yet, found by comparing topic ids with what download_file (when it saved to disk) and download_course_files saved. Use this whenever the user asks what is new, what the instructor released, what they are missing, what is new in their classes, or to pull or sync a course or all their courses. Leave courseId out for \"my classes\" or \"everything\": do not call it once per course. With courseId left out the answer has one entry per course in courses, with each entry's own complete flag and notice, plus unreadCourses for any course that could not be read; moduleId needs a courseId. It checks the Content area only: " + CONTENT_ONLY_SCOPE + " An empty unsaved list does not mean the whole course is saved. It reads the course's current table of contents fresh, so it also finds a file that was uploaded long ago and only released now. IMPORTANT: unsaved means the server has no record of saving it. A file the student already has from before this version, or saved another way (browser download, manual copy), appears as unsaved, so ask the user before downloading everything again; for files they already have, use mark_course_files_saved to record them without downloading (ask first, and never mark files as saved just to shorten this list). A listed topic may not be open yet (locked, hidden or outside its release dates); download_file explains why when it can. A verified rename in the original folder counts as saved. For savedFileMissing, ask about moves or renames before downloading again. Use mark_course_files_saved with a confirmed new path. markedSavedCount counts student marks, including those without a path to check. Each listed topic has downloadArgs for download_file, plus its title and lastModified when known; ask the user where to save before downloading, and never guess a folder. If complete is false, or there is a notice, something could not be read: say so, and never tell the user there is nothing new. syncFolder is read for this call only (it is not remembered): pass it again on every call. " +
        FIND_NEW_FILES_GUIDANCE,
      inputSchema: GetWhatsNewSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "get_whats_new tool called", { args });
        const { courseId, moduleId, syncFolder } = GetWhatsNewSchema.parse(args);
        diagnostic()?.begin(syncFolder === undefined ? "ledger" : "syncFolder", "destination");
        if (courseId === undefined && moduleId !== undefined) {
          return errorResponse("moduleId belongs to one course. Pass courseId with it, or leave both out to check every course.", "invalidInput");
        }
        if (courseId !== undefined) validateContentId(courseId);
        if (syncFolder !== undefined) {
          const refused = await checkSyncFolder(syncFolder);
          if (refused) return refused;
        }
        if (courseId === undefined) return await whatsNewAcrossCourses(apiClient, config, syncFolder);

        let diff: CourseDiff;
        try {
          diagnostic()?.step("inventory");
          diff = await diffCourse(apiClient, courseId, moduleId, syncFolder === undefined ? [] : [syncFolder]);
        } catch (error) {
          if (error instanceof SyncInputError) return errorResponse(error.message, "invalidInput");
          throw error;
        }
        const { body, notices } = describeCourse(courseId, moduleId, diff, false);
        return toolResponse({ ...body, ...(notices.length > 0 ? { notice: notices.join(" ") } : {}) });
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}
