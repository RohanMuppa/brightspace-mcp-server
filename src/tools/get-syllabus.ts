/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, ApiError, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { fetchAllItems, fetchAllObjects } from "../api/paginate.js";
import { GetSyllabusSchema } from "./schemas.js";
import {
  toolResponse, sanitizeError, errorResponse, isAuthUnavailable, throwIfCredentialRejected, downloadFailureMessage,
} from "./tool-helpers.js";
import { convertHtmlToMarkdown } from "../utils/html-converter.js";
import { stripD2lSessionParams } from "../utils/session-params.js";
import { secureDownload, readBodyCapped } from "../utils/download-helpers.js";
import { DownloadError } from "../utils/download-errors.js";
import { MAX_FILE_SIZE } from "../utils/file-validator.js";
import { extractPdfText } from "../utils/pdf-extractor.js";
import { contentDispositionName } from "./download-file.js";
import { folderProblem } from "./download-folder.js";
import { log } from "../utils/logger.js";
import {
  readSimpleSyllabus,
  simpleSyllabusOrigin,
  type CourseIdentity,
  type SimpleSyllabusResult,
} from "../utils/simple-syllabus.js";

// D2L Overview API response shape
interface CourseOverview {
  Description: { Text: string; Html: string } | null;
}

// D2L content table of contents (/content/toc), trimmed to what we read
interface TocModule {
  Modules?: TocModule[];
  Topics?: { Title: string; Url?: string | null }[];
}

// D2L LtiLinkData, trimmed to what we read (Key/PlainSecret are never touched)
interface LtiLink {
  Title: string;
  Url: string;
  IsVisible: boolean;
}

// D2L LTIAdvantageLinkData (LTI 1.3), trimmed to what we read (CustomParameters are never touched)
interface LtiAdvantageLink {
  Name: string;
  URL: string;
  IsEnabled: boolean;
  IsAvailable: boolean;
}

interface ExternalSyllabusSource {
  title: string;
  location: "lti-link" | "content";
  url: string;
}

const SYLLABUS_PATTERN = /syllab/i;
const LTI_LAUNCH_PATTERN = /[?&]type=lti\b|\/d2l\/le\/lti\//i;

const EXTERNAL_SYLLABUS_NOTE =
  "This course links its syllabus through an external LTI tool. The server lists these sources but cannot launch LTI tools, so their contents are not included; open the link in Brightspace to read it.";

const SIMPLE_SYLLABUS_NOTE =
  " For Simple Syllabus the server instead looks the course up in the school's public syllabus library; simpleSyllabus says what it found.";

function simpleSyllabusRead(fields: Record<string, unknown>): boolean {
  return (fields.simpleSyllabus as SimpleSyllabusResult | undefined)?.status === "found";
}

function attachmentSaveError(error: unknown): string {
  if (error instanceof DownloadError) {
    switch (error.kind) {
      case "empty":
        return "The syllabus attachment is empty (0 bytes) on Brightspace, so nothing was saved.";
      case "diskFull":
      case "diskPermission":
      case "readOnly":
      case "fileBusy":
        return downloadFailureMessage(error);
    }
  }
  return "Failed to save attachment to disk.";
}

// D2L enrollment (/enrollments/myenrollments/), trimmed to what the syllabus lookup reads
interface EnrolledCourse {
  OrgUnit: { Id: number; Name?: unknown; Code?: unknown };
}

/**
 * Read the course's syllabus from Simple Syllabus when one of its sources is
 * a Simple Syllabus link. The site is taken from that link, so another school
 * on Simple Syllabus works the same way. A failed read is reported as
 * unavailable, never as a course with no syllabus.
 */
async function readSimpleSyllabusFor(
  apiClient: D2LApiClient,
  courseId: number,
  sources: ExternalSyllabusSource[]
): Promise<SimpleSyllabusResult | null> {
  const origin = sources.map((s) => simpleSyllabusOrigin(s.url)).find((o) => o !== null);
  if (!origin) return null;

  // A student cannot read the course offering itself (/courses/{id}); the
  // enrollment list is what carries the course's code and name.
  let course: CourseIdentity | null = null;
  try {
    const enrolled = await fetchAllItems<EnrolledCourse>(
      apiClient,
      apiClient.lp("/enrollments/myenrollments/?orgUnitTypeId=3"),
      { ttl: DEFAULT_CACHE_TTLS.enrollments }
    );
    const match = enrolled.find((e) => e.OrgUnit.Id === courseId);
    if (match) {
      course = {
        id: courseId,
        code: typeof match.OrgUnit.Code === "string" ? match.OrgUnit.Code : "",
        name: typeof match.OrgUnit.Name === "string" ? match.OrgUnit.Name : "",
      };
    }
  } catch (error) {
    if (isAuthUnavailable(error)) throw error;
    log("DEBUG", "get_syllabus: could not read the course's code and name", error);
  }
  if (!course) {
    return {
      status: "unavailable",
      reason: "course-info",
      note: "Could not read this course's code and name from the student's Brightspace enrollments, so its Simple Syllabus could not be looked up. This is not proof the course has no syllabus; open the Simple Syllabus link in Brightspace.",
    };
  }
  return readSimpleSyllabus(origin, course);
}

/** Launch URL without its query string, which can carry launch parameters. */
function stripQuery(url: string): string {
  return url.split(/[?#]/)[0];
}

/**
 * Pick the syllabus-related LTI sources out of the course's LTI links and
 * content tree. Pure: the caller fetches, this only decides.
 */
function findExternalSyllabusSources(
  ltiLinks: LtiLink[],
  advantageLinks: LtiAdvantageLink[],
  toc: TocModule[]
): ExternalSyllabusSource[] {
  const sources: ExternalSyllabusSource[] = [
    ...ltiLinks
      .filter((l) => l.IsVisible !== false)
      .map((l) => ({ title: l.Title, url: l.Url })),
    ...advantageLinks
      .filter((l) => l.IsEnabled !== false && l.IsAvailable !== false)
      .map((l) => ({ title: l.Name, url: l.URL })),
  ]
    .filter((l) => SYLLABUS_PATTERN.test(l.title ?? "") || SYLLABUS_PATTERN.test(l.url ?? ""))
    .map((l) => ({ title: l.title, location: "lti-link", url: stripQuery(l.url) }));

  const walk = (modules: TocModule[]): void => {
    for (const m of modules) {
      for (const t of m.Topics ?? []) {
        if (t.Url && LTI_LAUNCH_PATTERN.test(t.Url) && SYLLABUS_PATTERN.test(t.Title)) {
          // Keep routing params (ou, type, rcode) so the link still opens the
          // right tool, but never echo D2L session tokens.
          sources.push({ title: t.Title, location: "content", url: stripD2lSessionParams(t.Url) });
        }
      }
      walk(m.Modules ?? []);
    }
  };
  walk(toc);
  return sources;
}

type DiscoveryLookup = "lti-links" | "lti-advantage-links" | "content-toc";

interface UnavailableLookup {
  lookup: DiscoveryLookup;
  reason: "permission-denied" | "request-failed" | "response-unreadable";
  /** HTTP status when the server answered; absent for transport failures. */
  status?: number;
}

const LOOKUP_LABELS: Record<DiscoveryLookup, string> = {
  "lti-links": "course LTI links",
  "lti-advantage-links": "course LTI Advantage links",
  "content-toc": "course content table of contents",
};

type LookupOutcome<T> = { ok: true; value: T } | { ok: false; unavailable: UnavailableLookup };

/**
 * Run a lookup that students may not be permitted to make. A failure is
 * reported as unavailable rather than folded into "nothing found", so callers
 * can tell an empty search from one that could not be completed. Only the
 * HTTP status is kept; raw error bodies never reach the tool output.
 */
async function tryLookup<T>(lookup: DiscoveryLookup, fetch: () => Promise<T>): Promise<LookupOutcome<T>> {
  try {
    return { ok: true, value: await fetch() };
  } catch (error) {
    // A pending or refused sign-in is not a permission the student lacks:
    // the lookup never ran, so the call fails with the sign-in's answer.
    if (isAuthUnavailable(error)) throw error;
    log("DEBUG", `get_syllabus: could not read ${LOOKUP_LABELS[lookup]}`, error);
    if (error instanceof ApiError) {
      const forbidden = error.status === 403;
      return {
        ok: false,
        unavailable: { lookup, reason: forbidden ? "permission-denied" : "request-failed", status: error.status },
      };
    }
    return { ok: false, unavailable: { lookup, reason: "request-failed" } };
  }
}

function describeUnavailable(u: UnavailableLookup): string {
  if (u.reason === "response-unreadable") {
    return `${LOOKUP_LABELS[u.lookup]}: Brightspace did not return a link list`;
  }
  const why =
    u.reason === "permission-denied"
      ? "permission denied"
      : u.status !== undefined
        ? `request failed (HTTP ${u.status})`
        : "request failed (network error)";
  return `${LOOKUP_LABELS[u.lookup]}: ${why}`;
}

/**
 * Places a syllabus can be linked that no Brightspace API exposes, so they are
 * never checked. A course navbar link (e.g. to Simple Syllabus) is one.
 */
const NOT_CHECKED = ["course-navbar"] as const;

const NOT_CHECKED_NOTE =
  "The course navbar was not checked: Brightspace has no API for reading its links, so a syllabus tool linked only there (e.g. Simple Syllabus) does not appear here.";

interface ExternalDiscovery {
  /** Fields merged into the tool output. Empty when discovery was complete and found nothing. */
  fields: Record<string, unknown>;
  complete: boolean;
}

async function discoverExternalSyllabusSources(
  apiClient: D2LApiClient,
  courseId: number
): Promise<ExternalDiscovery> {
  const [ltiResult, advantage, toc] = await Promise.all([
    tryLookup("lti-links", () =>
      apiClient.get<LtiLink[]>(apiClient.leGlobal(`/lti/link/${courseId}/`), { ttl: DEFAULT_CACHE_TTLS.courseContent })
    ),
    tryLookup("lti-advantage-links", () =>
      fetchAllObjects<LtiAdvantageLink>(apiClient, apiClient.leGlobal(`/ltiadvantage/links/orgunit/${courseId}/`), {
        ttl: DEFAULT_CACHE_TTLS.courseContent,
      })
    ),
    tryLookup("content-toc", () =>
      apiClient.get<{ Modules?: TocModule[] }>(apiClient.le(courseId, "/content/toc"), { ttl: DEFAULT_CACHE_TTLS.courseContent })
    ),
  ]);
  // The unpaged LTI links endpoint must return a list. A successful response
  // with no list does not establish that this lookup found nothing.
  const lti: LookupOutcome<LtiLink[]> = ltiResult.ok && !Array.isArray(ltiResult.value)
    ? { ok: false, unavailable: { lookup: "lti-links", reason: "response-unreadable" } }
    : ltiResult;
  const ltiLinks = lti.ok ? lti.value : [];
  const modules = toc.ok ? (toc.value?.Modules ?? []) : [];
  const advantageLinks = advantage.ok ? advantage.value : [];
  const sources = findExternalSyllabusSources(ltiLinks, advantageLinks, modules);
  const unavailable = [lti, toc, advantage].flatMap((o) => (o.ok ? [] : [o.unavailable]));
  // With a source in hand the unread navbar no longer hides the syllabus; with
  // none, it might, so an empty result is never presented as complete.
  const notChecked = sources.length === 0 ? [...NOT_CHECKED] : [];

  const fields: Record<string, unknown> = {};
  if (sources.length > 0) {
    fields.externalSyllabusSources = sources;
    fields.externalSyllabusNote = EXTERNAL_SYLLABUS_NOTE;
    const simple = await readSimpleSyllabusFor(apiClient, courseId, sources);
    if (simple) {
      if (simple.status === "unavailable") diagnostic()?.partial("discovery", "unavailable");
      fields.externalSyllabusNote += SIMPLE_SYLLABUS_NOTE;
      fields.simpleSyllabus = simple;
    }
  }
  const complete = unavailable.length === 0 && notChecked.length === 0;
  if (unavailable.length > 0) diagnostic()?.partial("discovery", "unavailable");
  if (!complete) {
    const failed =
      unavailable.length > 0
        ? `Could not check every place an external syllabus may be linked (${unavailable.map(describeUnavailable).join("; ")}). `
        : "";
    fields.externalSyllabusDiscovery = {
      complete: false,
      unavailable,
      ...(notChecked.length > 0 ? { notChecked } : {}),
      note:
        failed +
        (notChecked.length > 0 ? `${NOT_CHECKED_NOTE} ` : "") +
        "Missing external sources here does not mean the course has no syllabus.",
    };
  }
  return { fields, complete };
}

/**
 * Register get_syllabus tool
 */
export function registerGetSyllabus(
  server: McpServer,
  apiClient: D2LApiClient
): void {
  server.registerTool(
    "get_syllabus",
    {
      title: "Get Course Syllabus",
      description:
        "Fetch the syllabus/overview text and optional attachment for a course. Returns the course overview description as markdown. When the syllabus lives in an external LTI tool (e.g. Simple Syllabus), lists those sources in externalSyllabusSources; their contents cannot be read through the link. For a Simple Syllabus source the tool looks the course up in the school's public Simple Syllabus library and returns what it found in simpleSyllabus: status 'found' carries the syllabus as markdown with matchConfidence 'exact' (the document names this Brightspace course) or 'likely' (matched on subject, number, section and term only, so tell the student to confirm it); 'ambiguous', 'not-found', 'unmatched', 'no-content' and 'unavailable' return no text, and none of them is proof the course has no syllabus. If some of those lookups could not be completed (e.g. permission denied), or a place could not be checked at all (course navbar links, which no Brightspace API exposes), externalSyllabusDiscovery says which, and an empty result is then not proof the course has no syllabus. If the attachment request fails with anything but a 404, attachmentUnreadable is true and an empty hasAttachment is not proof the course has no syllabus file. If downloadPath is provided, also downloads the syllabus attachment (e.g. PDF); the directory must already exist, since it is not created for you. IMPORTANT: You MUST ask the user where they want to save the file before calling this tool with a downloadPath.",
      inputSchema: GetSyllabusSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "get_syllabus tool called", { args });

        const { courseId, downloadPath } = GetSyllabusSchema.parse(args);
        diagnostic()?.begin("overview", downloadPath ? "destination" : "overview");

        // Validate downloadPath if provided
        if (downloadPath !== undefined) {
          const refused = await folderProblem(downloadPath, "download");
          if (refused) return refused;
        }

        // Fetch overview text
        diagnostic()?.step("overview");
        let overview: CourseOverview | null = null;
        try {
          overview = await apiClient.get<CourseOverview>(
            apiClient.le(courseId, "/overview"),
            { ttl: DEFAULT_CACHE_TTLS.courseContent }
          );
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            diagnostic()?.step("discovery");
            const discovery = await discoverExternalSyllabusSources(apiClient, courseId);
            return toolResponse({
              courseId,
              description: null,
              hasAttachment: false,
              message: simpleSyllabusRead(discovery.fields)
                ? "No course overview found, but the course's Simple Syllabus was read: see simpleSyllabus."
                : discovery.complete
                  ? "No syllabus/overview found for this course."
                  : "No course overview found, but external syllabus discovery was incomplete (the course navbar, for one, cannot be checked), so the course may still have a syllabus elsewhere.",
              ...discovery.fields,
              ...(downloadPath ? {
                download: { success: false, error: "The course overview was not found in Brightspace, so the syllabus attachment was not checked and nothing was saved. Check the course in Brightspace." },
              } : {}),
            });
          }
          throw error;
        }

        // Prefer HTML for formatting; some overviews only supply plain text.
        const plainText = overview?.Description?.Text;
        const description = overview?.Description?.Html
          ? convertHtmlToMarkdown(overview.Description.Html).markdown
          : (typeof plainText === "string" && plainText.trim() ? plainText : null);

        // Always attempt to fetch the attachment so we can extract PDF text
        let attachmentBuffer: Buffer | null = null;
        let attachmentFilename = "syllabus";
        let attachmentNameDecoded = false;
        let hasAttachment = false;
        // Set when the attachment request failed for any reason but a 404, so
        // a failed read is never reported as "this course has no attachment".
        let attachmentUnreadable = false;

        try {
          diagnostic()?.file(downloadPath ? "disk" : "inline", "fetch50MiB");
          diagnostic()?.step("fetch");
          const response = await apiClient.getRaw(
            apiClient.le(courseId, "/overview/attachment")
          );

          if (response.ok) {
            hasAttachment = true;

            // Check Content-Length before downloading body
            diagnostic()?.header(response);
            const contentLength = parseInt(
              response.headers.get("Content-Length") ?? "0",
              10
            );
            if (contentLength > MAX_FILE_SIZE) {
              diagnostic()?.fail("tooLarge");
              await response.body?.cancel().catch(() => {});
              return errorResponse(
                `Attachment too large (${Math.round(contentLength / 1024 / 1024)}MB). Maximum allowed: ${MAX_FILE_SIZE / 1024 / 1024}MB`, "rejectedFile"
              );
            }

            // Get filename from Content-Disposition header
            const header = contentDispositionName(response.headers.get("Content-Disposition") ?? "");
            if (header?.name) {
              attachmentFilename = header.name;
              attachmentNameDecoded = header.decoded;
            }

            // Download body as buffer
            // Capped read: Content-Length can be missing or understated.
            try {
              attachmentBuffer = await readBodyCapped(response, MAX_FILE_SIZE, diagnostic());
            } catch (error) {
              if (error instanceof DownloadError && error.kind === "tooLarge") {
                diagnostic()?.fail("tooLarge");
                return errorResponse(
                  `Attachment too large (over ${MAX_FILE_SIZE / 1024 / 1024}MB). Maximum allowed: ${MAX_FILE_SIZE / 1024 / 1024}MB`, "rejectedFile"
                );
              }
              throw error;
            }
          }
        } catch (error) {
          throwIfCredentialRejected(error);
          if (error instanceof ApiError && error.status === 404) {
            hasAttachment = false;
          } else {
            diagnostic()?.caught("fetch", error);
            attachmentUnreadable = true;
            log("INFO", `get_syllabus: Syllabus attachment for course ${courseId} could not be read`, error);
          }
        }

        // Extract text from PDF attachment if available
        let syllabusText: string | null = null;
        let totalPages: number | undefined;
        if (attachmentBuffer && attachmentFilename.toLowerCase().endsWith(".pdf")) {
          diagnostic()?.step("extract");
          const extracted = await extractPdfText(attachmentBuffer);
          if (!extracted?.text) diagnostic()?.fallback("extract", "noText");
          if (extracted) {
            syllabusText = extracted.text;
            totalPages = extracted.totalPages;
          }
        }

        // Save to disk if downloadPath provided
        let download: { success: boolean; filePath?: string; fileSize?: number; mimeType?: string; error?: string } | undefined;
        if (downloadPath && attachmentBuffer) {
          try {
            diagnostic()?.step("publish");
            const result = await secureDownload({
              targetDir: downloadPath,
              filename: attachmentFilename,
              data: attachmentBuffer,
              nameDecoded: attachmentNameDecoded,
            });
            log("INFO", `Syllabus attachment downloaded: ${result.path} (${result.size} bytes)`);
            download = {
              success: true,
              filePath: result.path,
              fileSize: result.size,
              mimeType: result.mime,
            };
          } catch (error) {
            diagnostic()?.caught("publish", error);
            log("ERROR", "Failed to save syllabus attachment", error);
            download = {
              success: false,
              error: attachmentSaveError(error),
            };
          }
        } else if (downloadPath && !attachmentBuffer) {
          diagnostic()?.partial("fetch", "notFound");
          download = {
            success: false,
            error: attachmentUnreadable
              ? "The syllabus attachment could not be read from Brightspace, so nothing was saved. Try again, or download it from the course in Brightspace."
              : "No attachment found for this course's syllabus.",
          };
        }

        log("INFO", `get_syllabus: Retrieved overview for course ${courseId}`);

        // Build response
        const result: Record<string, unknown> = { courseId, description };

        if (syllabusText) {
          result.syllabusText = syllabusText;
          if (totalPages) result.totalPages = totalPages;
        } else {
          result.hasAttachment = hasAttachment;
        }

        if (attachmentUnreadable) {
          result.attachmentUnreadable = true;
          result.attachmentNote =
            "The syllabus attachment could not be read from Brightspace, so this course may still have " +
            "a syllabus file. Do not report the course as having no syllabus attachment: call " +
            "get_syllabus again, or check the course overview in Brightspace.";
        }

        if (download) {
          result.download = download;
        }

        const discovery = await discoverExternalSyllabusSources(apiClient, courseId);
        Object.assign(result, discovery.fields);

        return toolResponse(result);
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}
