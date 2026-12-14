// Shared with the Worker. Only fixed labels may leave the runtime.
const scope = ["course", "acrossCourses"] as const;
const attachments = ["list", "metadata", "extract"] as const;
const fileStages = ["destination", "metadata", "fetch", "header", "stream", "validateFile", "publish"] as const;
const extraction = ["listing", "metadata", "fetch", "stream", "extract"] as const;
const deadlines = ["enrollments", "deadlines", "dates", "submissionState", "assignments", "quizzes", "discussions", "calendar"] as const;

export const workflows = {
  download_course_files: [["preview", "content", "extended"], ["destination", "sync", "assignments", "announcements", "task"]],
  download_dropbox_submission_file: [["staffSubmission"], fileStages],
  download_file: [["topic", "linkedFile", "submission", "assignment", "announcement"], [...fileStages, "inline", "extract", "image"]],
  export_due_dates_calendar: [scope, [...deadlines, "destination", "publish"]],
  get_announcement_files: [attachments, extraction],
  get_announcements: [scope, ["enrollments", "news", "pagination"]],
  get_assignment_files: [attachments, extraction],
  get_assignment_rubric: [["assignmentRubric"], ["folder", "rubrics", "assessment"]],
  get_assignments: [scope, ["enrollments", "inventory", "folders", "quizzes", "submissions", "feedback"]],
  get_available_groups: [scope, ["identity", "enrollments", "categories", "groups"]],
  get_calendar_events: [scope, ["enrollments", "events"]],
  get_classlist_emails: [["classlist"], ["classlist", "emailAvailability"]],
  get_course_content: [["tree", "moduleSearch"], ["modules", "progress", "depth"]],
  get_discussions: [["overview", "forum", "topic"], ["forums", "topics", "posts"]],
  get_dropbox_feedback: [["individual", "group"], ["identity", "feedback"]],
  get_dropbox_folders: [["staffFolders"], ["folders", "format"]],
  get_dropbox_submissions: [["list", "withFeedback"], ["submissions", "folder", "feedback"]],
  get_dropbox_user_submissions: [["list", "withFeedback"], ["submissions", "feedback"]],
  get_my_courses: [["active", "all"], ["enrollments", "filter"]],
  get_my_grades: [scope, ["enrollments", "gradebook", "quizzes"]],
  get_my_groups: [["membership"], ["categories", "groups", "classlist", "groupPage"]],
  get_roster: [["staff", "classlist"], ["roles", "classlist", "roleFallback", "pagination"]],
  get_rubrics_for_object: [["folderRubric"], ["folder", "criteria"]],
  get_server_info: [["localSnapshot"], ["sessionRead", "runtime"]],
  get_syllabus: [["overview"], [...fileStages, "overview", "extract", "discovery"]],
  get_upcoming_due_dates: [scope, deadlines],
  get_video_transcript: [["topic", "direct"], ["resolve", "launch", "youtube", "kaltura", "provider", "pagination"]],
  get_whats_new: [["ledger", "syncFolder"], ["destination", "inventory", "ledger", "verifyFiles"]],
  mark_course_files_saved: [["mark", "markAll", "unmark"], ["inventory", "verifyFiles", "ledger"]],
  search_course: [["search"], ["modules", "news", "forums", "topics", "results"]],
  sign_in: [["session", "visible", "headless", "join"], ["sessionRead", "launch", "verify"]],
  sign_out: [["local", "everywhere"], ["cancel", "clear", "remote"]],
} as const;

export type Tool = keyof typeof workflows;
export type Operation = typeof workflows[Tool][0][number];
export type Stage = typeof workflows[Tool][1][number] | "validate" | "auth";

const reasons = [
  "none", "unknown", "invalidInput", "destination", "notFound", "permission", "auth", "rateLimited",
  "http", "transport", "providerBlocked", "unsupportedFormat", "rejectedFile", "busy", "cooldown",
  "unsupported", "secureStorage", "timeout", "failed", "mfaPending", "automaticPending", "inProgress",
  "browserInstall", "dependencyMissing", "cancelled", "mfaHeld", "stuck",
  "unsupportedType", "undetectableType", "badFilename", "pathTraversal", "tooLarge", "incomplete",
  "forbiddenDestination", "empty", "missingDirectory", "notDirectory", "diskPermission", "diskFull",
  "pathTooLong", "fileBusy", "readOnly", "unexpectedHtml", "unreleased", "imageDescription",
  "binaryDescription", "noText", "truncated", "unreadable", "filtered", "unavailable", "noSession",
  "notConfirmed", "environment", "noRunner", "noCredentials", "noCaptions", "sign_in_required",
  "access_blocked", "fetch_failed", "noMatch", "deadline", "max_total_bytes", "fileCap", "fileFailed",
  "missing", "fallback", "noChange", "serverError", "clientError",
] as const;
export type Reason = typeof reasons[number];
export function knownReason(reason: unknown): reason is Reason {
  return (reasons as readonly unknown[]).includes(reason);
}

export const ranges = ["zero", "upTo1MiB", "1to3.5MiB", "3.5to10MiB", "10to25MiB", "25to50MiB",
  "50to100MiB", "100to500MiB", "500MiBto1GiB", "1to2GiB", "over2GiB"] as const;
export type SizeSource = "metadata" | "contentLength" | "lowerBound" | "actual" | "unknown";
export type Limit = "image3.5MiB" | "inline10MiB" | "fetch50MiB" | "disk2GiB" | "unknown";
export interface Diagnostic {
  name: Tool;
  operation: Operation | "unknown";
  stage: Stage;
  outcome: "success" | "error" | "partial" | "fallback" | "pending" | "accepted";
  event: "call" | "completion";
  reason: Reason;
  mode: "inline" | "disk" | "none";
  size: typeof ranges[number] | "unknown";
  source: SizeSource;
  limit: Limit;
  count: number;
}

export function validDiagnostic(row: Diagnostic): boolean {
  if (!row || typeof row !== "object" || Object.keys(row).length !== 11 ||
      !Number.isInteger(row.count) || row.count < 1 || row.count > 100000 ||
      typeof row.name !== "string" || !Object.hasOwn(workflows, row.name)) return false;
  const [operations, stages] = workflows[row.name];
  if (![...operations, "unknown"].includes(row.operation) || ![...stages, "auth", "validate"].includes(row.stage) ||
      !knownReason(row.reason) || !["success", "error", "partial", "fallback", "pending", "accepted"].includes(row.outcome) ||
      !["call", "completion"].includes(row.event)) return false;
  if ((row.event === "completion" || row.outcome === "accepted") && row.name !== "download_course_files") return false;
  if (row.outcome === "accepted" && (row.event !== "call" || row.stage !== "task")) return false;
  if ((row.outcome === "success" || row.outcome === "accepted") !== (row.reason === "none")) return false;
  if (row.mode === "none") return row.size === "unknown" && row.source === "unknown" && row.limit === "unknown";
  if (!["disk", "inline"].includes(row.mode) || ![...ranges, "unknown"].includes(row.size) ||
      !["metadata", "contentLength", "lowerBound", "actual", "unknown"].includes(row.source) ||
      (row.size === "unknown") !== (row.source === "unknown")) return false;
  switch (row.name) {
    case "download_file":
      if (row.mode === "disk") return row.limit === "disk2GiB";
      if (row.limit === "image3.5MiB") return row.outcome === "fallback" && row.reason === "imageDescription"
        && row.source === "actual" && row.size === "3.5to10MiB";
      return row.limit === "fetch50MiB" || (row.limit === "inline10MiB" && row.source === "actual");
    case "download_dropbox_submission_file": return row.mode === "disk" && row.limit === "disk2GiB";
    case "get_syllabus": return row.limit === "fetch50MiB";
    case "get_assignment_files": case "get_announcement_files":
      return row.operation === "extract" && row.mode === "inline" && row.limit === "fetch50MiB";
    default: return false;
  }
}
