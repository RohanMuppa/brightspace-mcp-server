/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

// Built on first use: loading the locale data costs about 15 ms, which every
// runtime start paid although most never format a date.
let formatter: Intl.RelativeTimeFormat | undefined;
const relativeTimeFormat = {
  format(value: number, unit: Intl.RelativeTimeFormatUnit): string {
    formatter ??= new Intl.RelativeTimeFormat("en", { numeric: "auto" });
    return formatter.format(value, unit);
  },
};

/**
 * Render a due date as a short relative phrase ("in 3 days", "yesterday",
 * "in 2 hours") so a caller doesn't have to do date math on a raw ISO
 * timestamp itself. Unit scales with magnitude: minutes under an hour, hours
 * under a day, days under a week, weeks beyond that.
 *
 * Returns `null` for a missing or unparseable date rather than throwing —
 * D2L-supplied date strings aren't guaranteed well-formed (same guard as
 * JhostinAleck/brightspace-mcp's `shared-kernel/date/parseValidDate.ts`, MIT).
 *
 * `now` defaults to `Date.now()`; tests pin it with fake timers.
 */
export function dueIn(dueDate: string | null | undefined, now: number = Date.now()): string | null {
  if (!dueDate) return null;
  const due = new Date(dueDate).getTime();
  if (!Number.isFinite(due)) return null;

  const diffMs = due - now;

  // Pick the unit from the rounded count, not the raw distance: 23.6 hours
  // rounds to 24, which reads as "tomorrow", not "in 24 hours".
  const minutes = Math.round(diffMs / MINUTE_MS);
  if (Math.abs(minutes) < 60) {
    return relativeTimeFormat.format(minutes, "minute");
  }
  const hours = Math.round(diffMs / HOUR_MS);
  if (Math.abs(hours) < 24) {
    return relativeTimeFormat.format(hours, "hour");
  }
  const days = Math.round(diffMs / DAY_MS);
  if (Math.abs(days) < 7) {
    return relativeTimeFormat.format(days, "day");
  }
  return relativeTimeFormat.format(Math.round(diffMs / WEEK_MS), "week");
}
