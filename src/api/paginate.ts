/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT - see LICENSE file for details.
 */

import type { D2LApiClient } from "./client.js";
import { log } from "../utils/logger.js";

/**
 * Bookmark pagination for the two envelopes D2L answers with.
 *
 * Both formats are bounded twice over: a page ceiling, and a set of the
 * bookmarks already followed. A server that keeps saying "there is more" and
 * hands back the same bookmark would otherwise hang the tool forever.
 */

const MAX_PAGES = 200;

/** The { Items, PagingInfo } envelope, used by enrollments. */
interface PagedItems<T> {
  Items?: T[] | null;
  PagingInfo?: { HasMoreItems?: boolean; Bookmark?: string | null } | null;
}

/** The { Objects, Next } envelope, used by the paged classlist, calendar and quizzes. */
interface PagedObjects<T> {
  Objects?: T[] | null;
  Next?: string | null;
}

export interface PaginateOptions {
  /** Cache TTL, passed through to the client on every page. */
  ttl?: number;
}

/** The first path with a bookmark appended, opening the query string if needed. */
function withBookmark(firstPath: string, bookmark: string): string {
  const separator = firstPath.includes("?") ? "&" : "?";
  return `${firstPath}${separator}bookmark=${encodeURIComponent(bookmark)}`;
}

/** Keep bookmark handling separate from Next links, which may be absolute URLs. */
export function fetchAllItems<T>(apiClient: D2LApiClient, firstPath: string, options?: PaginateOptions, onIncomplete?: () => void) {
  return fetchPages<T, PagedItems<T>>(apiClient, firstPath, options, "bookmark", (page) => {
    const more = page?.PagingInfo?.HasMoreItems;
    const next = more ? page.PagingInfo?.Bookmark : null;
    if (onIncomplete && (!Array.isArray(page?.Items) || (more && (typeof next !== "string" || !next)))) {
      onIncomplete();
      return { rows: Array.isArray(page?.Items) ? page.Items : [], next: typeof next === "string" ? next : null };
    }
    return { rows: page?.Items ?? [], next };
  }, onIncomplete);
}

/** `onIncomplete` is called when a page has no list, or when there are more pages than were read. */
export function fetchAllObjects<T>(apiClient: D2LApiClient, firstPath: string, options?: PaginateOptions, onIncomplete?: () => void) {
  return fetchPages<T, PagedObjects<T> | T[]>(apiClient, firstPath, options, "next page", (page) => {
    // Some tenants return a bare array containing the entire list.
    if (Array.isArray(page)) return { rows: page };
    if (onIncomplete && !Array.isArray(page?.Objects)) {
      onIncomplete();
      return { rows: [], next: page?.Next };
    }
    return { rows: page?.Objects ?? [], next: page?.Next };
  }, onIncomplete);
}

async function fetchPages<T, Page>(
  apiClient: D2LApiClient,
  firstPath: string,
  options: PaginateOptions | undefined,
  kind: "bookmark" | "next page",
  unpack: (page: Page) => { rows: T[]; next?: string | null },
  onIncomplete?: () => void,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let path: string | null = firstPath;

  for (let pages = 0; path !== null; pages++) {
    if (pages >= MAX_PAGES) {
      onIncomplete?.();
      log("WARN", `Pagination stopped at the ${MAX_PAGES} page ceiling`, { firstPath });
      break;
    }
    const { rows, next } = unpack(await apiClient.get<Page>(path, options));
    items.push(...rows);
    if (!next) break;
    if (seen.has(next)) {
      onIncomplete?.();
      log("WARN", `Pagination stopped: the server repeated a ${kind}`, { firstPath });
      break;
    }
    seen.add(next);
    path = kind === "bookmark" ? withBookmark(firstPath, next) : nextPath(firstPath, next);
    if (path === null) onIncomplete?.();
  }
  return items;
}

/**
 * A Next value resolved to a request path, or null when it should not be
 * followed.
 *
 * Adapted from JhostinAleck/brightspace-mcp (MIT): beyond dropping an
 * absolute Next's host (the client always prefixes its own configured base
 * URL, so a hostile/garbled Next cannot redirect requests elsewhere), anything
 * -- absolute or server-relative -- whose path falls outside `/d2l/api/` is
 * rejected rather than followed, since that is the only space these paginated
 * endpoints legitimately point back into.
 */
function nextPath(firstPath: string, next: string): string | null {
  if (/^https?:\/\//i.test(next)) {
    let url: URL;
    try {
      url = new URL(next);
    } catch {
      // Stop here rather than throw away the pages already fetched. The raw
      // Next is not logged: it can carry a `d2lSessionVal=` token.
      log("WARN", "Pagination stopped: Next link was not a valid URL", { firstPath });
      return null;
    }
    if (!isApiPath(url.pathname)) {
      log("INFO", "Pagination stopped: Next link left the D2L API", {
        firstPath,
        nextPath: url.pathname,
      });
      return null;
    }
    return `${url.pathname}${url.search}`;
  }
  // A Next that begins with a slash is already a path, not a bookmark.
  // Appending it as one would ask for a page that does not exist.
  if (next.startsWith("/")) {
    const nextPathOnly = next.split("?")[0] ?? next;
    let pathname = nextPathOnly;
    // Fetch resolves dot segments before requesting a relative path. Validate
    // that resolved pathname but keep the original request and cache key.
    if (isApiPath(nextPathOnly)) {
      try {
        pathname = new URL(next, "https://pagination.invalid").pathname;
      } catch {
        log("WARN", "Pagination stopped: Next link was not a valid URL", { firstPath });
        return null;
      }
    }
    if (!isApiPath(pathname)) {
      log("INFO", "Pagination stopped: Next link left the D2L API", {
        firstPath,
        // Log only the path, not the query string: a rejected server-relative
        // Next can carry a `d2lSessionVal=` token in its query.
        nextPath: pathname,
      });
      return null;
    }
    return next;
  }
  return withBookmark(firstPath, next);
}

/** Whether a Next path stays inside the D2L API namespace these endpoints page through. */
function isApiPath(pathname: string): boolean {
  return pathname.startsWith("/d2l/api/");
}
