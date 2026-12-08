/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { DEFAULT_CACHE_TTLS } from "../../src/api/types.js";
import { courseNewsPath, enrollmentsToPrefetch, myEnrollmentsPath } from "../../src/api/enrollments.js";
import { TokenManager } from "../../src/auth/token-manager.js";
import type { TokenData } from "../../src/types/index.js";

/**
 * Warm-up reads the course list ahead of the first call, and only when a valid
 * saved session already exists. It must never be the thing that starts a
 * sign-in: a sign-in pushes an approval to the student's phone.
 */

const BASE_URL = "https://purdue.brightspace.com";
const VERSIONS_URL = `${BASE_URL}/d2l/api/versions/`;
const ENROLLMENTS_URL = `${BASE_URL}/d2l/api/lp/1.56/enrollments/myenrollments/?orgUnitTypeId=3&isActive=true`;
const ENROLLMENTS = { Items: [{ OrgUnit: { Id: 7, Name: "Course", Code: "C" } }], PagingInfo: { HasMoreItems: false } };

const token = (): TokenData => ({
  accessToken: "saved-token-12345678",
  capturedAt: Date.now(),
  expiresAt: Date.now() + 3_600_000,
  source: "browser",
});

const versionsResponse = () => ({
  ok: true,
  status: 200,
  json: async () => [
    { ProductCode: "lp", LatestVersion: "1.56" },
    { ProductCode: "le", LatestVersion: "1.91" },
  ],
});

const jsonResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: new Headers({ "content-type": "application/json" }),
  text: async () => JSON.stringify(body),
});

const statusResponse = (status: number) => ({
  ok: false,
  status,
  headers: new Headers(),
  text: async () => "",
});

interface FakeTokenManager {
  peekToken: ReturnType<typeof vi.fn>;
  getToken: ReturnType<typeof vi.fn>;
  sessionChanged: ReturnType<typeof vi.fn>;
}

function tokenManager(saved: TokenData | null): FakeTokenManager {
  return {
    peekToken: vi.fn(async () => saved),
    getToken: vi.fn(async () => saved),
    sessionChanged: vi.fn(async () => false),
  };
}

describe("warm-up prefetch", () => {
  let enrollmentFetches: number;
  let respond: (url: string) => Promise<unknown>;
  let originalFetch: typeof global.fetch;

  const makeClient = (manager: FakeTokenManager, onAuthExpired?: () => Promise<boolean>) =>
    new D2LApiClient({
      baseUrl: BASE_URL,
      tokenManager: manager as unknown as TokenManager,
      onAuthExpired,
      retry: { maxAttempts: 1 },
    });

  /** The course-list read alone: the tests below are about that one request. The follow-up grade reads have their own tests at the end. */
  const prefetch = (client: D2LApiClient) => enrollmentsToPrefetch(client, { activeOnly: true }).map(({ then: _then, ...read }) => read);

  /** Let every warm-up promise settle. */
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  beforeEach(() => {
    enrollmentFetches = 0;
    respond = async (url) => {
      if (url === VERSIONS_URL) return versionsResponse();
      if (url === ENROLLMENTS_URL) {
        enrollmentFetches++;
        return jsonResponse(ENROLLMENTS);
      }
      return jsonResponse({});
    };
    originalFetch = global.fetch;
    global.fetch = vi.fn(async (url: string) => respond(url)) as unknown as typeof global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("answers the first course-list read from the warm-up's read when a valid session is saved", async () => {
    const client = makeClient(tokenManager(token()));

    client.warmUp({ prefetch: prefetch(client) });
    await settle();
    expect(enrollmentFetches).toBe(1);

    const answer = await client.get(myEnrollmentsPath(client, true), { ttl: DEFAULT_CACHE_TTLS.enrollments });

    expect(answer).toEqual(ENROLLMENTS);
    expect(enrollmentFetches).toBe(1);
    expect(client.stats().cacheHits).toBe(1);
  });

  it("sends the saved token on the warm-up read", async () => {
    const seen: Array<Record<string, string>> = [];
    global.fetch = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
      if (url === ENROLLMENTS_URL) seen.push(init?.headers ?? {});
      return respond(url);
    }) as unknown as typeof global.fetch;
    const client = makeClient(tokenManager(token()));

    client.warmUp({ prefetch: prefetch(client) });
    await settle();

    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0])).toContain("saved-token-12345678");
  });

  it("makes no prefetch without a valid saved session, and asks nothing else of the token manager", async () => {
    const manager = tokenManager(null);
    const client = makeClient(manager);

    client.warmUp({ prefetch: prefetch(client) });
    await settle();

    expect(enrollmentFetches).toBe(0);
    expect(manager.peekToken).toHaveBeenCalledTimes(1);
    expect(manager.getToken).not.toHaveBeenCalled();
    expect(client.cacheSize).toBe(0);
  });

  it("never starts a sign-in: no session, a refused token and a failed read leave the auth runner alone", async () => {
    for (const scenario of ["no session", "token refused", "server error", "network down"]) {
      const manager = tokenManager(scenario === "no session" ? null : token());
      const signIn = vi.fn(async () => true);
      respond = async (url) => {
        if (url === VERSIONS_URL) return versionsResponse();
        if (scenario === "token refused") return statusResponse(401);
        if (scenario === "server error") return statusResponse(500);
        throw new Error("network down");
      };
      const client = makeClient(manager, signIn);

      client.warmUp({ prefetch: prefetch(client) });
      await settle();

      expect(signIn, scenario).not.toHaveBeenCalled();
      // getToken() is the call that can mint a token or delete a session; warm-up never makes it.
      expect(manager.getToken, scenario).not.toHaveBeenCalled();
      expect(client.cacheSize, scenario).toBe(0);
    }
  });

  it("a refused warm-up read does not poison the first real call, which still takes the normal path", async () => {
    let refuse = true;
    respond = async (url) => {
      if (url === VERSIONS_URL) return versionsResponse();
      if (refuse) return statusResponse(401);
      return jsonResponse(ENROLLMENTS);
    };
    const manager = tokenManager(token());
    const client = makeClient(manager);

    client.warmUp({ prefetch: prefetch(client) });
    await settle();
    refuse = false;

    const answer = await client.get(myEnrollmentsPath(client, true), { ttl: DEFAULT_CACHE_TTLS.enrollments });

    expect(answer).toEqual(ENROLLMENTS);
    expect(manager.getToken).toHaveBeenCalledTimes(1);
  });

  it("a call that arrives while the warm-up read is on its way joins it instead of sending a second request", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    respond = async (url) => {
      if (url === VERSIONS_URL) return versionsResponse();
      enrollmentFetches++;
      await gate;
      return jsonResponse(ENROLLMENTS);
    };
    const client = makeClient(tokenManager(token()));

    client.warmUp({ prefetch: prefetch(client) });
    await settle();
    const first = client.get(myEnrollmentsPath(client, true), { ttl: DEFAULT_CACHE_TTLS.enrollments });
    await settle();
    release();

    expect(await first).toEqual(ENROLLMENTS);
    expect(enrollmentFetches).toBe(1);
  });

  it("a caller whose signal aborts stops waiting for the warm-up read", async () => {
    respond = async (url) => {
      if (url === VERSIONS_URL) return versionsResponse();
      return new Promise(() => {});
    };
    const client = makeClient(tokenManager(token()));
    client.warmUp({ prefetch: prefetch(client) });
    await settle();

    const controller = new AbortController();
    const waiting = client.get(myEnrollmentsPath(client, true), { ttl: DEFAULT_CACHE_TTLS.enrollments, signal: controller.signal });
    controller.abort(new Error("cancelled"));

    await expect(waiting).rejects.toThrow("cancelled");
  });

  it("never serves a prefetched answer older than the caller's TTL", async () => {
    const client = makeClient(tokenManager(token()));
    client.warmUp({ prefetch: [{ path: myEnrollmentsPath(client, true), ttl: 10_000 }] });
    await settle();
    expect(enrollmentFetches).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 60));
    await client.get(myEnrollmentsPath(client, true), { ttl: 30 });

    expect(enrollmentFetches).toBe(2);
  });

  it("does not cache a warm-up read that finishes after the cache was cleared (sign-out)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    respond = async (url) => {
      if (url === VERSIONS_URL) return versionsResponse();
      await gate;
      return jsonResponse(ENROLLMENTS);
    };
    const client = makeClient(tokenManager(token()));

    client.warmUp({ prefetch: prefetch(client) });
    await settle();
    client.clearCache();
    release();
    await settle();

    expect(client.cacheSize).toBe(0);
  });

  it("with the real token manager, an expired saved token is left alone: no mint, no write, no sign-in", async () => {
    const stale: TokenData = { ...token(), expiresAt: Date.now() + 60_000, cookieHeader: "d2lSessionVal=abc", csrfToken: "xsrf", tenantOrigin: BASE_URL };
    const store = {
      load: vi.fn(async () => stale),
      peek: vi.fn(async () => stale),
      save: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      saveIfCurrent: vi.fn(async () => true),
      clearIfCurrent: vi.fn(async () => true),
      fingerprint: vi.fn(async () => "fp" as string | null | undefined),
    };
    const mint = vi.fn(async () => ({ ok: true as const, accessToken: "minted-token-12345678" }));
    const signIn = vi.fn(async () => true);
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store, mint });
    const client = new D2LApiClient({ baseUrl: BASE_URL, tokenManager: manager, onAuthExpired: signIn, retry: { maxAttempts: 1 } });

    client.warmUp({ prefetch: prefetch(client) });
    await settle();

    expect(enrollmentFetches).toBe(0);
    expect(mint).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
    expect(store.load).not.toHaveBeenCalled();
    for (const write of [store.save, store.clear, store.saveIfCurrent, store.clearIfCurrent]) expect(write).not.toHaveBeenCalled();
  });

  it("with the real token manager, a valid saved token is read once and sent, without a write", async () => {
    const valid: TokenData = { ...token(), tenantOrigin: BASE_URL };
    const store = {
      load: vi.fn(async () => valid),
      peek: vi.fn(async () => valid),
      save: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      saveIfCurrent: vi.fn(async () => true),
      clearIfCurrent: vi.fn(async () => true),
      fingerprint: vi.fn(async () => "fp" as string | null | undefined),
    };
    const signIn = vi.fn(async () => true);
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store });
    const client = new D2LApiClient({ baseUrl: BASE_URL, tokenManager: manager, onAuthExpired: signIn, retry: { maxAttempts: 1 } });

    client.warmUp({ prefetch: prefetch(client) });
    await settle();
    await client.get(myEnrollmentsPath(client, true), { ttl: DEFAULT_CACHE_TTLS.enrollments });

    expect(enrollmentFetches).toBe(1);
    expect(store.peek).toHaveBeenCalledTimes(1);
    expect(store.load).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
    for (const write of [store.save, store.clear, store.saveIfCurrent, store.clearIfCurrent]) expect(write).not.toHaveBeenCalled();
  });

  it("does nothing extra when no prefetch is asked for", async () => {
    const manager = tokenManager(token());
    const client = makeClient(manager);

    client.warmUp();
    await settle();

    expect(manager.peekToken).not.toHaveBeenCalled();
    expect(enrollmentFetches).toBe(0);
  });

  it("works with a token manager that cannot peek", async () => {
    const manager = { getToken: vi.fn(async () => token()) } as unknown as TokenManager;
    const client = new D2LApiClient({ baseUrl: BASE_URL, tokenManager: manager, retry: { maxAttempts: 1 } });

    client.warmUp({ prefetch: prefetch(client) });
    await settle();

    expect(enrollmentFetches).toBe(0);
    expect(manager.getToken).not.toHaveBeenCalled();
  });

  describe("reads chosen from the course list", () => {
    const gradesUrl = (id: number) => `${BASE_URL}/d2l/api/le/1.91/${id}/grades/values/myGradeValues/`;
    const courses = (ids: number[]) => ({
      Items: ids.map((id) => ({
        OrgUnit: { Id: id, Name: `Course ${id}`, Code: `c${id}` },
        Access: { ClasslistRoleName: "Student", IsActive: true, LastAccessed: null, StartDate: null, EndDate: null },
      })),
      PagingInfo: { HasMoreItems: false },
    });
    const newsUrl = (id: number) => `${BASE_URL}/d2l/api/le/1.91/${id}/news/`;
    const GRADES = [{ GradeObjectName: "Exam" }];
    const NEWS = [{ Id: 1, Title: "Welcome" }];
    const chained = (client: D2LApiClient) => enrollmentsToPrefetch(client, { activeOnly: true });

    it("fetches each course's grade rows once the course list is in, and answers the tool's read from them", async () => {
      const fetched: string[] = [];
      respond = async (url) => {
        if (url === VERSIONS_URL) return versionsResponse();
        fetched.push(url);
        return jsonResponse(url === ENROLLMENTS_URL ? courses([11, 12, 13]) : url.includes("/news/") ? NEWS : GRADES);
      };
      const client = makeClient(tokenManager(token()));

      client.warmUp({ prefetch: chained(client) });
      await settle();
      expect(fetched.sort()).toEqual([
        ENROLLMENTS_URL, gradesUrl(11), gradesUrl(12), gradesUrl(13), newsUrl(11), newsUrl(12), newsUrl(13),
      ].sort());

      const answer = await client.get(client.le(12, "/grades/values/myGradeValues/"), { ttl: DEFAULT_CACHE_TTLS.grades });
      const news = await client.get(courseNewsPath(client, 12), { ttl: DEFAULT_CACHE_TTLS.announcements });

      expect(answer).toEqual(GRADES);
      expect(news).toEqual(NEWS);
      expect(fetched).toHaveLength(7);
    });

    it("starts every grade read before any announcement read", async () => {
      const fetched: string[] = [];
      respond = async (url) => {
        if (url === VERSIONS_URL) return versionsResponse();
        fetched.push(url);
        return jsonResponse(url === ENROLLMENTS_URL ? courses([11, 12, 13]) : []);
      };
      const client = makeClient(tokenManager(token()));

      client.warmUp({ prefetch: chained(client) });
      await settle();

      const kinds = fetched.slice(1).map((url) => (url.includes("/grades/") ? "grades" : "news"));
      expect(kinds).toEqual(["grades", "grades", "grades", "news", "news", "news"]);
    });

    it("starts a read a caller waits on before the warm-up reads nobody has asked for", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const fetched: string[] = [];
      respond = async (url) => {
        if (url === VERSIONS_URL) return versionsResponse();
        fetched.push(url);
        if (url === ENROLLMENTS_URL) return jsonResponse(courses([11, 12, 13]));
        if (url === gradesUrl(11)) await gate;
        return jsonResponse(url.includes("/news/") ? NEWS : GRADES);
      };
      const client = new D2LApiClient({
        baseUrl: BASE_URL,
        tokenManager: tokenManager(token()) as unknown as TokenManager,
        maxConcurrent: 1,
        retry: { maxAttempts: 1 },
      });

      client.warmUp({ prefetch: chained(client) });
      await client.get(myEnrollmentsPath(client, true), { ttl: DEFAULT_CACHE_TTLS.enrollments });
      await settle();
      expect(fetched).toEqual([ENROLLMENTS_URL, gradesUrl(11)]);
      const news = client.get(courseNewsPath(client, 13), { ttl: DEFAULT_CACHE_TTLS.announcements });
      await settle();
      release();

      expect(await news).toEqual(NEWS);
      await settle();
      expect(fetched.slice(0, 3)).toEqual([ENROLLMENTS_URL, gradesUrl(11), newsUrl(13)]);
      expect(fetched).toHaveLength(7);
    });

    it("answers an announcement read that arrives while its warm-up read is on its way from that read", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const fetched: string[] = [];
      respond = async (url) => {
        if (url === VERSIONS_URL) return versionsResponse();
        fetched.push(url);
        if (url === ENROLLMENTS_URL) return jsonResponse(courses([11]));
        await gate;
        return jsonResponse(url.includes("/news/") ? NEWS : GRADES);
      };
      const client = makeClient(tokenManager(token()));

      client.warmUp({ prefetch: chained(client) });
      await client.get(myEnrollmentsPath(client, true), { ttl: DEFAULT_CACHE_TTLS.enrollments });
      const news = client.get(courseNewsPath(client, 11), { ttl: DEFAULT_CACHE_TTLS.announcements });
      await settle();
      release();

      expect(await news).toEqual(NEWS);
      expect(fetched.filter((url) => url === newsUrl(11))).toHaveLength(1);
    });

    it("sends the saved token, and never signs in, when a grade read is refused", async () => {
      const manager = tokenManager(token());
      const signIn = vi.fn(async () => true);
      const seen: string[] = [];
      let newsRefused = 0;
      global.fetch = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        if (url.includes("/grades/")) seen.push(JSON.stringify(init?.headers ?? {}));
        if (url.includes("/news/")) newsRefused++;
        if (url.includes("/grades/") || url.includes("/news/")) return statusResponse(401);
        return respond(url);
      }) as unknown as typeof global.fetch;
      respond = async (url) => (url === VERSIONS_URL ? versionsResponse() : jsonResponse(courses([11, 12])));
      const client = makeClient(manager, signIn);

      client.warmUp({ prefetch: chained(client) });
      await settle();

      expect(seen).toHaveLength(2);
      expect(newsRefused).toBe(2);
      expect(seen.every((headers) => headers.includes("saved-token-12345678"))).toBe(true);
      expect(signIn).not.toHaveBeenCalled();
      expect(manager.getToken).not.toHaveBeenCalled();
      expect(client.cacheSize).toBe(1);
    });

    it("makes none of them when the course list read fails or no session is saved", async () => {
      for (const scenario of ["no session", "course list fails"]) {
        const fetched: string[] = [];
        respond = async (url) => {
          if (url === VERSIONS_URL) return versionsResponse();
          fetched.push(url);
          return statusResponse(500);
        };
        const client = makeClient(tokenManager(scenario === "no session" ? null : token()));

        client.warmUp({ prefetch: chained(client) });
        await settle();

        expect(fetched.filter((url) => url.includes("/grades/")), scenario).toEqual([]);
      }
    });

    it("keeps the cap on requests in flight, however many courses there are", async () => {
      let inFlight = 0;
      let peak = 0;
      respond = async (url) => {
        if (url === VERSIONS_URL) return versionsResponse();
        if (url === ENROLLMENTS_URL) return jsonResponse(courses(Array.from({ length: 40 }, (_, i) => 100 + i)));
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return jsonResponse(GRADES);
      };
      const client = makeClient(tokenManager(token()));

      client.warmUp({ prefetch: chained(client) });
      for (let i = 0; i < 60; i++) await new Promise((resolve) => setTimeout(resolve, 5));

      expect(peak).toBe(12);
      expect(client.cacheSize).toBe(81);
    });

    it("a grade read that arrives while its warm-up read is on its way joins it", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const fetched: string[] = [];
      respond = async (url) => {
        if (url === VERSIONS_URL) return versionsResponse();
        fetched.push(url);
        if (url === ENROLLMENTS_URL) return jsonResponse(courses([11]));
        await gate;
        return jsonResponse(GRADES);
      };
      const client = makeClient(tokenManager(token()));

      client.warmUp({ prefetch: chained(client) });
      const enrollments = await client.get(myEnrollmentsPath(client, true), { ttl: DEFAULT_CACHE_TTLS.enrollments });
      const grades = client.get(client.le(11, "/grades/values/myGradeValues/"), { ttl: DEFAULT_CACHE_TTLS.grades });
      await settle();
      release();

      expect(enrollments).toEqual(courses([11]));
      expect(await grades).toEqual(GRADES);
      expect(fetched.filter((url) => url === gradesUrl(11))).toHaveLength(1);
    });

    it("does not cache grade rows that arrive after the cache was cleared (sign-out)", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      respond = async (url) => {
        if (url === VERSIONS_URL) return versionsResponse();
        if (url === ENROLLMENTS_URL) return jsonResponse(courses([11]));
        await gate;
        return jsonResponse(GRADES);
      };
      const client = makeClient(tokenManager(token()));

      client.warmUp({ prefetch: chained(client) });
      await settle();
      client.clearCache();
      release();
      await settle();

      expect(client.cacheSize).toBe(0);
    });
  });
});
