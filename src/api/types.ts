/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import type { TokenData } from "../types/index.js";
import type { TokenManager } from "../auth/token-manager.js";
import type { RetryConfig } from "./retry.js";
import type { VersionCache } from "./version-cache.js";

// D2L API version information returned by /d2l/api/versions/
export interface ApiVersions {
  lp: string; // Learning Platform version (e.g., "1.56")
  le: string; // Learning Environment version (e.g., "1.91")
}

/** The version shape accepted from both discovery and the saved version cache. */
export function isApiVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,4}\.\d{1,4}$/.test(value);
}

// Cache TTL configuration in milliseconds
export interface CacheTTLs {
  enrollments: number; // ms - 1 hour (3_600_000) per user decision
  courseContent: number; // ms - 30 min (1_800_000)
  announcements: number; // ms - 5 min (300_000)
  grades: number; // ms - 2 min (120_000)
  assignments: number; // ms - 10 min (600_000)
  roster: number; // ms - 1 hour (3_600_000)
  profile: number; // ms - 1 hour (3_600_000)
  calendar: number; // ms - 10 min (600_000)
}

// Default TTL values per user decision
export const DEFAULT_CACHE_TTLS: CacheTTLs = {
  enrollments: 3_600_000, // 1 hour
  courseContent: 1_800_000, // 30 min
  announcements: 300_000, // 5 min
  grades: 120_000, // 2 min
  assignments: 600_000, // 10 min
  roster: 3_600_000, // 1 hour
  profile: 3_600_000, // 1 hour
  calendar: 600_000, // 10 min
};

// Token bucket rate limiter configuration
export interface RateLimitConfig {
  capacity: number; // max burst size (e.g., 10)
  refillRate: number; // tokens per second (e.g., 3)
}

// D2L API client constructor options
export interface D2LApiClientOptions {
  baseUrl: string;
  tokenManager: TokenManager; // from auth module
  rateLimitConfig?: RateLimitConfig;
  /** Requests allowed on the wire at once. Default 12. */
  maxConcurrent?: number;
  timeoutMs?: number; // default 30_000
  /** Called when auth is expired and retries are exhausted. Return true if re-auth succeeded. */
  onAuthExpired?: () => Promise<boolean>;
  /**
   * Overrides the generic "Session expired" message thrown when no
   * onAuthExpired is configured (or it fails to produce a usable token).
   * Set this for D2L_SESSION_COOKIE / D2L_ACCESS_TOKEN, where there is no
   * browser to relaunch and the fix is to paste a fresh credential instead.
   */
  authExpiredMessage?: string;
  /** Backoff for 429, 5xx, and network failures. See retry.ts for defaults. */
  retry?: RetryConfig;
  /**
   * Where discovered API versions are kept between runs (see version-cache.ts).
   * Left off, every client asks Brightspace for them, as before.
   */
  versionCache?: VersionCache;
}

// Re-export TokenData from shared types for convenience
export type { TokenData };

/** One GET for warmUp() to cache ahead of the first call: the path exactly as the tools pass it to get(), and their TTL. */
export interface WarmUpRead {
  path: string;
  ttl: number;
  /** Reads worth making once this one's answer is in, chosen from that answer. Dropped with it if this read fails. */
  then?: (data: unknown) => ReadonlyArray<WarmUpRead>;
}

export interface WarmUpOptions {
  /** Read only when a valid saved session already exists; see D2LApiClient.warmUp. */
  prefetch?: ReadonlyArray<WarmUpRead>;
}

/**
 * Counters read by get_server_info and whatever else wants a cheap sense of
 * what the client has been doing. Never carries a URL, username, or token —
 * every field is a count. statusClasses groups by the outcomes tools and
 * support threads actually ask about; "other" catches any status outside
 * that list (e.g. 400) rather than dropping it silently.
 */
export interface ClientStats {
  statusClasses: {
    "2xx": number;
    "401": number;
    "403": number;
    "404": number;
    "429": number;
    "5xx": number;
    other: number;
  };
  networkErrors: number;
  cacheHits: number;
  cacheMisses: number;
  coalescedJoins: number;
  tokenRefreshes: number;
}
