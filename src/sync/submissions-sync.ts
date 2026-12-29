/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * The assignments phase of a full-course sync: for each visible assignment
 * folder, the student's own submitted files, the instructor's attachments, the
 * feedback attachments, and a feedback.md. Whatever Brightspace did not answer
 * is recorded as unknown, never as "none".
 */

import { ApiError, NetworkError } from "../api/errors.js";
import { fetchCurrentUserId } from "../tools/group-membership.js";
import { toOutputAssessment, type RubricAssessmentDto, type RubricDto } from "../tools/get-assignment-rubric.js";
import { feedbackText, feedbackUnreadable } from "../utils/feedback.js";
import { log } from "../utils/logger.js";
import {
  readMyFeedback,
  readMySubmissions,
  submissionFileUrl,
  type DropboxFeedback,
} from "../utils/dropbox-submissions.js";
import { renderFeedbackMarkdown, type FeedbackDocInput, type NotSaved, type RubricDoc } from "./feedback-markdown.js";
import type { NotRunReason, PhaseContext, SaveOutcome } from "./extras-types.js";
import { isRecord, type AssignmentRecord, type AnnouncementRecord } from "./manifest.js";
import { MAX_NAME_CHARS as NAME_CHARS, NameSet, foldKey, sanitizeComponent } from "./names.js";

export interface AssignmentsOptions {
  /** The student's own files, feedback.md and feedback attachments. */
  submissions: boolean;
  /** The instructor's attachments on each assignment. */
  assignmentFiles: boolean;
}

export type UnknownWhat = "submissions" | "feedback" | "feedbackFiles" | "attachments";

export interface AssignmentsOutcome {
  /** The top-level folder the assignments were saved in. */
  folder: string;
  /** Set when the phase did not run because the run had already stopped: nothing was read, so no count below means anything. */
  notRun?: NotRunReason;
  /** Folders listed and not hidden. `folders + foldersPartlySaved + foldersNotReached + foldersUnusable` equals this. */
  foldersListed: number;
  /** Folders finished: everything Brightspace listed for them was saved or already there, and feedback.md was written or kept. */
  folders: number;
  hiddenFoldersSkipped: number;
  /** Folders whose entry had no usable id, so they could not be read. Each is also in `unknown`. */
  foldersUnusable: number;
  groupFolders: number;
  /** Folders the run stopped before reaching (a cap, a deadline, a cancel or a lost sign-in). */
  foldersNotReached: number;
  /** Folders the run stopped in the middle of: some of their files were saved, and no feedback.md was written. */
  foldersPartlySaved: number;
  submissionFilesDownloaded: number;
  assignmentFilesDownloaded: number;
  feedbackFilesDownloaded: number;
  /** feedback.md written new, refreshed because the render changed, left because nothing changed, and left because the student edited it. */
  feedbackWritten: number;
  feedbackRefreshed: number;
  feedbackUnchanged: number;
  feedbackEditedNotRefreshed: number;
  notSubmitted: number;
  /** What Brightspace did not answer: never to be reported as "none". */
  unknown: Array<{ folderId: number; name: string; what: UnknownWhat; reason: string }>;
  /** Set when the assignment list itself could not be read. */
  listUnreadable?: string;
}

export const emptyAssignmentsOutcome = (folder = "Assignments"): AssignmentsOutcome => ({
  folder,
  foldersListed: 0,
  folders: 0,
  foldersUnusable: 0,
  hiddenFoldersSkipped: 0,
  groupFolders: 0,
  foldersNotReached: 0,
  foldersPartlySaved: 0,
  submissionFilesDownloaded: 0,
  assignmentFilesDownloaded: 0,
  feedbackFilesDownloaded: 0,
  feedbackWritten: 0,
  feedbackRefreshed: 0,
  feedbackUnchanged: 0,
  feedbackEditedNotRefreshed: 0,
  notSubmitted: 0,
  unknown: [],
});

const MIN_NAME_CHARS = 16;
/** The longest sub-folder name ("submission files"). */
const SUB_FOLDER_CHARS = 16;
const MY_FILES = "my files";
const GROUP_FILES = "submission files";
const ASSIGNMENT_FILES = "assignment files";
const FEEDBACK_FILES = "feedback files";
export const NO_FILE_LIST = "Brightspace's answer had no file list";
const ODD_FILE_LIST = "Brightspace listed a file in a shape the sync does not read";

export const positiveId = (value: unknown): number | null => {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

/** One short reason, from a fixed vocabulary: nothing from a response body is echoed. */
export function describeStatus(status: number | null | undefined): string {
  if (status === 403) return "Brightspace refused the request: 403";
  if (typeof status === "number") return `Brightspace answered ${status}`;
  return "Brightspace could not be reached or answered unexpectedly";
}

export function describeRead(error: unknown): string {
  if (error instanceof ApiError) return describeStatus(error.status);
  if (error instanceof NetworkError) return "Could not connect to Brightspace";
  const status = (error as { status?: unknown } | null)?.status;
  return describeStatus(typeof status === "number" ? status : null);
}

/**
 * How many characters a name may have so the longest path stays within the
 * budget: the folder name takes 40% of what is left, the file name the rest.
 * Without a budget (anywhere but Windows) the usual 150.
 */
export function nameCaps(ctx: Pick<PhaseContext, "budget" | "rootLength">, root: string, subChars: number): { dir: number; file: number } {
  if (!Number.isFinite(ctx.budget)) return { dir: NAME_CHARS, file: NAME_CHARS };
  const left = ctx.budget - (ctx.rootLength + 1 + root.length + 1 + 1 + (subChars > 0 ? subChars + 1 : 0));
  const dir = Math.min(NAME_CHARS, Math.max(MIN_NAME_CHARS, Math.floor(left * 0.4)));
  return { dir, file: Math.min(NAME_CHARS, Math.max(MIN_NAME_CHARS, left - dir)) };
}

interface Attachment {
  fileId: number;
  fileName: string;
}

interface Wanted extends Attachment {
  key: string;
  url: string;
}

type FileList = { files: Attachment[] } | { unreadable: string };

/** An absent list is unknown. Only a present, empty list is "none". */
export function readFileList(value: unknown, malformed = ODD_FILE_LIST): FileList {
  if (!Array.isArray(value)) return { unreadable: NO_FILE_LIST };
  const files: Attachment[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) return { unreadable: malformed };
    const fileId = positiveId(raw.FileId);
    if (fileId === null) return { unreadable: malformed };
    files.push({ fileId, fileName: typeof raw.FileName === "string" ? raw.FileName : `File ${fileId}` });
  }
  return { files };
}

/** Both optional phases read fresh, with the same cancellation and unknown-list rules. */
export async function readPhase(ctx: PhaseContext, kind: keyof PhaseContext["roots"], out: Pick<AssignmentsOutcome, "notRun" | "listUnreadable">) {
  const { apiClient, courseId, manifest, signal } = ctx;
  const stopped = ctx.notRunReason();
  if (stopped) {
    out.notRun = stopped;
    return;
  }
  const assignments = kind === "assignments";
  let raw: unknown;
  try {
    const url = apiClient.le(courseId, assignments ? "/dropbox/folders/" : "/news/");
    raw = await apiClient.get<unknown>(url, { signal });
  } catch (error) {
    // A 404 means the course has no such tool. Other failures leave the list unknown.
    if (ctx.handleStop(error)) out.notRun = ctx.notRunReason() ?? "cancelled";
    else if ((error as { status?: unknown } | null)?.status !== 404) out.listUnreadable = describeRead(error);
    return;
  }
  const entries = isRecord(raw) ? raw.Objects : raw;
  if (!Array.isArray(entries)) {
    out.listUnreadable = "Brightspace answered in a shape the sync does not read";
    return;
  }
  const root = ctx.roots[kind];
  const dirNames = new NameSet();
  const records = assignments ? manifest.assignmentRecords(courseId) : manifest.announcementRecords(courseId);
  for (const [, record] of records) {
    const parts = record.dir.split("/");
    if (parts.length === 2 && parts[0] === root) dirNames.add(parts[1], true);
  }
  const caps = nameCaps(ctx, root, assignments ? SUB_FOLDER_CHARS : 0);
  return { entries, caps, dirNames };
}

/** Reserve recorded names in this directory before allocating names for new files. */
export function attachmentSaver(ctx: PhaseContext, record: AssignmentRecord | AnnouncementRecord, cap: number, folder?: string) {
  const segments = record.dir.split("/");
  if (folder) segments.push(folder);
  const prefix = `${segments.join("/")}/`;
  const names = new NameSet();
  for (const { path } of Object.values(record.files)) {
    const name = path.slice(prefix.length);
    if (path.startsWith(prefix) && !name.includes("/")) names.add(name);
  }
  return (file: Attachment, key: string, url: () => string): Promise<SaveOutcome> => {
    const clean = sanitizeComponent(file.fileName, `File ${file.fileId}`, cap);
    const prior = record.files[key];
    // Assignment keys span several subfolders. Their paths must not collide across submissions.
    const taken = folder && new Set(Object.entries(record.files).filter(([k]) => k !== key).map(([, entry]) => foldKey(entry.path)));
    return ctx.saveFile({
      segments,
      name: prior ? clean : names.add(clean, false, cap),
      prior,
      ownedByOther: taken ? (candidate) => taken.has(foldKey(candidate)) : undefined,
      open: async (signal) => ({ response: await ctx.apiClient.getRaw(url(), { signal }) }),
      onSaved: (entry) => {
        record.files[key] = entry;
        ctx.manifest.touch();
      },
    });
  };
}

export async function syncAssignments(ctx: PhaseContext, options: AssignmentsOptions): Promise<AssignmentsOutcome> {
  const root = ctx.roots.assignments;
  const out = emptyAssignmentsOutcome(root);
  const { apiClient, courseId, manifest } = ctx;

  const phase = await readPhase(ctx, "assignments", out);
  if (!phase) return out;
  const { entries, dirNames, caps } = phase;
  /** A stop that ends the work in a folder: not a cap, which only matters when a file was actually left. */
  const hardStop = (): boolean => ["auth", "cancelled", "deadline"].includes(ctx.notRunReason() ?? "");

  for (const rawFolder of entries) {
    if (isRecord(rawFolder) && rawFolder.IsHidden === true) {
      out.hiddenFoldersSkipped++;
      continue;
    }
    out.foldersListed++;
    const folderId = isRecord(rawFolder) ? positiveId(rawFolder.Id) : null;
    if (!isRecord(rawFolder) || folderId === null) {
      out.foldersUnusable++;
      out.unknown.push({
        folderId: 0,
        name: isRecord(rawFolder) && typeof rawFolder.Name === "string" ? rawFolder.Name : "",
        what: "submissions",
        reason: "this assignment had no usable id, so it was not saved",
      });
      continue;
    }
    if (ctx.notRunReason()) {
      out.foldersNotReached++;
      continue;
    }
    const name = typeof rawFolder.Name === "string" ? rawFolder.Name : "";
    const isGroup = rawFolder.GroupTypeId !== null && rawFolder.GroupTypeId !== undefined;
    const unknown = (what: UnknownWhat, reason: string) => out.unknown.push({ folderId, name, what, reason });

    try {
      if (await oneAssignment(folderId)) {
        out.folders++;
        if (isGroup) out.groupFolders++;
      } else out.foldersPartlySaved++;
    } catch (error) {
      out.foldersPartlySaved++;
      if (ctx.handleStop(error)) continue;
      log("WARN", `Course sync: assignment ${folderId} could not be saved`, error);
      unknown("submissions", "Unexpected error");
    }

    /** Returns false when the run stopped before the folder was finished. */
    async function oneAssignment(folderId: number): Promise<boolean> {
      const existingRecord = manifest.findAssignment(courseId, folderId);
      const dirRel = existingRecord?.dir || `${root}/${dirNames.add(sanitizeComponent(name, `Assignment ${folderId}`, caps.dir), true, caps.dir)}`;
      const dirSegments = dirRel.split("/");
      const record: AssignmentRecord = ctx.dryRun ? existingRecord ?? { dir: dirRel, files: Object.create(null) } : manifest.assignment(courseId, folderId);
      if (!ctx.dryRun && record.dir !== dirRel) {
        record.dir = dirRel;
        ctx.manifest.touch();
      }

      const mine = options.submissions ? await readMySubmissions(apiClient, courseId, folderId, { signal: ctx.signal }) : undefined;
      if (mine && hardStop()) return false;
      if (mine?.known && mine.submissions.length === 0) out.notSubmitted++;
      if (mine && !mine.known) unknown("submissions", describeStatus(mine.status));

      let feedback: Awaited<ReturnType<typeof readMyFeedback>> | undefined;
      let feedbackUnknown: string | undefined;
      if (mine) {
        feedback = await readMyFeedback(apiClient, courseId, { Id: folderId, GroupTypeId: isGroup ? Number(rawFolder.GroupTypeId) : null }, mine, { signal: ctx.signal });
        if (hardStop()) return false;
        if (feedback.status === "restricted") feedbackUnknown = describeStatus(403);
        else if (feedback.status === "error") feedbackUnknown = "Brightspace did not return the feedback";
        else if (feedback.groupRouteSkipped) {
          feedbackUnknown = "this is a group assignment, and the student feedback route is not read for groups, so group feedback is unknown";
        } else if (feedback.fallbackUnknown) {
          feedbackUnknown = `the other feedback route could not be read: ${describeStatus(feedback.fallbackUnknown.status)}`;
        } else if (feedback.feedback === null && !mine.known) {
          feedbackUnknown = "the submission list could not be read, so the other feedback routes were not tried";
        }
        if (feedbackUnknown) unknown("feedback", feedbackUnknown);
        // The rest of the feedback is still good: feedback.md says "unknown" only where the comment would be.
        else if (hasUnreadableComment(feedback.feedback)) unknown("feedback", UNREADABLE_COMMENT);
      }

      let incomplete = false;
      const saveGroup = async (folder: string, wanted: Wanted[], count: () => void): Promise<{ listed: string[]; notSaved: NotSaved }> => {
        const save = attachmentSaver(ctx, record, caps.file, folder);
        const listed: string[] = [];
        const notSaved: NotSaved = { failed: 0, empty: 0, notYet: 0 };
        for (const file of wanted) {
          const result = await save(file, file.key, () => file.url);
          if (result.status === "saved") count();
          if (result.status === "notAttempted") incomplete = true;
          if (["saved", "skipped", "duplicate", "planned"].includes(result.status)) {
            listed.push(result.rel.startsWith(`${dirRel}/`) ? result.rel.slice(dirRel.length + 1) : result.rel);
          } else if (result.status === "empty") notSaved.empty++;
          else if (result.status === "notAttempted") notSaved.notYet++;
          else notSaved.failed++;
        }
        return { listed, notSaved };
      };

      // The student's own files.
      let submitted: Awaited<ReturnType<typeof saveGroup>> | undefined;
      let myFilesUnknown: string | undefined;
      if (mine?.known) {
        const wanted: Wanted[] = [];
        for (const submission of mine.submissions) {
          const submissionId = isRecord(submission) ? positiveId(submission.Id) : null;
          if (submissionId === null) {
            myFilesUnknown ??= "a submission had no usable id";
            unknown("submissions", "a submission had no usable id, so its files were not saved");
            continue;
          }
          const list = readFileList(submission.Files);
          if ("unreadable" in list) {
            myFilesUnknown ??= list.unreadable;
            unknown("submissions", list.unreadable);
            continue;
          }
          for (const file of list.files) {
            wanted.push({ key: `sub:${submissionId}:${file.fileId}`, ...file, url: submissionFileUrl(apiClient, courseId, folderId, submissionId, file.fileId) });
          }
        }
        submitted = await saveGroup(isGroup ? GROUP_FILES : MY_FILES, wanted, () => out.submissionFilesDownloaded++);
      }

      const assessment = feedback?.feedback;
      const released = assessment != null && assessment.IsGraded !== false;
      const saveAttachments = async (what: "attachments" | "feedbackFiles", raw: unknown) => {
        const unreadable = (reason: string) => {
          unknown(what, reason);
          return { listed: { known: false as const, reason }, notSaved: undefined };
        };
        const list = readFileList(raw);
        if ("unreadable" in list) return unreadable(list.unreadable);
        const isFeedback = what === "feedbackFiles";
        let route = `/dropbox/folders/${folderId}`;
        // The feedback route is unverified on a live school. A failed lookup leaves the files unknown.
        if (isFeedback) {
          if (!list.files.length) return { listed: [], notSaved: undefined };
          if (isGroup) return unreadable("group feedback attachments are not fetched");
          try {
            const myId = await fetchCurrentUserId(apiClient, ctx.signal);
            if (myId === undefined) return unreadable("Brightspace did not say who is signed in");
            route += `/feedback/user/${myId}`;
          } catch (error) {
            if (ctx.handleStop(error)) return;
            return unreadable(describeRead(error));
          }
        }
        const wanted = list.files.map((file) => ({
          key: `${isFeedback ? "fb" : "asg"}:${file.fileId}`,
          ...file,
          url: apiClient.le(courseId, `${route}/attachments/${file.fileId}`),
        }));
        return isFeedback
          ? saveGroup(FEEDBACK_FILES, wanted, () => out.feedbackFilesDownloaded++)
          : saveGroup(ASSIGNMENT_FILES, wanted, () => out.assignmentFilesDownloaded++);
      };

      const attachments = options.assignmentFiles ? await saveAttachments("attachments", rawFolder.Attachments) : undefined;
      const feedbackFiles = feedbackUnknown
        ? { listed: { known: false as const, reason: feedbackUnknown }, notSaved: undefined }
        : released ? await saveAttachments("feedbackFiles", assessment.Files) : { listed: [], notSaved: undefined };
      if (!feedbackFiles) return false;

      // A folder the run stopped in the middle of is partly saved: no feedback.md, so it never claims to be complete.
      if (hardStop() || incomplete) return false;

      // feedback.md, last, so it can list what was saved.
      if (mine && feedback) {
        const latest = [...mine.submissions].sort((a, b) => Date.parse(String(a?.SubmissionDate)) - Date.parse(String(b?.SubmissionDate)) || 0);
        const doc: FeedbackDocInput = {
          folderId,
          timeZone: ctx.timeZone,
          name,
          isGroup,
          due: typeof rawFolder.DueDate === "string" ? rawFolder.DueDate : null,
          points: isRecord(rawFolder.Assessment) && typeof rawFolder.Assessment.ScoreDenominator === "number" ? rawFolder.Assessment.ScoreDenominator : null,
          submissions: mine.known
            ? { known: true, items: latest.map((s) => ({ date: String(s?.SubmissionDate ?? ""), by: s?.SubmittedBy?.DisplayName ?? null })) }
            : { known: false, reason: describeStatus(mine.status) },
          files: submitted?.listed ?? [],
          ...(myFilesUnknown ? { filesUnknown: myFilesUnknown } : {}),
          filesNotSaved: submitted?.notSaved,
          feedback: feedbackUnknown
            ? { known: false, reason: feedbackUnknown }
            : {
                known: true,
                score: typeof assessment?.Score === "number" ? assessment.Score : null,
                text: feedbackText(assessment?.Feedback),
                ...(feedbackUnreadable(assessment?.Feedback) ? { textUnknown: UNREADABLE_COMMENT } : {}),
                rubrics: rubricsOf(feedback.feedback, rawFolder),
                released,
              },
          feedbackFiles: feedbackFiles.listed,
          feedbackFilesNotSaved: feedbackFiles.notSaved,
          assignmentFiles: attachments?.listed,
          assignmentFilesNotSaved: attachments?.notSaved,
        };
        const written = await ctx.saveText({
          segments: dirSegments,
          name: "feedback.md",
          content: renderFeedbackMarkdown(doc),
          prior: record.feedback,
          onWritten: (entry) => {
            record.feedback = entry;
            ctx.manifest.touch();
          },
        });
        if (written.status === "written") out.feedbackWritten++;
        else if (written.status === "refreshed") out.feedbackRefreshed++;
        else if (written.status === "unchanged") out.feedbackUnchanged++;
        else if (written.status === "edited") out.feedbackEditedNotRefreshed++;
      }
      return true;
    }
  }
  return out;
}

const UNREADABLE_COMMENT = "Brightspace sent a comment in a shape the sync does not read";

/** The comments feedback.md shows for one rubric, as toOutputAssessment reads them. */
const overallComment = (rubric: RubricAssessmentDto) => (rubric.OverallOutcome ?? { Feedback: rubric.OverallFeedback }).Feedback;
const criterionOutcomes = (rubric: RubricAssessmentDto) => (Array.isArray(rubric.CriteriaOutcome) ? rubric.CriteriaOutcome : []);

/** Whether a comment feedback.md would show came in a shape that cannot be read, and would look like "no comment". */
function hasUnreadableComment(feedback: DropboxFeedback | null): boolean {
  if (!feedback || feedback.IsGraded === false) return false;
  const rubrics = Array.isArray(feedback.RubricAssessments) ? feedback.RubricAssessments : [];
  return [feedback.Feedback, ...rubrics.flatMap((r) => [overallComment(r), ...criterionOutcomes(r).map((c) => c.Feedback)])].some(feedbackUnreadable);
}

/** The student's rubric outcomes, with the rubric's own criterion and level names. */
function rubricsOf(feedback: DropboxFeedback | null, folder: Record<string, unknown>): RubricDoc[] {
  if (!feedback || !Array.isArray(feedback.RubricAssessments)) return [];
  const rubrics = isRecord(folder.Assessment) && Array.isArray(folder.Assessment.Rubrics) ? (folder.Assessment.Rubrics as RubricDto[]) : [];
  return feedback.RubricAssessments.map((assessment) => {
    const rubric = rubrics.find((r) => r.RubricId === assessment.RubricId);
    const outcome = toOutputAssessment(rubric ?? ({ RubricId: assessment.RubricId, Name: "" } as RubricDto), assessment);
    const shown = (comment: Parameters<typeof feedbackUnreadable>[0], text?: string) =>
      feedbackUnreadable(comment) ? `unknown (${UNREADABLE_COMMENT})` : text;
    return {
      name: rubric?.Name || `Rubric ${assessment.RubricId}`,
      overall: { score: outcome.score, levelName: outcome.levelName, feedback: shown(overallComment(assessment), outcome.feedback) },
      criteria: outcome.criteria.map((c, i) => ({ ...c, feedback: shown(criterionOutcomes(assessment)[i]?.Feedback, c.feedback) })),
    };
  });
}
