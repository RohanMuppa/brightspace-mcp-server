import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { ApiError, RateLimitError, NetworkError } from "../../src/api/errors.js";
import { TokenManager } from "../../src/auth/token-manager.js";
import type { TokenData } from "../../src/types/index.js";
import { BASE_URL, token, tokenManager, versions } from "./fixtures.js";

const whoami = "/d2l/api/lp/1.56/users/whoami";
const success = (body: unknown, headers?: Headers) => ({
  ok: true, status: 200, ...(headers && { headers }),
  json: async () => body, text: async () => JSON.stringify(body),
});
const failure = (status: number, body: string, headers = new Headers()) => ({
  ok: false, status, headers, text: async () => body,
});

describe("D2LApiClient", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let mockTokenManager: TokenManager;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    mockTokenManager = tokenManager();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const build = (baseUrl = BASE_URL) => new D2LApiClient({ baseUrl, tokenManager: mockTokenManager });
  const respond = (body: unknown, headers?: Headers) => mockFetch.mockResolvedValueOnce(success(body, headers));

  async function initialized({ headers, retry, accessToken }: {
    headers?: Headers;
    retry?: { maxAttempts: number };
    accessToken?: string;
  } = {}) {
    const client = new D2LApiClient({ baseUrl: BASE_URL, tokenManager: mockTokenManager, retry });
    respond(versions("1.56", "1.91"), headers);
    await client.initialize();
    const stored = token(accessToken);
    await mockTokenManager.setToken(stored);
    return { client, stored };
  }

  const singleAttempt = () => initialized({ headers: new Headers(), retry: { maxAttempts: 1 } });

  async function retryAfter401() {
    const { client, stored } = await initialized({ headers: new Headers() });
    vi.spyOn(mockTokenManager, "getToken").mockResolvedValueOnce(stored).mockResolvedValue(token("fresh-token-87654321"));
    mockFetch.mockResolvedValueOnce(failure(401, "Unauthorized"));
    respond({ success: true }, new Headers());
    return client;
  }

  const expectHeaders = (path: string, headers: Record<string, unknown>) =>
    expect(mockFetch).toHaveBeenCalledWith(
      BASE_URL + path,
      expect.objectContaining({ headers: expect.objectContaining(headers) }),
    );

  describe("HTTPS enforcement", () => {
    it("should throw error for HTTP URLs", () => {
      expect(() => build("http://purdue.brightspace.com")).toThrow("HTTPS is required");
    });

    it("should accept HTTPS URLs", () => {
      expect(() => build()).not.toThrow();
    });
  });

  describe("initialize() - version discovery", () => {
    it("should discover LP and LE versions", async () => {
      const client = build();
      respond([...versions("1.56", "1.91"), { ProductCode: "other", LatestVersion: "1.0" }]);
      await client.initialize();

      expectHeaders("/d2l/api/versions/", { "User-Agent": expect.stringContaining("Mozilla") });
      expect(client.apiVersions).toEqual({ lp: "1.56", le: "1.91" });
    });

    it("should throw if read before any request has discovered them", () => {
      const client = build();
      expect(() => client.apiVersions).toThrow("have not been discovered yet");
    });
  });

  describe("get() - Bearer authentication", () => {
    it("should send Bearer token in Authorization header", async () => {
      const { client, stored } = await initialized();

      respond({ Items: [] });
      await client.get(whoami);

      expectHeaders(whoami, { Authorization: `Bearer ${stored.accessToken}` });
    });
  });

  describe("get() - Cookie authentication", () => {
    it("should send cookie in Cookie header when token has cookie: prefix", async () => {
      const { client } = await initialized({ accessToken: "cookie:test-token-12345678" });

      respond({ Items: [] });
      await client.get(whoami);

      expectHeaders(whoami, { Cookie: "test-token-12345678" });

      expect(mockFetch.mock.calls.at(-1)![1].headers).not.toHaveProperty("Authorization");
    });
  });

  describe("get() - User-Agent header", () => {
    it("should identify BrightspaceMCP in authenticated requests", async () => {
      const { client } = await initialized();

      respond({ Items: [] });
      await client.get(whoami);

      expectHeaders(whoami, { "User-Agent": expect.stringContaining("BrightspaceMCP") });
    });
  });

  describe("get() - caching", () => {
    it("should cache responses with TTL and return cached value on second call", async () => {
      const { client } = await initialized();

      const responseData = { Items: [{ id: 1 }] };
      respond(responseData);

      for (const attempt of ["fetch", "cache hit"]) {
        expect(await client.get(whoami, { ttl: 60000 }), attempt).toEqual(responseData);
        expect(mockFetch, attempt).toHaveBeenCalledTimes(2); // discovery and one API call
      }
    });

    it("refetches for a caller whose TTL is shorter than the entry's age", async () => {
      vi.useFakeTimers();
      try {
        const { client } = await initialized();

        // Two tools read this same path under two different TTLs: the forum
        // list is 30 minutes of course content to get_discussions and 10
        // minutes of due dates to get_upcoming_due_dates.
        const path = "/d2l/api/le/1.91/123456/discussions/forums/";
        respond([{ ForumId: 1 }]);
        respond([{ ForumId: 2 }]);

        expect(await client.get(path, { ttl: 1_800_000 })).toEqual([{ ForumId: 1 }]);

        // Fifteen minutes later the entry is alive but older than ten minutes.
        await vi.advanceTimersByTimeAsync(900_000);

        expect(await client.get(path, { ttl: 600_000 })).toEqual([{ ForumId: 2 }]);
        expect(mockFetch).toHaveBeenCalledTimes(3); // 1 init + 2 API calls

        // The longer-TTL caller is served the refreshed value, not the stale one.
        expect(await client.get(path, { ttl: 1_800_000 })).toEqual([{ ForumId: 2 }]);
        expect(mockFetch).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should not cache when ttl not specified", async () => {
      const { client } = await initialized();

      respond({ Items: [{ id: 1 }] });
      respond({ Items: [{ id: 2 }] });

      expect(await client.get(whoami)).toEqual({ Items: [{ id: 1 }] });
      expect(await client.get(whoami)).toEqual({ Items: [{ id: 2 }] });
      expect(mockFetch).toHaveBeenCalledTimes(3); // 1 init + 2 API calls
    });
  });

  describe("get() - 401 retry logic", () => {
    it("should retry once with fresh token on 401, then succeed", async () => {
      const client = await retryAfter401();
      const result = await client.get(whoami);

      expect(result).toEqual({ success: true });
      expect(mockFetch).toHaveBeenCalledTimes(3); // 1 init + 1 fail + 1 success
    });

    it("should preserve session material when the API rejects a token", async () => {
      const { client } = await initialized({ headers: new Headers() });

      // Both requests return 401
      mockFetch.mockResolvedValue(failure(401, "Unauthorized"));

      await expect(client.get(whoami)).rejects.toThrow(ApiError);

      // The mint endpoint, not an individual resource, decides cookie expiry.
      expect(await mockTokenManager.getToken()).not.toBeNull();
    });
  });

  describe("get() - 429 rate limiting", () => {
    it("should throw RateLimitError with Retry-After header", async () => {
      // Retries are covered in client-resilience.test.ts; here a single
      // attempt keeps the test from honoring the 60 second Retry-After.
      const { client } = await singleAttempt();

      mockFetch.mockResolvedValueOnce(failure(429, "Rate limited", new Headers({ "Retry-After": "60" })));

      await expect(client.get(whoami)).rejects.toThrow(RateLimitError);
    });
  });

  describe("get() - network errors", () => {
    it("should wrap fetch errors in NetworkError", async () => {
      // A network error is retryable; a single attempt keeps this test
      // about the wrapping, not the backoff.
      const { client } = await singleAttempt();

      mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));

      await expect(client.get(whoami)).rejects.toThrow(NetworkError);
    });
  });

  // The builders are pure string work that leaves the version as a
  // placeholder, so they need neither a network round trip nor a discovered
  // version. Substitution is a property of a request, and is covered against
  // the URL actually fetched in tests/api/lazy-init.test.ts.
  describe("path helpers", () => {
    it("should build LP paths with a version placeholder", () => {
      expect(build().lp("/users/whoami")).toBe("/d2l/api/lp/{lp}/users/whoami");
    });

    it("should build LE paths with a version placeholder", () => {
      expect(build().le(123456, "/content/root/")).toBe("/d2l/api/le/{le}/123456/content/root/");
    });

    it("should build global LE paths with a version placeholder", () => {
      expect(build().leGlobal("/enrollments/myenrollments/")).toBe("/d2l/api/le/{le}/enrollments/myenrollments/");
    });

    it("should not reach the network to build a path", () => {
      const client = build();
      client.lp("/users/whoami");
      client.le(123456, "/content/root/");
      client.leGlobal("/enrollments/myenrollments/");
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("raw response passthrough", () => {
    it("should return JSON response as-is without transformation", async () => {
      const { client } = await initialized();

      // Mock response with various data types
      const rawResponse = {
        Items: [
          {
            Id: 123,
            Name: "<b>HTML Content</b>",
            Description: { Html: "<p>Description</p>" },
            CreatedDate: "2024-01-15T10:30:00.000Z",
            NullField: null,
          },
        ],
      };

      respond(rawResponse);

      const result = await client.get("/d2l/api/lp/1.56/test");

      expect(result).toEqual(rawResponse);
      expect(result).toHaveProperty("Items");
    });
  });

  describe("cache management", () => {
    it("should clear all cached entries with clearCache()", async () => {
      const { client } = await initialized();

      // Cache some responses
      mockFetch.mockResolvedValue(success({ data: "test" }));

      await client.get("/path1", { ttl: 60000 });
      await client.get("/path2", { ttl: 60000 });

      expect(client.cacheSize).toBe(2);

      client.clearCache();

      expect(client.cacheSize).toBe(0);
    });
  });

  // Claude Desktop fans out tool calls in parallel and our tools fan out per
  // course, so the same path is often requested concurrently. A second
  // caller should join the first's in-flight request rather than issue its
  // own, and the cache write should happen exactly once.
  describe("get() - request coalescing", () => {
    it("joins two concurrent GETs for the same path into one fetch, both resolving with the same data", async () => {
      const { client } = await initialized({ headers: new Headers() });

      const responseData = { Items: [{ id: 1 }] };
      respond(responseData, new Headers());

      const [a, b] = await Promise.all([client.get(whoami), client.get(whoami)]);

      expect(a).toEqual(responseData);
      expect(b).toEqual(responseData);
      expect(mockFetch).toHaveBeenCalledTimes(2); // 1 init + 1 API call, not 2
    });

    it("issues separate fetches for two different concurrent paths", async () => {
      const { client } = await initialized({ headers: new Headers() });

      mockFetch.mockImplementation(async (url: string) =>
        success(url.endsWith("/pathA") ? { a: 1 } : { b: 2 }, new Headers()),
      );

      const [a, b] = await Promise.all([client.get("/pathA"), client.get("/pathB")]);

      expect(a).toEqual({ a: 1 });
      expect(b).toEqual({ b: 2 });
      expect(mockFetch).toHaveBeenCalledTimes(3); // 1 init + 2 API calls
    });

    it("fetches again for a later call once the earlier in-flight one has completed", async () => {
      const { client } = await initialized({ headers: new Headers() });

      respond({ v: 1 }, new Headers());
      expect(await client.get(whoami)).toEqual({ v: 1 });

      respond({ v: 2 }, new Headers());
      expect(await client.get(whoami)).toEqual({ v: 2 });

      expect(mockFetch).toHaveBeenCalledTimes(3); // 1 init + 2 separate API calls
    });

    it("rejects every joined caller when the in-flight request fails, and caches nothing", async () => {
      const { client } = await singleAttempt();

      mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));

      const callA = client.get(whoami, { ttl: 60000 });
      const callB = client.get(whoami, { ttl: 60000 });

      await expect(callA).rejects.toThrow(NetworkError);
      await expect(callB).rejects.toThrow(NetworkError);
      expect(client.cacheSize).toBe(0);

      // A later call retries instead of reusing a cached rejection.
      respond({ ok: true }, new Headers());
      expect(await client.get(whoami, { ttl: 60000 })).toEqual({ ok: true });
    });
  });

  describe("stats()", () => {
    const zeroStats = {
      statusClasses: { "2xx": 0, "401": 0, "403": 0, "404": 0, "429": 0, "5xx": 0, other: 0 },
      networkErrors: 0,
      cacheHits: 0,
      cacheMisses: 0,
      coalescedJoins: 0,
      tokenRefreshes: 0,
    };

    it("starts at zero and never carries a URL, username, or token", () => {
      const client = build();

      expect(client.stats()).toEqual(zeroStats);
    });

    it("counts responses by status class", async () => {
      const { client } = await singleAttempt();

      respond({}, new Headers());
      await client.get("/path-2xx");

      for (const [status, body] of [[401, "no"], [403, "forbidden"], [404, "missing"]] as const) {
        mockFetch.mockResolvedValueOnce(failure(status, body));
        await expect(client.get("/path-" + status)).rejects.toThrow(ApiError);
      }

      mockFetch.mockResolvedValueOnce(failure(500, "boom"));
      await expect(client.get("/path-5xx")).rejects.toThrow(ApiError);

      // Count the rate limit last so this stats check does not sleep through
      // its Retry-After. client-throttle.test.ts checks the pause itself.
      mockFetch.mockResolvedValueOnce(failure(429, "rate limited", new Headers({ "Retry-After": "1" })));
      await expect(client.get("/path-429")).rejects.toThrow(RateLimitError);

      expect(client.stats().statusClasses).toEqual({
        "2xx": 1, "401": 1, "403": 1, "404": 1, "429": 1, "5xx": 1, other: 0,
      });
    });

    it("counts a network error separately from HTTP status classes", async () => {
      const { client } = await singleAttempt();

      mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await expect(client.get("/flaky")).rejects.toThrow(NetworkError);

      expect(client.stats().networkErrors).toBe(1);
      expect(client.stats().statusClasses).toEqual(zeroStats.statusClasses);
    });

    it("counts cache hits and misses", async () => {
      const { client } = await initialized({ headers: new Headers() });

      const path = "/cached-path";
      respond({ v: 1 }, new Headers());
      await client.get(path, { ttl: 60000 }); // miss
      await client.get(path, { ttl: 60000 }); // hit

      expect(client.stats().cacheMisses).toBe(1);
      expect(client.stats().cacheHits).toBe(1);
    });

    it("counts a coalesced join once per joiner, not per originator", async () => {
      const { client } = await initialized({ headers: new Headers() });

      const path = "/coalesced-path";
      respond({ v: 1 }, new Headers());
      await Promise.all([client.get(path), client.get(path), client.get(path)]);

      expect(client.stats().coalescedJoins).toBe(2);
      expect(mockFetch).toHaveBeenCalledTimes(2); // 1 init + 1 API call
    });

    it("counts a token refresh when a 401 is recovered with a fresh token", async () => {
      const client = await retryAfter401();
      await client.get(whoami);

      expect(client.stats().tokenRefreshes).toBe(1);
    });
  });

  // TokenManager already single-flights its HTTP token mint (see
  // tests/auth/token-manager.test.ts, "mints once for two concurrent
  // getToken calls"). This pins the same guarantee one layer up: two
  // concurrent client.get() calls that both hit a 401 at once must not
  // mint two tokens.
  describe("get() - concurrent 401s share one token mint (regression)", () => {
    it("joins concurrent 401 recoveries onto a single in-flight mint", async () => {
      let saved: TokenData | null = null;
      function update(expected: TokenData, next: TokenData | null) {
        if (JSON.stringify(saved) !== JSON.stringify(expected)) return false;
        saved = next;
        return true;
      }
      const sessionStore = {
        load: async () => saved,
        async save(next: TokenData) { saved = next; },
        async clear() { saved = null; },
        saveIfCurrent: async (next: TokenData, expected: TokenData) => update(expected, next),
        clearIfCurrent: async (expected: TokenData) => update(expected, null),
      };

      let resolveMint!: (value: { ok: true; accessToken: string }) => void;
      const mint = vi.fn(() => new Promise<{ ok: true; accessToken: string }>((resolve) => {
        resolveMint = resolve;
      }));

      const realTokenManager = new TokenManager({ sessionStore, baseUrl: BASE_URL, mint });

      const staleToken: TokenData = {
        ...token("stale-jwt"), tenantOrigin: BASE_URL,
        cookieHeader: "d2lSessionVal=abc",
        csrfToken: "xsrf-token",
      };
      await realTokenManager.setToken(staleToken);

      const client = new D2LApiClient({ baseUrl: BASE_URL, tokenManager: realTokenManager });

      respond(versions("1.56", "1.91"), new Headers());
      await client.initialize();

      mockFetch.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) => {
        if (init.headers["Authorization"] === `Bearer ${staleToken.accessToken}`) {
          return failure(401, "Unauthorized");
        }
        return success({ ok: true }, new Headers());
      });

      // Two different paths, so request coalescing above never applies here —
      // this is purely about the token mint underneath two independent GETs.
      const both = Promise.all([client.get("/pathA"), client.get("/pathB")]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      resolveMint({ ok: true, accessToken: "fresh-jwt" });

      const [a, b] = await both;

      expect(mint).toHaveBeenCalledTimes(1);
      expect(a).toEqual({ ok: true });
      expect(b).toEqual({ ok: true });
    });
  });
});
