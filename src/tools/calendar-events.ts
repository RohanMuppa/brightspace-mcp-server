/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { fetchAllObjects } from "../api/paginate.js";
import { convertHtmlToMarkdown } from "../utils/html-converter.js";
import { calendarUrl } from "../utils/deep-links.js";
import { log } from "../utils/logger.js";
import type { CourseRef } from "./resolve-courses.js";

/** Calendar.EventDataInfo, trimmed to the fields read here. */
interface EventDataInfo {
  CalendarEventId: number;
  /** The course the event belongs to; the all-courses feed files events by it. */
  OrgUnitId?: number | null;
  Title: string;
  // Documented as a string; tolerate the rich-text shape other LE areas use.
  Description?: string | { Text?: string; Html?: string } | null;
  StartDateTime: string | null;
  EndDateTime: string | null;
  StartDay?: string | null;
  EndDay?: string | null;
  LocationName?: string | null;
  AssociatedEntity?: {
    AssociatedEntityType: string;
    AssociatedEntityId: number;
  } | null;
}

/**
 * The item a calendar event was generated from. The types an existing tool
 * already reports use that tool's own `type` names, so a caller can match an
 * event to the item it came from.
 */
const ENTITY_TYPES: Record<string, string> = {
  "D2L.LE.Dropbox.Dropbox": "assignment",
  "D2L.LE.Quizzing.Quiz": "quiz",
  "D2L.LE.Discussions.DiscussionTopic": "discussion",
  "D2L.LE.Discussions.DiscussionForum": "forum",
  "D2L.LE.Content.ContentObject.ModuleCO": "module",
  "D2L.LE.Content.ContentObject.TopicCO": "topic",
  "D2L.LE.Grades.GradeObject": "grade",
  "D2L.LE.Checklist.ChecklistItem": "checklist",
  "D2L.LE.Survey.Survey": "survey",
};

export interface CalendarEvent {
  id: number;
  title: string;
  courseId: number;
  courseName: string | null;
  start: string;
  end?: string;
  /** Present on an all-day event, whose start and end are days, not times. */
  allDay?: true;
  location?: string;
  description?: string;
  url: string;
  /** Present when Brightspace generated the event from another item. */
  generatedFrom?: { type: string; id: number };
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * When an event stops counting as upcoming (epoch ms). A timed event counts
 * only until it starts. An all-day event lasts through the end of its last
 * day — EndDay names that day, not the midnight after it — so today's exam
 * day or a week-long break still underway is not dropped as already past.
 */
export function eventEndsAt(event: Pick<CalendarEvent, "start" | "end" | "allDay">): number {
  const start = new Date(event.start).getTime();
  if (!event.allDay) return start;
  const lastDay = event.end ? new Date(event.end).getTime() : start;
  return Math.max(start, Number.isFinite(lastDay) ? lastDay : start) + DAY_MS;
}

function descriptionMarkdown(description: EventDataInfo["Description"]): string {
  const html = typeof description === "string" ? description : description?.Html || description?.Text || "";
  return convertHtmlToMarkdown(html).markdown.trim();
}

/** One raw event as a CalendarEvent, or null when it has no start at all. */
function toCalendarEvent(raw: EventDataInfo, baseUrl: string, course: CourseRef): CalendarEvent | null {
  // All-day events carry their dates in StartDay/EndDay instead.
  const start = raw.StartDateTime ?? raw.StartDay ?? null;
  if (!start) return null;

  const allDay = !raw.StartDateTime;
  const end = raw.EndDateTime ?? raw.EndDay ?? null;
  const location = raw.LocationName?.trim();
  const description = descriptionMarkdown(raw.Description);
  const entity = raw.AssociatedEntity;

  return {
    id: raw.CalendarEventId,
    title: raw.Title,
    courseId: course.id,
    courseName: course.name,
    start,
    ...(end ? { end } : {}),
    ...(allDay ? { allDay: true as const } : {}),
    ...(location ? { location } : {}),
    ...(description ? { description } : {}),
    url: calendarUrl(baseUrl, course.id),
    ...(entity
      ? {
          generatedFrom: {
            type: ENTITY_TYPES[entity.AssociatedEntityType] ?? entity.AssociatedEntityType,
            id: entity.AssociatedEntityId,
          },
        }
      : {}),
  };
}

/**
 * Every calendar event in one course that starts inside [from, to] (epoch ms),
 * plus any all-day event still underway at `from`.
 *
 * The request window is widened to whole hours so repeated calls within the
 * cache TTL share one cached response, and its start reaches back a day so an
 * all-day event that began at today's midnight is in the response at all; the
 * exact window is applied here.
 */
export async function fetchCourseCalendarEvents(
  apiClient: D2LApiClient,
  baseUrl: string,
  course: CourseRef,
  from: number,
  to: number
): Promise<CalendarEvent[]> {
  const raw = await fetchCourseRawEvents(apiClient, course, calendarWindowQuery(from, to));
  return eventsInWindow(raw, baseUrl, course, from, to);
}

function fetchCourseRawEvents(apiClient: D2LApiClient, course: CourseRef, query: string): Promise<EventDataInfo[]> {
  return fetchAllObjects<EventDataInfo>(
    apiClient,
    apiClient.le(course.id, `/calendar/events/myEvents/?${query}`),
    { ttl: DEFAULT_CACHE_TTLS.calendar }
  );
}

/** The request window for [from, to], widened as `fetchCourseCalendarEvents` explains. */
function calendarWindowQuery(from: number, to: number): string {
  const requestFrom = new Date(Math.floor((from - DAY_MS) / HOUR_MS) * HOUR_MS).toISOString();
  const requestTo = new Date(Math.ceil(to / HOUR_MS) * HOUR_MS).toISOString();
  return `startDateTime=${encodeURIComponent(requestFrom)}&endDateTime=${encodeURIComponent(requestTo)}`;
}

/** The raw events of one course that fall inside [from, to], as CalendarEvents. */
function eventsInWindow(raw: EventDataInfo[], baseUrl: string, course: CourseRef, from: number, to: number): CalendarEvent[] {
  return raw
    .map((event) => toCalendarEvent(event, baseUrl, course))
    .filter((event): event is CalendarEvent => {
      if (!event) return false;
      const start = new Date(event.start).getTime();
      return Number.isFinite(start) && eventEndsAt(event) >= from && start <= to;
    });
}

/** Courses per all-courses request, so the URL stays short however many a student has. */
const COURSES_PER_CALENDAR_REQUEST = 25;

/**
 * Each course's calendar events, as `fetchCourseCalendarEvents` reads them, but
 * with one request per 25 courses instead of one per course.
 *
 * Brightspace's all-courses feed takes `orgUnitIdsCSV` and tags every event
 * with its `OrgUnitId`. On a 13-course Purdue account it returned exactly the
 * events the per-course feeds did, over a 14 and a 120 day window (2026-12-07).
 * A course with no events is absent from it, which means "none" only because
 * the request as a whole succeeded and carried events for someone.
 *
 * **Why:** every request waits its turn at the API client's rate limiter, and
 * 13 calendar requests were about 1.6 s of a 7.8 s `get_upcoming_due_dates`.
 *
 * Nothing is guessed when that request fails or has an event without an
 * `OrgUnitId` to file it under: each course in the batch is then read on its
 * own route, so its answer, and its failure, are what the per-course read
 * gives. Each promise settles for its own course.
 *
 * An answer with no events at all is what a tenant that ignored `orgUnitIdsCSV`
 * would give, so it is checked against one course's own route, the first of the
 * batch. If that course has no events either, the batch's "none" stands: the
 * common "nothing on the calendar this week" costs 2 requests, not one per
 * course. If it has events, the batch contradicted it, so the rest are read on
 * their own routes (the first course keeps the answer it just got).
 *
 * **Why:** the first version read every course after an empty batch, which made
 * 13 empty courses 14 requests and 30 courses 32, slower than reading each
 * course alone (interrogate review of #524, 2026-12-07). The check does not
 * catch a course other than the first that has events while the first and the
 * batch both say none; that takes a tenant that ignores the filter and also
 * has an empty first course.
 */
export function fetchCalendarEventsByCourse(
  apiClient: D2LApiClient,
  baseUrl: string,
  courses: CourseRef[],
  from: number,
  to: number
): Map<number, Promise<CalendarEvent[]>> {
  const byCourse = new Map<number, Promise<CalendarEvent[]>>();
  if (courses.length === 1) {
    byCourse.set(courses[0].id, fetchCourseCalendarEvents(apiClient, baseUrl, courses[0], from, to));
    return byCourse;
  }

  const query = calendarWindowQuery(from, to);
  const readOwn = (course: CourseRef) => fetchCourseRawEvents(apiClient, course, query);

  for (let i = 0; i < courses.length; i += COURSES_PER_CALENDAR_REQUEST) {
    const batch = courses.slice(i, i + COURSES_PER_CALENDAR_REQUEST);
    const asked = new Set(batch.map((course) => course.id));
    const rawEventsOf: Promise<(course: CourseRef) => Promise<EventDataInfo[]>> = fetchAllObjects<EventDataInfo>(
      apiClient,
      apiClient.leGlobal(`/calendar/events/myEvents/?orgUnitIdsCSV=${[...asked].join(",")}&${query}`),
      { ttl: DEFAULT_CACHE_TTLS.calendar }
    ).then(
      async (raw) => {
        if (raw.length === 0) {
          const probe = readOwn(batch[0]);
          probe.catch(() => undefined);
          const probed = await probe.then((events) => events, () => undefined);
          if (probed?.length === 0) return () => Promise.resolve([]);
          log("DEBUG", "calendar: an empty all-courses answer was not confirmed, so each course is read on its own");
          return (course) => (course.id === batch[0].id ? probe : readOwn(course));
        }
        const filed = new Map<number, EventDataInfo[]>();
        for (const event of raw) {
          const orgUnitId = event.OrgUnitId;
          if (typeof orgUnitId !== "number") return readOwn;
          // An event of a course nobody asked about is not this batch's to report.
          if (!asked.has(orgUnitId)) continue;
          const list = filed.get(orgUnitId);
          if (list) list.push(event);
          else filed.set(orgUnitId, [event]);
        }
        return (course) => Promise.resolve(filed.get(course.id) ?? []);
      },
      (error) => {
        log("DEBUG", "calendar: the all-courses feed failed, so each course is read on its own", error);
        return readOwn;
      }
    );

    for (const course of batch) {
      const own = rawEventsOf
        .then((rawEvents) => rawEvents(course))
        .then((raw) => eventsInWindow(raw, baseUrl, course, from, to));
      // The caller attaches its own handler; this only stops a course nobody
      // reads from surfacing as an unhandled rejection.
      own.catch(() => undefined);
      byCourse.set(course.id, own);
    }
  }
  return byCourse;
}
