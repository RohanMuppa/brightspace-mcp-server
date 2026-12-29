import { diagnostic } from "../utils/dev-activity.js";
import { ApiError, type D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import type { D2LFileAttachment } from "./attachment-reader.js";
import type { DropboxSubmission } from "../utils/dropbox-submissions.js";
import { errorResponse, toolResponse } from "./tool-helpers.js";

interface RichText {
  Text?: string | null;
  Html?: string | null;
}

interface D2LRubricLevel {
  Id?: number;
  LevelId?: number;
  Name: string;
  Points?: number | null;
  Description?: RichText | null;
}

interface D2LRubricCell {
  LevelId?: number;
  Points?: number | null;
  Description?: RichText | null;
}

export interface D2LRubricCriterion {
  Id?: number;
  CriterionId?: number;
  Name: string;
  Cells?: D2LRubricCell[] | null;
  Levels?: D2LRubricLevel[] | null;
}

export interface D2LRubricCriteriaGroup {
  Name?: string | null;
  Levels?: D2LRubricLevel[] | null;
  Criteria?: D2LRubricCriterion[] | null;
}

export interface D2LRubricFull {
  RubricId: number;
  Name: string;
  CriteriaGroups?: D2LRubricCriteriaGroup[] | null;
  Criteria?: D2LRubricCriterion[] | null;
}

export interface D2LDropboxFolder {
  Id: number;
  CategoryId: number | null;
  Name: string;
  StartDate: string | null;
  EndDate: string | null;
  DueDate: string | null;
  IsHidden: boolean;
  Attachments?: D2LFileAttachment[] | null;
  /** Missing and null both mean an individual folder (Dropbox.DropboxFolder). */
  GroupTypeId?: number | null;
  SubmissionType: number | null;
  Assessment: {
    ScoreDenominator: number | null;
    Rubrics: D2LRubricFull[] | null;
  } | null;
}

export type FolderList = D2LDropboxFolder[] | { Objects?: D2LDropboxFolder[] };

/** Students can read the folder list too. A 403 here differs from a staff-only refusal (#437). */
export async function readFolders(api: D2LApiClient, courseId: number, missing: object, stage: "folder" | "folders") {
  const path = api.le(courseId, "/dropbox/folders/");
  try {
    const raw = await api.get<FolderList>(path, {
      ttl: DEFAULT_CACHE_TTLS.assignments,
    });
    const folders = Array.isArray(raw) ? raw : raw?.Objects;
    if (!Array.isArray(folders)) {
      diagnostic()?.fail("unreadable");
      return { error: errorResponse(
        "Brightspace returned an unreadable assignment folder list. Do not treat this as no folders " +
        "or as a missing assignment. Check the course in Brightspace.", "unknown"
      ) };
    }
    return { folders };
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      return { error: errorResponse(
        "Brightspace refused to list this course's assignment folders (403). Students can " +
        "normally read this list, so the likely causes are that you are not enrolled in this " +
        "course (check the courseId with get_my_courses) or that the course hides its " +
        "Assignments tool from your role. Check the course in Brightspace.", "permission"
      ) };
    }
    if (error instanceof ApiError && error.status === 404) {
      diagnostic()?.fallback(stage, "notFound");
      return { error: toolResponse(missing) };
    }
    throw error;
  }
}

export type Submissions = DropboxSubmission[] | { Objects: DropboxSubmission[] };

export function submissionDetails(sub: DropboxSubmission, isLate?: boolean) {
  return {
    submissionId: sub.Id,
    userId: sub.SubmittedBy.Identifier,
    displayName: sub.SubmittedBy.DisplayName,
    submittedDate: sub.SubmissionDate,
    ...(isLate === undefined ? {} : { isLate }),
    files: (sub.Files ?? []).map((f) => ({ fileId: f.FileId, name: f.FileName, size: f.Size })),
    comment: sub.Comment?.Text ?? null,
  };
}
