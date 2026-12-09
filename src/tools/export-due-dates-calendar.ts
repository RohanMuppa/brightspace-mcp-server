/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT - see LICENSE file for details.
 */

import { McpServer } from "@modelcontextprotocol/server";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { ExportDueDatesCalendarSchema } from "./schemas.js";
import {
  toolResponseWithNotice,
  errorResponse,
  sanitizeError,
  isAuthUnavailable,
  authPendingNotice,
  throwIfCredentialRejected,
} from "./tool-helpers.js";
import { readUpcomingItems, type UpcomingItem } from "./get-upcoming-due-dates.js";
import { readMySubmissions } from "../utils/dropbox-submissions.js";
import { buildIcs, icsUid, ICS_PRODID, type IcsEvent } from "../utils/ics.js";
import { writeFileAtomic } from "../utils/atomic-write.js";
import { resolveFilenameConflict } from "../utils/download-helpers.js";
import { sensitiveDestination, sensitiveDestinationMessage } from "../utils/sensitive-paths.js";
import { log } from "../utils/logger.js";
import type { AppConfig } from "../types/index.js";

/**
 * Whether the student has already turned an item in. "unknown" is never read as
 * "done". "notChecked" is a discussion topic, which is never asked about.
 */
type DoneState = "done" | "notDone" | "unknown" | "notChecked";

interface QuizAttempt {
  IsCompleted?: boolean;
}

export interface ExportOptions {
  /** Where the file goes when the call names no folder. Tests only. */
  defaultFolder?: string;
}

const DEFAULT_FOLDER = (): string => path.join(os.homedir(), "Documents", "Brightspace");

const TYPE_LABEL = { assignment: "Assignment", quiz: "Quiz", discussion: "Discussion" } as const;
type ExportedType = keyof typeof TYPE_LABEL;

const isExportedType = (type: UpcomingItem["type"]): type is ExportedType => type !== "event";

/**
 * Whether the student has handed in an assignment or finished a quiz. Anything
 * Brightspace would not say comes back "unknown", and the caller keeps the item.
 * A discussion is not asked: how many posts one needs is not in the data, so one
 * post would not prove it is done.
 *
 * Some schools refuse students the attempts of every quiz (403). Once a course's
 * first quiz has shown that, its other quizzes are not asked.
 */
function doneChecker(apiClient: D2LApiClient): (item: UpcomingItem) => Promise<DoneState> {
  const firstQuiz = new Map<number, Promise<DoneState>>();
  const attemptsForbidden = new Set<number>();

  const quizState = async (item: UpcomingItem): Promise<DoneState> => {
    if (attemptsForbidden.has(item.courseId)) return "unknown";
    try {
      const raw = await apiClient.get<{ Objects?: QuizAttempt[] } | QuizAttempt[]>(
        apiClient.le(item.courseId, `/quizzes/${item.id}/attempts/`),
        { ttl: DEFAULT_CACHE_TTLS.assignments }
      );
      const attempts = Array.isArray(raw) ? raw : raw?.Objects ?? [];
      return attempts.some((attempt) => attempt?.IsCompleted === true) ? "done" : "notDone";
    } catch (error) {
      if (isAuthUnavailable(error)) throwIfCredentialRejected(error);
      const status = (error as { status?: unknown } | null)?.status;
      // D2L answers 404 for a quiz nobody has attempted: a known "not done".
      if (status === 404) return "notDone";
      if (status === 403) attemptsForbidden.add(item.courseId);
      log("DEBUG", `export_due_dates_calendar: could not read the attempts of quiz ${item.id} in course ${item.courseId}`, error);
      return "unknown";
    }
  };

  return async (item) => {
    if (item.type === "assignment") {
      try {
        const mine = await readMySubmissions(apiClient, item.courseId, item.id, { ttl: DEFAULT_CACHE_TTLS.assignments });
        if (!mine.known) return "unknown";
        return mine.submissions.length > 0 ? "done" : "notDone";
      } catch (error) {
        if (isAuthUnavailable(error)) throwIfCredentialRejected(error);
        return "unknown";
      }
    }
    if (item.type === "quiz") {
      const earlier = firstQuiz.get(item.courseId);
      if (earlier) {
        await earlier;
        return quizState(item);
      }
      const first = quizState(item);
      firstQuiz.set(item.courseId, first);
      return first;
    }
    return "notChecked";
  };
}

/** The reason a folder cannot take the file, or null when it can. */
async function folderProblem(dir: string, mustExist: boolean) {
  if (!path.isAbsolute(dir)) {
    return errorResponse(
      "Download path must be an absolute path (e.g., /Users/username/Documents on Mac or C:\\Users\\username\\Documents on Windows)", "invalidInput"
    );
  }
  if (mustExist) {
    try {
      if (!(await fs.stat(dir)).isDirectory()) return errorResponse(`Download path is not a directory: ${dir}`, "destination");
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        return errorResponse(`Download directory does not exist: ${dir}. Create it, then retry, or choose an existing directory.`, "destination");
      }
      throw error;
    }
  }
  const protectedReason = await sensitiveDestination(dir);
  return protectedReason ? errorResponse(sensitiveDestinationMessage(dir, protectedReason), "destination") : null;
}

/** True when the file at `target` is a plain file this tool wrote earlier, so replacing it loses nothing of anyone else's. */
async function isOwnExport(target: string): Promise<boolean> {
  try {
    if (!(await fs.lstat(target)).isFile()) return false;
    const handle = await fs.open(target, "r");
    try {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(2048), 0, 2048, 0);
      return buffer.subarray(0, bytesRead).toString("utf8").includes(`PRODID:${ICS_PRODID}`);
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

function describeItem(item: UpcomingItem, extra: object = {}) {
  return { type: item.type, courseId: item.courseId, courseName: item.courseName, title: item.title, dueDate: item.dueDate, url: item.url, ...extra };
}

/**
 * Register export_due_dates_calendar tool
 */
export function registerExportDueDatesCalendar(
  server: McpServer,
  apiClient: D2LApiClient,
  config: AppConfig,
  options: ExportOptions = {}
): void {
  server.registerTool(
    "export_due_dates_calendar",
    {
      title: "Export Due Dates Calendar",
      // Reads Brightspace and writes one local .ics file. It changes nothing in Brightspace.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Save the student's unfinished upcoming deadlines (assignments, quizzes and graded discussion topics, read the same way as get_upcoming_due_dates) as a standard .ics calendar file on this computer, one event per item with the course, the due time and a link back to Brightspace, ready to open or import into Apple Calendar, Google Calendar or Outlook. " +
        "It never changes anything in Brightspace: it reads, then writes one local file. Use it when the student asks to put their deadlines in a calendar. " +
        "Assignments already submitted and quizzes with a completed attempt are left out (skippedAlreadyDone). A discussion topic is never left out, because Brightspace does not say how many posts one needs, so one post does not prove it is done (discussionsNotChecked). An item whose submission state could not be read is kept and listed in statusUnknown: tell the student, and do not call it unfinished for certain. " +
        "Every event has a stable id, so importing a newer export updates the events already in the calendar instead of adding duplicates. " +
        "reminderMinutesBefore adds an alert before each deadline, courseId limits it to one course, and daysAhead sets the window (default 30, up to 365). " +
        "downloadPath is an existing absolute folder. Without it the file goes in ~/Documents/Brightspace, which is created if missing; if the student cares where it goes, ask first. The home folder itself, hidden folders and system folders are refused. " +
        "If complete is false, some course or source could not be read, so deadlines may be missing: the file is named brightspace-due-dates-partial.ics and says so inside, and you must tell the student which courses (unreadCourses, unavailableCourseIds) and never present it as the whole calendar. exported false with complete true means nothing unfinished is due; exported false with complete false means nothing could be read, so never tell the student nothing is due. " +
        "Running it again replaces this tool's own earlier file; a different file with the same name is never overwritten, the new one gets a (1) after its name.",
      inputSchema: ExportDueDatesCalendarSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "export_due_dates_calendar tool called", { args: { ...args, downloadPath: args?.downloadPath ? "(set)" : undefined } });
        const { daysAhead, courseId, reminderMinutesBefore, downloadPath } = ExportDueDatesCalendarSchema.parse(args);

        // The folder is judged before anything is read from Brightspace.
        const folder = downloadPath ?? options.defaultFolder ?? DEFAULT_FOLDER();
        const refused = await folderProblem(folder, downloadPath !== undefined);
        if (refused) return refused;

        const read = await readUpcomingItems(apiClient, config, { daysAhead, courseId, includeEvents: false });
        const { courses, hidden, pendingCourseIds, firstAuthError, failedCourses } = read;
        const now = new Date();
        const window = { from: now.toISOString(), to: new Date(now.getTime() + daysAhead * 86_400_000).toISOString(), daysAhead };
        if (pendingCourseIds.length > 0) throwIfCredentialRejected(firstAuthError);

        const candidates = read.items.filter((item): item is UpcomingItem & { type: ExportedType } => isExportedType(item.type));
        const isDone = doneChecker(apiClient);
        const states = await Promise.all(candidates.map((item) => isDone(item)));
        const keep: Array<{ item: UpcomingItem & { type: ExportedType }; done: Exclude<DoneState, "done"> }> = [];
        const skipped: UpcomingItem[] = [];
        candidates.forEach((item, i) => {
          if (states[i] === "done") skipped.push(item);
          else keep.push({ item, done: states[i] as Exclude<DoneState, "done"> });
        });

        const complete = failedCourses.length === 0 && pendingCourseIds.length === 0;
        const statusUnknown = keep.filter(({ done }) => done === "unknown").map(({ item }) => describeItem(item));
        const discussionsNotChecked = keep.filter(({ done }) => done === "notChecked").length;

        const answer: Record<string, unknown> = {
          exported: false,
          complete,
          eventCount: 0,
          window,
          ...(courseId !== undefined ? { courseId } : {}),
          reminderMinutesBefore: reminderMinutesBefore ?? null,
          items: keep.map(({ item, done }) => describeItem(item, { done })),
          skippedAlreadyDone: skipped.map((item) => describeItem(item)),
          statusUnknown,
          discussionsNotChecked,
        };
        if (failedCourses.length > 0) answer.unreadCourses = failedCourses;
        if (pendingCourseIds.length > 0) {
          answer.authPending = true;
          answer.unavailableCourseIds = pendingCourseIds;
        }
        if (hidden) answer.hiddenCourseIds = hidden.ids;

        const notices: string[] = [];
        if (pendingCourseIds.length > 0) {
          notices.push(
            "Sign-in to Brightspace is still in progress, so due dates for " +
              `${pendingCourseIds.length} course(s) (${pendingCourseIds.join(", ")}) could not be read yet. ` +
              `${authPendingNotice(firstAuthError)} Call export_due_dates_calendar again once sign-in finishes.`
          );
        }
        if (failedCourses.length > 0) {
          const listed = failedCourses.map(({ courseId: id, sources }) => `${id} (${sources.join(", ")})`).join("; ");
          notices.push(
            `Some due dates could not be read from Brightspace, so they may be missing: ${listed}. ` +
              "The calendar is not complete. Do not tell the student they have nothing due there: call export_due_dates_calendar again with that courseId."
          );
        }
        if (hidden) {
          notices.push(
            `${hidden.ids.length} enrolled course(s) (${hidden.ids.join(", ")}) are hidden by this server's course settings ` +
              `(${hidden.settings.join(", ")}), so their due dates were not read. Call export_due_dates_calendar again with that courseId to include a hidden course.`
          );
        }
        if (statusUnknown.length > 0) {
          notices.push(
            `The server could not tell whether ${statusUnknown.length} item(s) are already done, so they are in the calendar: ` +
              `${statusUnknown.map((item) => `"${item.title}"`).join(", ")}. Say that they may be finished already.`
          );
        }
        if (discussionsNotChecked > 0) {
          notices.push(
            `${discussionsNotChecked} discussion topic(s) are in the calendar without checking whether the student already posted: ` +
              "Brightspace does not say how many posts a topic needs."
          );
        }

        if (keep.length === 0) {
          if (complete) {
            notices.unshift(
              `Nothing unfinished is due in the next ${daysAhead} day(s)${courseId !== undefined ? ` in course ${courseId}` : ""}, ` +
                `so no file was written${skipped.length > 0 ? ` (${skipped.length} item(s) are already done)` : ""}.`
            );
          } else if (pendingCourseIds.length === 0) {
            notices.unshift("No due dates could be read, so no file was written. Do not tell the student they have nothing due.");
          } else {
            notices.unshift("No file was written. Do not tell the student they have nothing due.");
          }
          return toolResponseWithNotice(answer, notices.join(" "));
        }

        const baseUrl = config.baseUrl;
        const calendarEvents: IcsEvent[] = keep.map(({ item }) => ({
          uid: icsUid(baseUrl, item.type, item.courseId, item.id),
          summary: item.courseName ? `${item.title} (${item.courseName})` : item.title,
          start: new Date(item.dueDate),
          description:
            [`${TYPE_LABEL[item.type]}${item.courseName ? ` in ${item.courseName}` : ""}`, `Open in Brightspace: ${item.url}`].join("\n"),
          url: item.url,
          category: TYPE_LABEL[item.type],
          ...(reminderMinutesBefore !== undefined ? { reminderMinutesBefore } : {}),
        }));
        const ics = buildIcs(calendarEvents, { now, calendarName: "Brightspace due dates", complete });

        // Checked again at the moment of writing; a folder is only created for the default location.
        if (downloadPath === undefined) await fs.mkdir(folder, { recursive: true });
        const stillRefused = await folderProblem(folder, true);
        if (stillRefused) return stillRefused;

        const wanted =
          `brightspace-due-dates${courseId !== undefined ? `-course-${courseId}` : ""}${complete ? "" : "-partial"}.ics`;
        const fileName = (await isOwnExport(path.join(folder, wanted))) ? wanted : await resolveFilenameConflict(folder, wanted);
        const target = path.join(folder, fileName);
        await writeFileAtomic(target, ics);

        Object.assign(answer, { exported: true, eventCount: calendarEvents.length, path: target, folder, fileName });
        log("INFO", `export_due_dates_calendar: wrote ${calendarEvents.length} events across ${courses.length} courses${complete ? "" : " (partial)"}`);
        notices.unshift(
          complete
            ? `Saved ${calendarEvents.length} deadline(s) to ${target}. Opening or importing the file adds them to a calendar app; importing a newer export again updates them.`
            : `Saved ${calendarEvents.length} deadline(s) to ${target}, but the calendar is not complete (see above). The file is named partial on purpose.`
        );
        return toolResponseWithNotice(answer, notices.join(" "));
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}
