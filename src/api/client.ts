/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import type { D2LApiClientOptions, ApiVersions, TokenData, ClientStats, WarmUpOptions, WarmUpRead } from "./types.js";
import { TTLCache } from "./cache.js";
import { TokenBucket } from "./rate-limiter.js";
import { BackgroundJob, ConcurrencyLimiter } from "./concurrency.js";
import { viaBrightspacePool } from "./http-agent.js";
import { discoverVersions } from "./version-discovery.js";
import type { VersionCache } from "./version-cache.js";
import { ApiError, CredentialRejectedError, RateLimitError, NetworkError } from "./errors.js";
import {
  withRetry,
  isRetryableFailure,
  retryAfterMsFrom,
  parseRetryAfter,
  type RetryConfig,
} from "./retry.js";
import { log } from "../utils/logger.js";
import { AUTH_COMMAND } from "../utils/commands.js";
import { devActivity, httpOperation } from "../utils/dev-activity.js";

/**
 * True when a followed redirect ended on this Brightspace's sign-in page. A
 * web route asked with a dead cookie 302s there rather than serving the
 * expired-session stub, and fetch follows the redirect to an HTTP 200.
 */
function landedOnLogin(responseUrl: string, baseUrl: string): boolean {
  try {
    const url = new URL(responseUrl);
    return url.origin === new URL(baseUrl).origin && url.pathname.toLowerCase() === "/d2l/login";
  } catch {
    return false;
  }
}

/** An ordinary course HTML link to the login page is not an expired session. */
function isExpiredSessionRedirect(body: string, baseUrl: string): boolean {
  const expiredTarget = (target: string): boolean => {
    try {
      const url = new URL(target.replace(/&amp;/gi, "&").replace(/\\\//g, "/"), baseUrl);
      return url.origin === new URL(baseUrl).origin && url.pathname === "/d2l/login" &&
        url.searchParams.get("sessionExpired") === "1";
    } catch {
      return false;
    }
  };
  for (const script of body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const redirect = /(?:(?:window|document)\s*\.\s*)?location\s*(?:\.\s*(?:replace|assign)\s*\(\s*|(?:\.\s*href\s*)?=\s*)(["'])(.*?)\1/g;
    for (const match of script[1].matchAll(redirect)) {
      if (expiredTarget(match[2])) return true;
    }
  }
  for (const meta of body.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = new Map(
      [...meta[0].matchAll(/([\w-]+)\s*=\s*(["'])(.*?)\2/g)].map(match => [match[1].toLowerCase(), match[3]]),
    );
    if (attributes.get("http-equiv")?.toLowerCase() !== "refresh") continue;
    const target = attributes.get("content")?.match(/^\s*\d+(?:\.\d+)?\s*;\s*url\s*=\s*(.*?)\s*$/i)?.[1];
    if (target && expiredTarget(target)) return true;
  }
  return false;
}

/**
 * Stand-ins for the discovered LP and LE versions.
 *
 * lp(), le(), and leGlobal() are synchronous path builders called from about
 * forty places across the tools, but the versions they need come from a
 * network request. Emitting a placeholder and substituting it inside get()
 * and getRaw() keeps that request off the startup path without turning every
 * one of those call sites async, and it means a newly added tool cannot
 * forget to wait for discovery: the path it builds carries the requirement.
 *
 * Braces are used because D2L paths never contain them, so a substitution can
 * never collide with a real path segment.
 */
/**
 * An abort signal that fires after `ms` without progress. Each touch() restarts
 * the countdown, so a slow transfer that keeps moving is never cut off while a
 * stalled one still fails.
 */
function idleTimeout(ms: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => clearTimeout(timer);
  const touch = () => {
    clear();
    timer = setTimeout(
      () => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
      ms,
    );
  };
  touch();
  return { signal: controller.signal, touch, clear };
}

/** Restart the idle timer on every chunk of the body; stop it at the end. */
function touchOnProgress(response: Response, idle: ReturnType<typeof idleTimeout>): Response {
  if (!response.body) {
    idle.clear();
    return response;
  }
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        idle.touch();
        controller.enqueue(chunk);
      },
      flush() {
        idle.clear();
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Requests on the wire at once. Brightspace is a shared service, so this stays
 * modest. **Why 12:** measured on 2026-12-07 against a real 13-course account
 * (median of 5, fresh runtime, all 200s), 8 to 12 cut `get_assignments` from
 * 2.6 s to 1.7 s and `get_course_content` from 0.95 s to 0.62 s, because a
 * 13-course fan-out no longer waits in a second wave. 16 was no faster.
 */
const MAX_IN_FLIGHT = 12;

/** Settles with `promise`, or rejects with the signal's reason the moment it aborts. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** How long every request waits after a 429 that named no Retry-After. */
const DEFAULT_RATE_LIMIT_PAUSE_MS = 1000;

/** How long a request waits for the saved API versions before it asks Brightspace instead. */
const VERSION_CACHE_LOAD_TIMEOUT_MS = 250;
const LP_VERSION = "{lp}";
const LE_VERSION = "{le}";

/**
 * D2L API client with authentication, caching, rate limiting, and version discovery.
 *
 * Key features:
 * - Auto-discovers LP/LE versions from /d2l/api/versions/ on the first request
 * - Supports both Bearer tokens and cookie-based auth (auto-detected via "cookie:" prefix)
 * - Client-side rate limiting using token bucket algorithm
 * - In-memory response caching (each caller passes its TTL to get())
 * - 401 recovery: refresh the token before requesting browser authentication
 * - HTTPS-only enforcement
 * - Browser-like User-Agent for requests
 * - Raw response passthrough (no transformation)
 */
export class D2LApiClient {
  private readonly baseUrl: string;
  private readonly tokenManager: D2LApiClientOptions["tokenManager"];
  private readonly cache: TTLCache;
  private readonly rateLimiter: TokenBucket;
  /** At most this many requests are on the wire at once, whoever asked. */
  private readonly slots: ConcurrencyLimiter;
  /** After a 429, no request starts before this time (epoch ms). */
  private pausedUntil = 0;
  private readonly timeoutMs: number;
  private readonly onAuthExpired?: () => Promise<boolean>;
  private readonly authExpiredMessage?: string;
  private readonly retryConfig: RetryConfig;
  private readonly versionCache?: VersionCache;
  private versions: ApiVersions | null = null;
  /** True while `versions` came from the saved file rather than from Brightspace. */
  private versionsFromDisk = false;
  /** Set when Brightspace refused saved versions: this client never reads the file again. */
  private savedVersionsRefused = false;
  private readonly versionWrites = new Set<Promise<void>>();
  /** Single in-flight discovery, so concurrent first requests share one fetch. */
  private versionsInFlight: Promise<ApiVersions> | null = null;
  /**
   * GETs keyed by the unresolved template path + query (the same string
   * get() caches under), so a second caller asking for the same resource
   * while the first is still in flight joins that promise instead of
   * issuing its own request. Claude Desktop fans out tool calls in
   * parallel and our tools fan out per course, so identical paths are
   * often requested within milliseconds of each other. A session change
   * clears this map along with the response cache.
   *
   * Adapted from JhostinAleck/brightspace-mcp (MIT) — RequestCoalescer.ts.
   */
  private readonly pendingGets = new Map<string, Promise<unknown>>();
  /** Warm-up reads still on their way, keyed by the same path get() caches under. Each promise always resolves. */
  private readonly prefetching = new Map<string, Promise<void>>();
  /**
   * The follow-up warm-up reads (each course's grades and announcements) wait
   * behind every read a caller needs. A caller that asks for one while it is
   * still queued raises it (see get()), so a read someone waits on never sits
   * behind reads nobody has asked for.
   */
  private readonly prefetchJobs = new Map<string, BackgroundJob>();
  /**
   * Bumped by clearCache(). A GET remembers the value it started under and
   * stores its result only if it is unchanged, so a read begun with the old
   * session cannot refill a cache that was cleared (sign-out) while it was in
   * flight.
   */
  private cacheGeneration = 0;
  private readonly statsData: ClientStats = {
    statusClasses: { "2xx": 0, "401": 0, "403": 0, "404": 0, "429": 0, "5xx": 0, other: 0 },
    networkErrors: 0,
    cacheHits: 0,
    cacheMisses: 0,
    coalescedJoins: 0,
    tokenRefreshes: 0,
  };

  constructor(options: D2LApiClientOptions) {
    // HTTPS-only enforcement, on a parsed URL rather than a string prefix so
    // a malformed base cannot slip through as "not http".
    let parsedBase: URL;
    try {
      parsedBase = new URL(options.baseUrl);
    } catch {
      throw new Error(`Invalid D2L base URL: ${options.baseUrl}`);
    }
    if (parsedBase.protocol !== "https:") {
      throw new Error(
        "HTTPS is required for D2L API client. HTTP URLs are not allowed for security reasons.",
      );
    }

    // Strip trailing slash from baseUrl
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.tokenManager = options.tokenManager;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.onAuthExpired = options.onAuthExpired;
    this.authExpiredMessage = options.authExpiredMessage;
    this.retryConfig = options.retry ?? {};
    this.versionCache = options.versionCache;

    // Initialize cache and rate limiter
    this.cache = new TTLCache();
    // The in-flight cap is what keeps a burst polite: a tool may start every
    // request of a per-course fan-out at once and only MAX_IN_FLIGHT are on
    // the wire at a time. The bucket is a wide backstop for long jobs (a
    // course download), not the pacing of a normal call. It used to be 20
    // tokens at 8/s, which made the 82 requests of get_upcoming_due_dates wait
    // 7.9 s although each took about 90 ms. A 429 pauses every request for its
    // Retry-After (see throttled).
    const rateLimitConfig = options.rateLimitConfig ?? {
      capacity: 100,
      refillRate: 40,
    };
    this.rateLimiter = new TokenBucket(
      rateLimitConfig.capacity,
      rateLimitConfig.refillRate,
    );
    this.slots = new ConcurrencyLimiter(options.maxConcurrent ?? MAX_IN_FLIGHT);

    log("DEBUG", `D2LApiClient initialized for ${this.baseUrl}`);
  }

  /**
   * Discover the API versions, joining a discovery already in flight.
   *
   * Called from get() and getRaw() rather than at startup, so the server
   * answers tools/list without touching the network and a user who never
   * calls a tool never pays for a request. Nothing needs to call this
   * directly.
   */
  async ensureVersions(): Promise<ApiVersions> {
    if (this.versions) return this.versions;

    if (!this.versionsInFlight) {
      // The latch is released by the flow that owns it, as it settles, so a
      // failed discovery is never replayed: the request after a network blip
      // starts a fresh fetch instead of inheriting the stale rejection.
      const flow = this.findVersions()
        .then(versions => {
          this.versions = versions;
          log("INFO", `D2L API versions discovered: LP ${versions.lp}, LE ${versions.le}`);
          return versions;
        })
        .finally(() => {
          if (this.versionsInFlight === flow) this.versionsInFlight = null;
        });
      this.versionsInFlight = flow;
    }

    return this.versionsInFlight;
  }

  /**
   * The versions from a still-fresh saved answer for this host, else from
   * Brightspace (and then saved). A saved answer that is old, for another host
   * or unreadable is ignored, so this only ever skips the request and never
   * stands in for a failed one.
   */
  private async findVersions(): Promise<ApiVersions> {
    // After a refusal the file is distrusted even before its delete lands.
    const saved = this.savedVersionsRefused ? undefined : await this.loadSavedVersions();
    if (saved) {
      this.versionsFromDisk = true;
      return saved;
    }
    const found = await discoverVersions(this.baseUrl, this.timeoutMs);
    this.saveVersions(found);
    return found;
  }

  /**
   * The saved answer, or undefined. Waits at most VERSION_CACHE_LOAD_TIMEOUT_MS:
   * a disk that is slow or hung costs a quarter of a second, not the request.
   */
  private async loadSavedVersions(): Promise<ApiVersions | undefined> {
    const cache = this.versionCache;
    if (!cache) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>(resolve => {
      timer = setTimeout(() => {
        log("DEBUG", "Reading the saved API versions took too long; asking Brightspace");
        resolve(undefined);
      }, VERSION_CACHE_LOAD_TIMEOUT_MS);
      timer.unref();
    });
    try {
      return await Promise.race([cache.load().catch(() => undefined), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Write the versions off the request's path. Never rejects; see `versionCacheSettled`. */
  private saveVersions(found: ApiVersions): void {
    // A save waits for a delete already started, so the late delete cannot remove the new file.
    const cache = this.versionCache;
    if (!cache) return;
    const earlier = [...this.versionWrites];
    this.trackVersionWrite(Promise.all(earlier).then(() => cache.save(found)));
  }

  private trackVersionWrite(write: Promise<void> | undefined): void {
    if (!write) return;
    const tracked: Promise<void> = write.catch(() => {}).finally(() => {
      this.versionWrites.delete(tracked);
    });
    this.versionWrites.add(tracked);
  }

  /** Resolves once every write or delete of the saved versions that has started is done. */
  async versionCacheSettled(): Promise<void> {
    await Promise.all([...this.versionWrites]);
  }

  /**
   * Brightspace refused a request built from versions that came off the disk,
   * and the refusal looks like a version problem (404, or a "version" message
   * on 400 and 501). Forget them, in memory and on disk, so the next request
   * discovers again. Versions discovered by this process are trusted: a 404 on
   * those is far more likely a missing course item, so this happens at most
   * once per start and a run of ordinary 404s costs nothing.
   */
  private suspectSavedVersions(status: number, path: string, body: string): void {
    if (!this.versionsFromDisk || !this.versions) return;
    const versioned = path.includes(`/lp/${this.versions.lp}/`) || path.includes(`/le/${this.versions.le}/`);
    if (!versioned) return;
    if (status !== 404 && !((status === 400 || status === 501) && /version/i.test(body))) return;
    log("INFO", `Brightspace refused a request made with the saved API versions (${status}); discovering them again`);
    this.versionsFromDisk = false;
    this.savedVersionsRefused = true;
    this.versions = null;
    this.trackVersionWrite(this.versionCache?.clear());
  }

  /**
   * Start version discovery, and the connection it opens, without waiting for
   * it. A long-running server calls this once it is listening, so a tool call
   * that comes seconds later finds the versions and a warm connection instead
   * of paying about 150 ms for them first.
   *
   * `/d2l/api/versions/` is public, so discovery never signs in and never
   * reads a token. A failure is only logged, because the request that needs
   * the versions asks again and reports its own error.
   *
   * `prefetch` lists GETs worth having in the cache before anyone asks (the
   * course list that every course-wide tool starts with). They run only when
   * a saved session is already valid (TokenManager.peekToken, a read with no
   * side effect), so a server with no session does nothing here and the
   * sign-in still waits for a tool call. Each is one request with the token
   * as it is: a refusal (401) or any failure is dropped, never retried through
   * the sign-in path. A result is cached under the caller's TTL, from the
   * moment it arrived, exactly as if a tool had asked then. A read may name
   * follow-up reads chosen from its answer (`then`): they are made the same
   * way, behind the same in-flight cap, and a tool asking for one of them
   * while it is on its way waits for it.
   */
  warmUp(options: WarmUpOptions = {}): void {
    this.ensureVersions().catch((error) => {
      log("DEBUG", "Warm-up could not discover API versions; the first request will try again", error);
    });
    if (!options.prefetch?.length) return;
    // Read once and shared. Nothing below does anything when no valid saved
    // session exists, and none of it can reach the sign-in path.
    const session = this.tokenManager.peekToken?.() ?? Promise.resolve(null);
    for (const read of options.prefetch) this.prefetchWithSavedSession(read, session);
  }

  /**
   * One prefetched read, then the reads its answer asks for (`then`). Each
   * registers in `prefetching` the moment it is chosen, in the same tick its
   * parent finishes, so a tool that was waiting on the parent finds them.
   */
  private prefetchWithSavedSession(read: WarmUpRead, session: Promise<TokenData | null>, followUp = false): void {
    const { path, ttl, then } = read;
    if (this.prefetching.has(path)) return;
    const generation = this.cacheGeneration;
    const job = followUp ? new BackgroundJob() : undefined;
    if (job) this.prefetchJobs.set(path, job);
    const flow: Promise<void> = (async () => {
      const token = await session;
      if (!token) {
        log("DEBUG", "Warm-up found no valid saved session; nothing to prefetch");
        return;
      }
      const resolved = await this.resolvePath(path);
      const data = await this.retrying(() => this.throttled(() => this.makeRequest<unknown>(resolved, token), undefined, job));
      if (generation !== this.cacheGeneration) return;
      this.cache.set(path, data, ttl);
      for (const next of then?.(data) ?? []) this.prefetchWithSavedSession(next, session, true);
    })().catch((error) => {
      log("DEBUG", "Warm-up could not prefetch a read; the first request will make it", error);
    }).finally(() => {
      if (this.prefetching.get(path) === flow) {
        this.prefetching.delete(path);
        this.prefetchJobs.delete(path);
      }
    });
    this.prefetching.set(path, flow);
  }

  /**
   * Discover API versions eagerly. Idempotent, and no longer required:
   * requests discover on demand. Kept for callers that want the network
   * failure up front rather than on the first tool call.
   */
  async initialize(): Promise<void> {
    await this.ensureVersions();
  }

  /** The configured Brightspace origin (scheme, host and port), e.g. `https://purdue.brightspace.com`. */
  get origin(): string {
    return new URL(this.baseUrl).origin;
  }

  /**
   * Get discovered API versions.
   * @throws Error if no request has discovered them yet
   */
  get apiVersions(): ApiVersions {
    if (!this.versions) {
      throw new Error(
        "API versions have not been discovered yet. They are fetched on the first request.",
      );
    }
    return this.versions;
  }

  /**
   * Substitute the discovered versions into a path built by lp(), le(), or
   * leGlobal(), discovering them first if no request has yet.
   *
   * A path that carries no placeholder is returned untouched and costs
   * nothing: a bookmark page whose URL came back fully resolved from D2L
   * does not trigger a discovery of its own.
   */
  private async resolvePath(path: string): Promise<string> {
    if (!path.includes(LP_VERSION) && !path.includes(LE_VERSION)) return path;
    const { lp, le } = await this.ensureVersions();
    return path.split(LP_VERSION).join(lp).split(LE_VERSION).join(le);
  }

  /**
   * Make a GET request to the D2L API.
   *
   * @param path - API path (e.g., "/d2l/api/lp/1.56/users/whoami")
   * @param options - Request options (ttl for caching)
   * @returns Parsed JSON response (raw, no transformation)
   * @throws ApiError on HTTP errors (401, 403, 429, etc.)
   * @throws NetworkError on network/fetch failures
   */
  async get<T>(path: string, options?: { ttl?: number; signal?: AbortSignal }): Promise<T> {
    // Checked before the path is resolved, and keyed by the path as the caller
    // wrote it, so a cached read needs neither version discovery nor a token.
    //
    // The entry has to be younger than this caller's own TTL, not merely
    // still alive. One path can be written under two TTLs: the discussion
    // forum list is thirty minutes of course content to get_discussions and
    // ten minutes of due dates to get_upcoming_due_dates. Trusting the
    // surviving entry served the longer caller's staleness to the shorter one.
    if (options?.ttl) {
      // A warm-up read of this same path that is still on its way: wait for it
      // rather than send a second request. It never rejects; when it came to
      // nothing the cache stays empty and this read takes the normal path.
      const warming = this.prefetching.get(path);
      if (warming) {
        this.prefetchJobs.get(path)?.raise();
        await abortable(warming, options.signal);
      }
    }

    // Another process can sign out or switch accounts while the first GET
    // is still in flight, before there is anything in the response cache.
    let pending = options?.signal ? undefined : this.pendingGets.get(path);
    if (pending || (options?.ttl && this.cache.size > 0)) {
      const generation = this.cacheGeneration;
      if (await this.tokenManager.sessionChanged?.()) this.clearCache();
      // Keep a same-session GET even if it finished during the check. A
      // concurrent clear invalidates it even if another caller saw the change.
      if (!options?.signal && (!pending || generation !== this.cacheGeneration)) {
        pending = this.pendingGets.get(path);
      }
    }

    if (options?.ttl) {
      const age = this.cache.ageOf(path);
      if (age !== undefined && age <= options.ttl) {
        log("DEBUG", `Cache hit: ${path}`);
        this.statsData.cacheHits++;
        return this.cache.get(path) as T;
      }
      this.statsData.cacheMisses++;
    }

    // Join an identical GET already in flight rather than issuing a second
    // one. Keyed on the same unresolved path the cache above uses, so the
    // join happens before version discovery or a token is even touched.
    // A caller with a signal is never joined to another's request (its abort
    // must end only its own) and never joined by one.
    if (pending) {
      this.statsData.coalescedJoins++;
      log("DEBUG", `Coalescing GET onto an in-flight request: ${path}`);
      return pending as Promise<T>;
    }

    const generation = this.cacheGeneration;
    const inFlight = (async (): Promise<T> => {
      const resolved = await this.resolvePath(path);
      const data = await this.withAuthentication(resolved, token => this.makeRequest<T>(resolved, token, options?.signal), options?.signal);

      if (options?.ttl && generation === this.cacheGeneration) {
        this.cache.set(path, data, options.ttl);
        log("DEBUG", `Cached response for ${path} (TTL: ${options.ttl}ms)`);
      }

      return data;
    })().finally(() => {
      if (this.pendingGets.get(path) === inFlight) this.pendingGets.delete(path);
    });
    if (!options?.signal) this.pendingGets.set(path, inFlight);
    return inFlight;
  }

  /**
   * Make a GET request to the D2L API and return raw Response object.
   * Used for binary file downloads where JSON parsing is not desired.
   * Does NOT cache responses (file downloads shouldn't be cached).
   *
   * @param path - API path (e.g., "/d2l/api/le/1.91/123456/content/topics/789/file")
   * @returns Raw Response object for binary data extraction
   * @throws ApiError on HTTP errors (401, 403, 429, etc.)
   * @throws NetworkError on network/fetch failures
   */
  async getRaw(path: string, options?: { signal?: AbortSignal }): Promise<Response> {
    options?.signal?.throwIfAborted();
    const resolved = await this.resolvePath(path);
    return this.withAuthentication(resolved, token => this.makeRawRequest(resolved, token, options?.signal), options?.signal);
  }

  /**
   * Fetch a Brightspace web page (not an API route) as the signed-in user.
   * Pages check the session cookie and ignore a Bearer token, so this sends
   * the stored cookie. Returns null when no cookie is stored or the page
   * answers with the login redirect: it never starts a login, since a page
   * read by a read-only tool is not worth an MFA prompt.
   */
  async getPage(path: string): Promise<string | null> {
    const response = await this.getPageRaw(path);
    return response ? await response.text() : null;
  }

  /**
   * Like getPage, but returns the response itself so a binary body (a course
   * file reached through a quickLink or /content/enforced path) is not decoded
   * as text. Only an explicit download may request one sign-in attempt.
   * A configured API token without a cookie cannot serve a web page.
   */
  async getPageRaw(path: string, options?: { authenticate?: boolean }): Promise<Response | null> {
    // The cookie belongs to this Brightspace alone. A path that would make
    // `${baseUrl}${path}` name another host (`@evil.example/`, `.evil.example/`,
    // `//evil.example/`) is refused before the cookie is ever read.
    if (!this.isSameOriginPath(path)) {
      log("WARN", "getPageRaw refused a path outside the Brightspace origin");
      return null;
    }
    const token = await this.tokenManager.getToken();
    if (token && !token.cookieHeader) return null;
    if (token) {
      const response = await this.fetchPageWithCookie(path, token);
      if (response) return response;
    }
    if (!options?.authenticate || !this.onAuthExpired) return null;
    const fresh = await this.tryAutoReauth(path, token?.accessToken);
    return this.fetchPageWithCookie(path, fresh);
  }

  private async fetchPageWithCookie(path: string, token: TokenData): Promise<Response | null> {
    if (!token.cookieHeader) return null;
    const cookieToken: TokenData = { ...token, accessToken: `cookie:${token.cookieHeader}` };
    try {
      return await this.retrying(() => this.throttled(() => this.makeRawRequest(path, cookieToken)));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }
  }

  /** True when `path` is a root-relative path that keeps a request on the configured origin. */
  private isSameOriginPath(path: string): boolean {
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return false;
    try {
      const target = new URL(`${this.baseUrl}${path}`);
      return target.origin === this.origin && !target.username && !target.password;
    } catch {
      return false;
    }
  }

  /** One HTTP refresh and at most one browser login per caller. */
  private async withAuthentication<T>(path: string, request: (token: TokenData) => Promise<T>, signal?: AbortSignal): Promise<T> {
    let token = await this.tokenManager.getToken();
    let authenticated = false;
    if (!token) {
      token = await this.tryAutoReauth(path);
      authenticated = true;
    }
    const send = (current: TokenData) => this.retrying(() => this.throttled(() => request(current), signal), signal);
    try {
      return await send(token);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw error;
      if (authenticated) throw error;
    }

    // A rejected JWT does not prove its underlying cookie is expired. Read a
    // token written by another process or mint over HTTP before opening login.
    // TokenRefreshError propagates here, so a temporary outage never starts MFA.
    // One 401-recovery cascade counts as one refresh even when it takes both a
    // mint attempt and a browser login to land a token the server accepts --
    // `refreshed` tracks whether this cascade has already been counted so the
    // fallback to tryAutoReauth below doesn't count it a second time.
    const fresh = await this.tokenManager.getToken(token.accessToken);
    let refreshed = false;
    if (fresh && fresh.accessToken !== token.accessToken) {
      this.statsData.tokenRefreshes++;
      refreshed = true;
      try {
        return await send(fresh);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) throw error;
      }
    }

    const loggedIn = await this.tryAutoReauth(path, fresh?.accessToken ?? token.accessToken);
    if (!refreshed) this.statsData.tokenRefreshes++;
    return send(loggedIn);
  }

  /** Buckets one observed HTTP status into statsData.statusClasses. */
  private recordStatus(status: number, path: string): void {
    devActivity("http_response", { status, operation: httpOperation(path) });
    const classes = this.statsData.statusClasses;
    if (status >= 200 && status < 300) classes["2xx"]++;
    else if (status === 401) classes["401"]++;
    else if (status === 403) classes["403"]++;
    else if (status === 404) classes["404"]++;
    else if (status === 429) classes["429"]++;
    else if (status >= 500) classes["5xx"]++;
    else classes.other++;
  }

  /**
   * One rate limiter token and one in-flight slot per attempt. A 429 pauses
   * every request that has not started yet, so a burst that met the limit
   * backs off together instead of each request finding out for itself. A
   * caller whose `signal` aborts stops waiting for the slot or the pause at
   * once, and never takes a slot.
   */
  private async throttled<T>(fn: () => Promise<T>, signal?: AbortSignal, background?: BackgroundJob): Promise<T> {
    signal?.throwIfAborted();
    await this.rateLimiter.consume();
    return this.slots.run(async () => {
      // Checked once a slot is held, so a request that queued before a 429
      // still sees the pause that 429 set.
      await this.waitOutRateLimit(signal);
      try {
        return await fn();
      } catch (error) {
        if (error instanceof RateLimitError) this.pauseAfterRateLimit(error);
        throw error;
      }
    }, signal, background);
  }

  private pauseAfterRateLimit(error: RateLimitError): void {
    const requested = retryAfterMsFrom(error) ?? DEFAULT_RATE_LIMIT_PAUSE_MS;
    // A Retry-After the retry layer will not wait out is surfaced to the
    // caller at once; holding every other request for it would only stall them.
    if (requested > (this.retryConfig.maxRetryAfterMs ?? 30_000)) return;
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + requested);
  }

  /**
   * Wait until no 429 pause is in force. The pause is read again after every
   * sleep, because a 429 that lands while this request waits can extend it.
   */
  private async waitOutRateLimit(signal?: AbortSignal): Promise<void> {
    const sleep = this.retryConfig.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    for (let until = this.pausedUntil; until > Date.now();) {
      signal?.throwIfAborted();
      await abortable(sleep(until - Date.now()), signal);
      // Only a pause that was extended while this slept is waited on again.
      if (this.pausedUntil <= until) return;
      until = this.pausedUntil;
    }
  }

  /** Retry 429, 5xx, and network failures. A 401 is never retried here. */
  private retrying<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
      return withRetry(fn, { ...this.retryConfig, shouldRetry: isRetryableFailure, retryAfterMs: retryAfterMsFrom });
    }
    // A caller that has given up gets no further attempt and does not sit out a backoff.
    const sleep = this.retryConfig.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    return withRetry(() => {
      signal.throwIfAborted();
      return fn();
    }, {
      ...this.retryConfig,
      sleep: ms => new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        sleep(ms).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
      }),
      shouldRetry: isRetryableFailure,
      retryAfterMs: retryAfterMsFrom,
    });
  }

  /**
   * Attempt auto-reauthentication via the onAuthExpired callback.
   * If successful, returns the fresh token. Otherwise throws 401 ApiError.
   */
  private async tryAutoReauth(path: string, rejectedAccessToken?: string): Promise<TokenData> {
    devActivity("auth_required");
    if (this.onAuthExpired) {
      log("INFO", "Attempting auto-reauthentication...");
      const success = await this.onAuthExpired();
      if (success) {
        const freshToken = await this.tokenManager.getToken(rejectedAccessToken);
        if (freshToken) {
          log("INFO", "Auto-reauthentication succeeded, retrying request");
          return freshToken;
        }
      }
      log("WARN", "Auto-reauthentication did not produce a valid token");
    }
    if (this.authExpiredMessage) throw new CredentialRejectedError(path, this.authExpiredMessage);
    throw new ApiError(401, path, `Session expired. Please re-authenticate via ${AUTH_COMMAND}.`);
  }

  /**
   * Make one HTTP request. Authentication recovery is shared with raw downloads.
   */
  private async makeRequest<T>(
    path: string,
    token: TokenData,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers = this.buildAuthHeaders(token);

    try {
      log("DEBUG", `Requesting GET ${path}`);

      const response = await fetch(url, {
        method: "GET",
        headers,
        ...viaBrightspacePool(),
        signal: signal ? AbortSignal.any([AbortSignal.timeout(this.timeoutMs), signal]) : AbortSignal.timeout(this.timeoutMs),
      });
      this.recordStatus(response.status, path);

      // Preserve cookie material: a 401 only rejects this access token.
      if (response.status === 401) {
        throw new ApiError(401, path, "Brightspace rejected the access token.");
      }

      // Handle 429 rate limiting
      if (response.status === 429) {
        throw new RateLimitError(path, parseRetryAfter(response.headers.get("Retry-After")));
      }

      // Handle 403 (common for past-semester courses)
      if (response.status === 403) {
        const responseText = await response.text();
        throw new ApiError(403, path, responseText);
      }

      // Handle other non-OK responses
      if (!response.ok) {
        const responseText = await response.text();
        this.suspectSavedVersions(response.status, path, responseText);
        throw new ApiError(response.status, path, responseText);
      }

      // Parse and cache response. The body is read as text first because a
      // dead session does not answer 401: it answers HTTP 200 carrying an HTML
      // stub that redirects to /d2l/login?sessionExpired=1. Cookie-authenticated
      // requests take that path, so the marker, not the status, is the signal.
      const responseBody = await response.text();

      let data: T;
      try {
        data = JSON.parse(responseBody) as T;
      } catch {
        // Only now consider the stub: a real payload that merely mentions the
        // marker still parses, so it can never be misread as a dead session.
        if (isExpiredSessionRedirect(responseBody, this.baseUrl)) {
          log("DEBUG", "Response carried the session-expired stub, treating it as a 401");
          throw new ApiError(
            401,
            path,
            `Session expired. Please re-authenticate via ${AUTH_COMMAND}.`,
          );
        }
        throw new ApiError(
          response.status,
          path,
          `Expected JSON from ${path} but the body did not parse`,
        );
      }

      return data;
    } catch (error) {
      // Re-throw our own errors
      if (
        error instanceof ApiError ||
        error instanceof RateLimitError ||
        error instanceof NetworkError
      ) {
        throw error;
      }

      // Wrap network/fetch errors
      this.statsData.networkErrors++;
      const message = error instanceof Error ? error.message : String(error);
      throw new NetworkError(
        `Request to ${path} failed: ${message}`,
        error instanceof Error ? error : undefined,
      );
    }
  }

  /**
   * Make one HTTP request for raw binary data.
   */
  private async makeRawRequest(
    path: string,
    token: TokenData,
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = `${this.baseUrl}${path}`;
    const headers = this.buildAuthHeaders(token);
    // A file can take far longer than timeoutMs to arrive. Time out on a
    // stall rather than on total duration, for the headers and the body alike.
    const idle = idleTimeout(this.timeoutMs);

    try {
      log("DEBUG", `Requesting GET ${path} (raw)`);

      const response = await fetch(url, {
        method: "GET",
        headers,
        ...viaBrightspacePool(),
        signal: signal ? AbortSignal.any([idle.signal, signal]) : idle.signal,
      });
      this.recordStatus(response.status, path);

      // Preserve cookie material for the shared HTTP refresh path.
      if (response.status === 401) {
        throw new ApiError(401, path, "Brightspace rejected the access token.");
      }

      // Handle 429 rate limiting
      if (response.status === 429) {
        throw new RateLimitError(path, parseRetryAfter(response.headers.get("Retry-After")));
      }

      // Handle 403 (common for past-semester courses or no access)
      if (response.status === 403) {
        const responseText = await response.text();
        throw new ApiError(403, path, responseText);
      }

      // Handle 404 (file not found)
      if (response.status === 404) {
        this.suspectSavedVersions(404, path, "");
        throw new ApiError(404, path, "File not found");
      }

      // Handle other non-OK responses
      if (!response.ok) {
        const responseText = await response.text();
        throw new ApiError(response.status, path, responseText);
      }

      // A dead session answers a file request the same way it answers a
      // JSON one: HTTP 200 carrying an HTML stub that redirects to the
      // login page. Left alone, that stub would be saved to disk under the
      // file's own name. Only HTML is inspected, so real downloads are
      // never buffered here.
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.startsWith("text/html")) {
        const body = await response.text();
        if (isExpiredSessionRedirect(body, this.baseUrl) || landedOnLogin(response.url, this.baseUrl)) {
          log("DEBUG", "File download answered with the sign-in page, treating it as a 401");
          throw new ApiError(
            401,
            path,
            `Session expired. Please re-authenticate via ${AUTH_COMMAND}.`,
          );
        }
        // A legitimate HTML page: hand back an equivalent response with the
        // body we already consumed.
        idle.clear();
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }

      // Return raw response for caller to process
      return touchOnProgress(response, idle);
    } catch (error) {
      idle.clear();
      // Re-throw our own errors
      if (
        error instanceof ApiError ||
        error instanceof RateLimitError ||
        error instanceof NetworkError
      ) {
        throw error;
      }

      // Wrap network/fetch errors
      this.statsData.networkErrors++;
      const message = error instanceof Error ? error.message : String(error);
      throw new NetworkError(
        `Request to ${path} failed: ${message}`,
        error instanceof Error ? error : undefined,
      );
    }
  }

  /**
   * Build authentication headers for a request.
   * Supports both Bearer tokens and cookie-based auth.
   */
  private buildAuthHeaders(token: TokenData): Record<string, string> {
    const headers: Record<string, string> = {
      "User-Agent":
        "BrightspaceMCP/1.0 (Rohan Muppa; github.com/rohanmuppa/brightspace-mcp-server)",
    };

    // Auto-detect cookie vs Bearer auth based on "cookie:" prefix
    if (token.accessToken.startsWith("cookie:")) {
      // Cookie-based auth: strip prefix and set Cookie header
      headers["Cookie"] = token.accessToken.substring(7);
      log("DEBUG", "Using cookie-based authentication");
    } else {
      // Bearer token auth
      headers["Authorization"] = `Bearer ${token.accessToken}`;
      log("DEBUG", "Using Bearer token authentication");
    }

    return headers;
  }

  /**
   * Build path for LP (Learning Platform) API endpoints.
   *
   * The version is left as a placeholder and substituted by get() or getRaw()
   * once it has been discovered. See LP_VERSION above.
   *
   * @param path - Path within LP API (e.g., "/users/whoami")
   * @returns Versioned path template (e.g., "/d2l/api/lp/{lp}/users/whoami")
   */
  lp(path: string): string {
    return `/d2l/api/lp/${LP_VERSION}${path}`;
  }

  /**
   * Build path for LE (Learning Environment) API endpoints with orgUnitId.
   * @param orgUnitId - Organizational unit ID (course ID)
   * @param path - Path within LE API (e.g., "/content/root/")
   * @returns Versioned path template (e.g., "/d2l/api/le/{le}/123456/content/root/")
   */
  le(orgUnitId: number, path: string): string {
    return `/d2l/api/le/${LE_VERSION}/${orgUnitId}${path}`;
  }

  /**
   * Build path for global LE (Learning Environment) API endpoints without orgUnitId.
   * @param path - Path within LE API (e.g., "/enrollments/myenrollments/")
   * @returns Versioned path template (e.g., "/d2l/api/le/{le}/enrollments/myenrollments/")
   */
  leGlobal(path: string): string {
    return `/d2l/api/le/${LE_VERSION}${path}`;
  }

  /**
   * Clear all cached responses, and stop later callers joining GETs already
   * in flight (they began under the session being discarded; those callers
   * still get their own answer, but it is not remembered).
   */
  clearCache(): void {
    this.cacheGeneration++;
    this.pendingGets.clear();
    this.cache.clear();
    log("DEBUG", "Cache cleared");
  }

  /**
   * Get current cache size (number of cached entries).
   */
  get cacheSize(): number {
    return this.cache.size;
  }

  /**
   * Read-only snapshot of this client's lightweight request counters. A
   * fresh object every call, so a caller holding onto it never sees later
   * updates and can't mutate the client's own counts. Never carries a URL,
   * username, or token.
   */
  stats(): ClientStats {
    return {
      statusClasses: { ...this.statsData.statusClasses },
      networkErrors: this.statsData.networkErrors,
      cacheHits: this.statsData.cacheHits,
      cacheMisses: this.statsData.cacheMisses,
      coalescedJoins: this.statsData.coalescedJoins,
      tokenRefreshes: this.statsData.tokenRefreshes,
    };
  }
}
