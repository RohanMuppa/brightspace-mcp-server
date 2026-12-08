/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import type { D2LApiClient } from "./client.js";
import { DEFAULT_CACHE_TTLS, type WarmUpRead } from "./types.js";

/**
 * The first page of the course list, as a path to hand to `get()` or
 * `fetchAllItems()` (orgUnitTypeId=3 is "Course Offering").
 *
 * `activeOnly` has to follow the configured policy rather than be pinned on:
 * a user who set it off is asking to see archived courses, and a query that
 * withholds them leaves the course filter nothing to let through.
 *
 * One function builds this for every tool and for the runtime's warm-up. The
 * response cache is keyed by this exact string, so a tool that spelled it a
 * little differently would miss the read the warm-up already made.
 */
export function myEnrollmentsPath(apiClient: Pick<D2LApiClient, "lp">, activeOnly: boolean): string {
  return apiClient.lp(`/enrollments/myenrollments/?orgUnitTypeId=3${activeOnly ? "&isActive=true" : ""}`);
}

/**
 * The read the runtime's warm-up makes ahead of the first call: the same path
 * and TTL that get_my_courses, get_my_grades, get_announcements,
 * get_assignments and the due-date tools pass, so their first call is answered
 * from the cache.
 */
export function enrollmentsToPrefetch(apiClient: Pick<D2LApiClient, "lp">, activeOnly: boolean): WarmUpRead[] {
  return [{ path: myEnrollmentsPath(apiClient, activeOnly), ttl: DEFAULT_CACHE_TTLS.enrollments }];
}
