/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { DEFAULT_CACHE_TTLS } from "../../src/api/types.js";
import { enrollmentsToPrefetch, myEnrollmentsPath } from "../../src/api/enrollments.js";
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

  const prefetch = (client: D2LApiClient) => enrollmentsToPrefetch(client, true);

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
});
