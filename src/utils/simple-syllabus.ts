/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { convertHtmlToMarkdown } from "./html-converter.js";
import { readBodyCapped } from "./download-helpers.js";
import { DownloadError } from "./download-errors.js";
import { log } from "./logger.js";

/**
 * Reads a course's syllabus from a school's public Simple Syllabus library.
 *
 * Brightspace only links to Simple Syllabus through an LTI launch the server
 * cannot make. The library behind it answers without a sign-in, so the course
 * is found there by its subject, number, section and term, and each candidate
 * document is checked against the course's own Brightspace code and id before
 * its text is trusted.
 *
 * The only thing sent to the library is the course search text and a document
 * code taken from its answer. Nothing about the student leaves the machine.
 *
 * **Why:** Purdue made Simple Syllabus the required syllabus for every course
 * from Fall 2026, so `get_syllabus` answered with a link and no text for every
 * current course.
 */

const SEASONS = ["spring", "summer", "fall", "winter"] as const;
type Season = (typeof SEASONS)[number];

/** Where a course sits in the school's catalogue, parsed from its Brightspace code and name. */
export interface CourseKey {
  /** Campus label from the code (`wl`), or null when the code names none. */
  campus: string | null;
  subject: string;
  number: string;
  section: string;
  term: { season: Season; year: number } | null;
}

/** The Brightspace course as the syllabus lookup needs it. */
export interface CourseIdentity {
  id: number;
  code: string;
  name: string;
}

/** One document in the library's search answer, with its title taken apart. */
export interface LibraryItem {
  /** The document's code, which names it at `/doc/<code>`. */
  docCode: string;
  title: string;
  subject: string;
  campus: string | null;
  number: string;
  section: string;
  term: { season: Season; year: number } | null;
  termName: string;
}

export interface SimpleSyllabusCandidate {
  title: string;
  term: string;
  url: string;
}

export type SimpleSyllabusUnavailableReason =
  | "course-info"
  | "search-failed"
  | "document-failed"
  | "response-too-large";

/** What the lookup found. Every branch says what it knows; none is an empty success. */
export type SimpleSyllabusResult =
  | {
      status: "found";
      /** exact: the document carries this course's Brightspace id or code. likely: it matched on subject, number, section and term alone. */
      matchConfidence: "exact" | "likely";
      source: SimpleSyllabusCandidate;
      markdown: string;
      note: string;
    }
  | { status: "no-content"; source: SimpleSyllabusCandidate; note: string }
  | { status: "ambiguous"; candidates: SimpleSyllabusCandidate[]; note: string }
  | { status: "not-found"; note: string }
  | { status: "unmatched"; note: string }
  | { status: "unavailable"; reason: SimpleSyllabusUnavailableReason; httpStatus?: number; note: string };

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const SIMPLE_SYLLABUS_DOMAIN = "simplesyllabus.com";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const SEARCH_PAGE_SIZE = 50;
const MAX_SEARCH_PAGES = 3;
const MAX_CANDIDATES = 4;

/** Names this server honestly. The library's CDN answers 403 to a bare or `curl` User-Agent, so it opens with `Mozilla/5.0 (compatible; ...)` as crawlers do. */
const USER_AGENT = "Mozilla/5.0 (compatible; brightspace-mcp-server; +https://github.com/RohanMuppa/brightspace-mcp-server)";

/**
 * The https origin of a Simple Syllabus site, or null for any other address.
 *
 * The address comes from a link an instructor can edit, so it is only ever
 * trusted when its host is `simplesyllabus.com` or a subdomain of it.
 */
export function simpleSyllabusOrigin(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== SIMPLE_SYLLABUS_DOMAIN && !host.endsWith(`.${SIMPLE_SYLLABUS_DOMAIN}`)) return null;
  return `https://${host}`;
}

function parseTerm(text: string): { season: Season; year: number } | null {
  const m = /\b(spring|summer|fall|winter)\s+(20\d{2})\b/i.exec(text);
  return m ? { season: m[1].toLowerCase() as Season, year: Number(m[2]) } : null;
}

/**
 * Take a Brightspace course apart.
 *
 * Purdue's code is `campus.termcode.SUBJECT.number.section`
 * (`wl.202710.ECE.36200.001`) and its name starts with the term
 * (`Fall 2026 ECE 36200-001 LEC`). A school whose code has another shape falls
 * back to a name written `<Season> <Year> SUBJECT number-section`. Returns null
 * when neither says which course this is.
 */
export function parseCourseKey(course: CourseIdentity): CourseKey | null {
  const term = parseTerm(course.name);
  const parts = course.code.split(".");
  if (parts.length === 5 && parts.every((p) => /^[A-Za-z0-9&]+$/.test(p))) {
    const [campus, , subject, number, section] = parts;
    return { campus: campus.toLowerCase(), subject: subject.toUpperCase(), number, section: section.toUpperCase(), term };
  }
  const m = /\b(?:spring|summer|fall|winter)\s+20\d{2}\s+([A-Za-z][A-Za-z&]*)\s+(\d{3,5}[A-Za-z]?)\s*[-–]\s*([A-Za-z0-9]+)/i.exec(course.name);
  if (m) return { campus: null, subject: m[1].toUpperCase(), number: m[2], section: m[3].toUpperCase(), term };
  return null;
}

/** The text the library is searched with: subject, number and section narrow it to a handful of documents. */
export function searchText(key: CourseKey): string {
  return `${key.subject} ${key.number} ${key.section}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse one search hit. Null when it is not a section document with a title this code can read. */
export function parseLibraryItem(raw: unknown): LibraryItem | null {
  if (!isRecord(raw)) return null;
  const { code, title, term_name: termName, entity_type: entityType } = raw;
  if (typeof code !== "string" || typeof title !== "string" || entityType !== "section") return null;
  const m = /^(\S+?)(?:\s+\((\S+)\))?\s+(\d\S*)\s+(\S+)(?:\s+\(.*\))?$/.exec(title.trim());
  if (!m) return null;
  const termLabel = typeof termName === "string" ? termName : "";
  return {
    docCode: code,
    title,
    subject: m[1].toUpperCase(),
    campus: m[2] ? m[2].toLowerCase() : null,
    number: m[3],
    section: m[4].toUpperCase(),
    term: parseTerm(termLabel),
    termName: termLabel,
  };
}

const trimZeros = (section: string): string => section.replace(/^0+(?=.)/, "");

function sameCampus(a: string, b: string): boolean {
  return a === b || (Math.min(a.length, b.length) >= 2 && (a.endsWith(b) || b.endsWith(a)));
}

/**
 * The library documents that could be this course: same subject, number,
 * section and, when both sides name one, term. When several campuses teach the
 * same section, the course's own campus narrows them if any of them is it.
 */
export function selectCandidates(key: CourseKey, items: LibraryItem[]): LibraryItem[] {
  const sameCourse = items.filter(
    (item) =>
      item.subject === key.subject &&
      item.number === key.number &&
      trimZeros(item.section) === trimZeros(key.section) &&
      (!item.term || !key.term || (item.term.season === key.term.season && item.term.year === key.term.year))
  );
  const campus = key.campus;
  if (campus) {
    const own = sameCourse.filter((item) => item.campus !== null && sameCampus(item.campus, campus));
    if (own.length > 0) return own;
  }
  return sameCourse;
}

const BRIGHTSPACE_CODE_SHAPE = /^[a-z0-9]+\.\d+\.[a-z0-9&]+\.[a-z0-9]+\.[a-z0-9]+$/i;

function customAttributes(properties: unknown): string[] {
  if (!isRecord(properties)) return [];
  return Object.entries(properties).flatMap(([key, value]) =>
    /^ca_\d+$/.test(key) && typeof value === "string" ? [value.trim().toLowerCase()] : []
  );
}

/**
 * Whether a document names this exact course. Simple Syllabus keeps the
 * school's own course identifiers in `ca_*` properties; Purdue's carry the
 * Brightspace course id and the Brightspace code word for word.
 */
export function identifiesCourse(properties: unknown, course: CourseIdentity): boolean {
  const code = course.code.toLowerCase();
  const id = String(course.id);
  return customAttributes(properties).some((v) => v === id || (code !== "" && v === code));
}

/** Whether a document names a different course: it carries a code shaped like this course's, and another one. */
export function namesOtherCourse(properties: unknown, course: CourseIdentity): boolean {
  if (!BRIGHTSPACE_CODE_SHAPE.test(course.code)) return false;
  const code = course.code.toLowerCase();
  return customAttributes(properties).some((v) => BRIGHTSPACE_CODE_SHAPE.test(v) && v !== code);
}

interface LibraryDocument {
  properties: unknown;
  componentsHtml: string[];
}

function documentRecord(raw: unknown, docCode: string): Record<string, unknown> | null {
  if (!isRecord(raw) || !Array.isArray(raw.items) || !isRecord(raw.items[0])) return null;
  const doc = raw.items[0].doc_data;
  return isRecord(doc) && doc.code === docCode ? doc : null;
}

function publicHtmlComponent(c: unknown): c is Record<string, unknown> & { html: string } {
  return isRecord(c) && c.is_public !== false && typeof c.html === "string";
}

function orderedPublicHtml(doc: Record<string, unknown>, keep = true): string[] {
  const components: unknown[] = Array.isArray(doc.components) ? doc.components : [];
  // Number conversion of an object/array read from JSON can throw. Check
  // unusual orders in the old sort even for a nonmatch, so a failed document
  // read doesn't turn into an ambiguous answer.
  if (!keep && !components.some((c) =>
    publicHtmlComponent(c) && c.sort_order !== null && typeof c.sort_order === "object"
  )) return [];
  const ordered = components.filter(publicHtmlComponent)
    .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
  return keep ? ordered.map((c) => c.html) : [];
}

/** Parse a document answer into the parts used here. Null when it is not the document asked for. */
export function parseDocument(raw: unknown, docCode: string): LibraryDocument | null {
  const doc = documentRecord(raw, docCode);
  return doc ? { properties: doc.properties, componentsHtml: orderedPublicHtml(doc) } : null;
}

/**
 * The document as markdown, one block per component. Empty when no component
 * has text. Images (a school logo at a site-relative path, book covers) are
 * reduced to their alt text: the reader cannot open them.
 */
export function documentMarkdown(componentsHtml: string[]): string {
  return componentsHtml
    .map((html) => convertHtmlToMarkdown(html).markdown.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").trim())
    .filter((md) => md !== "")
    .join("\n\n");
}

class LibraryRequestError extends Error {
  constructor(
    readonly reason: "request" | "too-large",
    readonly httpStatus?: number
  ) {
    super(reason === "too-large" ? "Simple Syllabus answer too large" : "Simple Syllabus request failed");
  }
}

async function getJson(fetchImpl: FetchLike, url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    log("DEBUG", "Simple Syllabus request failed", error);
    throw new LibraryRequestError("request");
  }
  if (!response.ok) throw new LibraryRequestError("request", response.status);
  try {
    return JSON.parse((await readBodyCapped(response, MAX_RESPONSE_BYTES)).toString("utf8"));
  } catch (error) {
    if (error instanceof DownloadError) throw new LibraryRequestError("too-large");
    log("DEBUG", "Simple Syllabus answer was not JSON", error);
    throw new LibraryRequestError("request", response.status);
  }
}

function docUrl(origin: string, docCode: string): string {
  return `${origin}/en-US/doc/${encodeURIComponent(docCode)}`;
}

const candidateOf = (origin: string, item: LibraryItem): SimpleSyllabusCandidate => ({
  title: item.title,
  term: item.termName,
  url: docUrl(origin, item.docCode),
});

async function searchLibrary(fetchImpl: FetchLike, origin: string, key: CourseKey): Promise<LibraryItem[]> {
  const items: LibraryItem[] = [];
  for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    const query = new URLSearchParams({ search: searchText(key), page: String(page), size: String(SEARCH_PAGE_SIZE) });
    const answer = await getJson(fetchImpl, `${origin}/api2/doc-library-search?${query}`);
    if (!isRecord(answer) || !Array.isArray(answer.items)) throw new LibraryRequestError("request");
    items.push(...answer.items.map(parseLibraryItem).filter((i): i is LibraryItem => i !== null));
    const pagination = isRecord(answer.pagination) ? answer.pagination : {};
    const total = Number(pagination.total);
    if (!Number.isFinite(total) || (page + 1) * SEARCH_PAGE_SIZE >= total) break;
  }
  return items;
}

async function fetchDocument(
  fetchImpl: FetchLike,
  origin: string,
  docCode: string,
  course: CourseIdentity,
  allowLikely: boolean
): Promise<{ match: "exact" | "likely" | null; componentsHtml: string[] }> {
  const answer = await getJson(fetchImpl, `${origin}/api2/doc-full-page-get?${new URLSearchParams({ code: docCode })}`);
  const doc = documentRecord(answer, docCode);
  if (!doc) throw new LibraryRequestError("request");
  const match = identifiesCourse(doc.properties, course) ? "exact"
    : allowLikely && !namesOtherCourse(doc.properties, course) ? "likely" : null;
  return { match, componentsHtml: orderedPublicHtml(doc, match !== null) };
}

const hostOf = (origin: string): string => origin.replace(/^https:\/\//, "");

function unavailable(error: unknown, reason: SimpleSyllabusUnavailableReason, host: string): SimpleSyllabusResult {
  if (error instanceof LibraryRequestError && error.reason === "too-large") {
    return {
      status: "unavailable",
      reason: "response-too-large",
      note: `${host} answered with more data than this server reads, so the syllabus was not read. This is not proof the course has no syllabus; open the link in Brightspace.`,
    };
  }
  const httpStatus = error instanceof LibraryRequestError ? error.httpStatus : undefined;
  return {
    status: "unavailable",
    reason,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    note: `Could not read the syllabus from ${host}${httpStatus !== undefined ? ` (HTTP ${httpStatus})` : ""}. This is not proof the course has no syllabus; try again, or open the link in Brightspace.`,
  };
}

/**
 * Find a course's syllabus in the public Simple Syllabus library at `origin`
 * and read it. Never throws: every failure comes back as `unavailable` so a
 * failed read is never taken for a course with no syllabus.
 */
export async function readSimpleSyllabus(
  origin: string,
  course: CourseIdentity,
  fetchImpl: FetchLike = fetch
): Promise<SimpleSyllabusResult> {
  const host = hostOf(origin);
  const key = parseCourseKey(course);
  if (!key) {
    return {
      status: "unmatched",
      note: "The course's code and name do not say which subject, number and section it is, so it could not be looked up in the Simple Syllabus library. Open the Simple Syllabus link in Brightspace.",
    };
  }

  let items: LibraryItem[];
  try {
    items = await searchLibrary(fetchImpl, origin, key);
  } catch (error) {
    return unavailable(error, "search-failed", host);
  }

  const candidates = selectCandidates(key, items).slice(0, MAX_CANDIDATES);
  if (candidates.length === 0) {
    return {
      status: "not-found",
      note: `${host}'s public syllabus library has no ${key.subject} ${key.number} section ${key.section} for this term. The instructor may not have published it there yet, or it may not be public. This is not proof the course has no syllabus; open the Simple Syllabus link in Brightspace.`,
    };
  }

  const documents = await Promise.all(
    candidates.map(async (item) => {
      try {
        return { item, doc: await fetchDocument(fetchImpl, origin, item.docCode, course, candidates.length === 1) };
      } catch (error) {
        return { item, error };
      }
    })
  );

  const chosen = documents.find((d) => d.doc?.match != null);
  if (chosen?.doc?.match) {
    const source = candidateOf(origin, chosen.item);
    const markdown = documentMarkdown(chosen.doc.componentsHtml);
    if (markdown === "") {
      return {
        status: "no-content",
        source,
        note: `${host} has a syllabus document for this course but it has no published text yet. Open the link to see it.`,
      };
    }
    const isExact = chosen.doc.match === "exact";
    return {
      status: "found",
      matchConfidence: isExact ? "exact" : "likely",
      source,
      markdown,
      note: isExact
        ? `Read from ${host}'s public syllabus library. The document names this Brightspace course, so it is this course's syllabus.`
        : `Read from ${host}'s public syllabus library. It matched this course on subject, number, section and term only; the document does not name the Brightspace course, so confirm it is the right one before relying on it.`,
    };
  }

  const failed = documents.find((d) => d.error !== undefined);
  if (failed) return unavailable(failed.error, "document-failed", host);

  return {
    status: "ambiguous",
    candidates: candidates.map((item) => candidateOf(origin, item)),
    note: `${host}'s library has ${candidates.length} ${candidates.length === 1 ? "syllabus" : "syllabi"} for ${key.subject} ${key.number} section ${key.section} this term and none of them names this Brightspace course, so none is returned as its syllabus. Ask the student which campus or section they are in, or open the Simple Syllabus link in Brightspace.`,
  };
}
