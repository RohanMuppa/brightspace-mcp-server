/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 *
 * An iCalendar (RFC 5545) file for deadlines. Titles and course names come
 * from a course, so every text value is escaped and every line folded here,
 * and nothing a course wrote can end a property early or start another one.
 */

/** One deadline as a calendar event. The event is the instant `start`: a deadline has no length. */
export interface IcsEvent {
  /** Stable across exports, so re-importing updates the event instead of adding a second one. */
  uid: string;
  summary: string;
  start: Date;
  description?: string;
  /** Written only when it is an http or https address with no spaces or control characters. */
  url?: string;
  category?: string;
  /** A display alarm this many minutes before the due time. 0 rings at the due time. */
  reminderMinutesBefore?: number;
}

export interface IcsOptions {
  /** The export time, written as each event's DTSTAMP. */
  now: Date;
  calendarName: string;
  /** Says in the file itself whether every course was read. Left out when not given. */
  complete?: boolean;
}

export const ICS_PRODID = "-//brightspace-mcp-server//due dates//EN";

const CRLF = "\r\n";
const MAX_LINE_OCTETS = 75;

/**
 * RFC 5545 3.3.11 TEXT: backslash, semicolon and comma are escaped and a line
 * break becomes the two characters \n. Other control characters cannot appear
 * in a text value at all, so they are dropped.
 */
export function escapeIcsText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, "\\n");
}

/**
 * RFC 5545 3.1: a content line is at most 75 octets, and a longer one continues
 * on the next line after a CRLF and one space. The limit is in octets of UTF-8,
 * so the cut never falls inside a character.
 */
export function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_OCTETS) return line;
  const lines: string[] = [];
  let start = 0;
  let octets = 0;
  for (let index = 0; index < line.length; ) {
    const cp = line.codePointAt(index)!;
    // A lone surrogate counts as three bytes, like Node's UTF-8 replacement
    // character, but the slice still keeps the original string unchanged.
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (octets + size > MAX_LINE_OCTETS) {
      lines.push(line.slice(start, index));
      start = index;
      octets = 1; // The continuation space uses one byte.
    }
    octets += size;
    index += size === 4 ? 2 : 1;
  }
  lines.push(line.slice(start));
  return lines.join(CRLF + " ");
}

/**
 * The UID of a Brightspace item: the same for the same item on every export,
 * and different between schools, courses, kinds and items, so a second import
 * replaces the event it already made.
 */
export function icsUid(baseUrl: string, type: string, courseId: number, itemId: number): string {
  let host = "";
  try {
    host = new URL(baseUrl).hostname.toLowerCase().replace(/[^a-z0-9.-]/g, "");
  } catch {
    host = "";
  }
  return `${type.replace(/[^a-z]/gi, "").toLowerCase()}-${courseId}-${itemId}@${host || "brightspace.invalid"}`;
}

function utcStamp(date: Date, what: string): string {
  const year = date.getUTCFullYear();
  if (!Number.isFinite(date.getTime()) || year < 1970 || year > 9999) {
    throw new Error(`Cannot write ${what} ${String(date)} to a calendar: it is not a real date.`);
  }
  return date.toISOString().replace(/[-:]|\.\d{3}/g, "");
}

function safeUrl(value: string | undefined): string | null {
  if (!value || /[\u0000- \u007f]/.test(value)) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function eventLines(event: IcsEvent, stamp: string): string[] {
  if (!/^[A-Za-z0-9._@-]+$/.test(event.uid)) throw new Error(`Not a valid calendar UID: ${event.uid}`);
  const start = utcStamp(event.start, "the start time");
  const lines = [
    "BEGIN:VEVENT",
    `UID:${event.uid}`,
    `DTSTAMP:${stamp}`,
    // No DTEND: it must be later than DTSTART, and without one the event ends when it starts.
    `DTSTART:${start}`,
    `SUMMARY:${escapeIcsText(event.summary)}`,
  ];
  if (event.description) lines.push(`DESCRIPTION:${escapeIcsText(event.description)}`);
  const url = safeUrl(event.url);
  if (url) lines.push(`URL:${url}`);
  if (event.category) lines.push(`CATEGORIES:${escapeIcsText(event.category)}`);
  // A deadline does not make the student busy at that moment.
  lines.push("TRANSP:TRANSPARENT", "STATUS:CONFIRMED");
  if (event.reminderMinutesBefore !== undefined) {
    const minutes = event.reminderMinutesBefore;
    if (!Number.isSafeInteger(minutes) || minutes < 0) {
      throw new Error("A reminder must be a whole number of minutes, 0 or more.");
    }
    lines.push(
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeIcsText(event.summary)}`,
      minutes === 0 ? "TRIGGER:PT0S" : `TRIGGER:-PT${minutes}M`,
      "END:VALARM"
    );
  }
  lines.push("END:VEVENT");
  return lines;
}

/** A VCALENDAR with one VEVENT per event. RFC 5545 allows no calendar without a component, so at least one is needed. */
export function buildIcs(events: IcsEvent[], options: IcsOptions): string {
  if (events.length === 0) throw new Error("A calendar needs at least one event.");
  const stamp = utcStamp(options.now, "the export time");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${ICS_PRODID}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(options.calendarName)}`,
  ];
  if (options.complete !== undefined) lines.push(`X-BRIGHTSPACE-COMPLETE:${options.complete ? "TRUE" : "FALSE"}`);
  for (const event of events) lines.push(...eventLines(event, stamp));
  lines.push("END:VCALENDAR");
  return lines.map(foldIcsLine).join(CRLF) + CRLF;
}
