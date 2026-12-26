import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { RateLimitError } from "../../src/api/errors.js";
import { BASE_URL, EXPIRED_STUB, reply, token, tokenManager as makeManager, versions } from "./fixtures.js";

/**
 * The client retries transient failures inside its own rate limiter, so a
 * retry storm can never bypass the throttle, and it never retries a 401.
 */

const tokenManager = () => makeManager(token("bearer-jwt"));
const json = (body: unknown, status = 200, headers = {}) =>
  reply(body, status, { "content-type": "application/json", ...headers });
const whoami = "/d2l/api/lp/1.62/users/whoami";
const file = "/d2l/api/le/1.96/1/content/topics/9/file";

describe("D2LApiClient resilience", () => {
  let originalFetch: typeof global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  const makeSleep = () => vi.fn(async (_ms: number) => {});
  let sleep: ReturnType<typeof makeSleep>;

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    sleep = makeSleep();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.clearAllMocks();
  });

  async function client(tm = tokenManager(), retry: Record<string, unknown> = {}) {
    const c = new D2LApiClient({
      baseUrl: BASE_URL,
      tokenManager: tm,
      retry: { sleep, jitter: () => 0, ...retry },
    });
    fetchMock.mockResolvedValueOnce(reply(versions()));
    await c.initialize();
    return c;
  }

  it("retries a 429 after the Retry-After the server asked for, then succeeds", async () => {
    const c = await client();
    fetchMock
      .mockResolvedValueOnce(json({}, 429, { "Retry-After": "1" }))
      .mockResolvedValueOnce(json({ Identifier: "42" }));

    const result = await c.get<{ Identifier: string }>(whoami);

    expect(result).toEqual({ Identifier: "42" });
    expect(sleep).toHaveBeenCalledWith(1000);
    // The version discovery call plus two attempts.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("honors a Retry-After sent as an HTTP-date", async () => {
    const c = await client();
    const retryAt = new Date(Date.now() + 30_000).toUTCString();
    fetchMock
      .mockResolvedValueOnce(json({}, 429, { "Retry-After": retryAt }))
      .mockResolvedValueOnce(json({ Identifier: "42" }));

    await c.get(whoami);

    // toUTCString drops milliseconds, so the wait lands in (29s, 30s].
    const waited = sleep.mock.calls[0][0];
    expect(waited).toBeGreaterThanOrEqual(29_000);
    expect(waited).toBeLessThanOrEqual(30_000);
  });

  it("surfaces a 429 at once when its Retry-After is too long to wait out", async () => {
    const c = await client();
    fetchMock.mockResolvedValueOnce(json({}, 429, { "Retry-After": "3600" }));

    await expect(c.get(whoami)).rejects.toMatchObject({ retryAfter: 3600 });
    expect(sleep).not.toHaveBeenCalled();
    // The version discovery call plus one attempt.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("consumes a rate limiter token on every attempt, not once per call", async () => {
    const c = await client();
    const consume = vi.fn(async () => {});
    (c as unknown as { rateLimiter: { consume: unknown } }).rateLimiter.consume = consume;
    fetchMock
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ ok: true }));

    await c.get(whoami);

    expect(consume).toHaveBeenCalledTimes(3);
  });

  it("gives up after maxAttempts and throws the last error", async () => {
    const c = await client(tokenManager(), { maxAttempts: 2 });
    fetchMock
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({}, 502));

    await expect(c.get(whoami)).rejects.toMatchObject({ status: 502 });
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("still surfaces a 429 as RateLimitError when retries are exhausted", async () => {
    const c = await client(tokenManager(), { maxAttempts: 1 });
    fetchMock.mockResolvedValueOnce(json({}, 429, { "Retry-After": "60" }));

    await expect(c.get(whoami)).rejects.toBeInstanceOf(RateLimitError);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("never retries a 401", async () => {
    const c = await client();
    fetchMock.mockResolvedValue(json({}, 401));

    await expect(c.get(whoami)).rejects.toMatchObject({ status: 401 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("never retries a 404 on a download", async () => {
    const c = await client();
    fetchMock.mockResolvedValueOnce(json({}, 404));

    await expect(c.getRaw(file)).rejects.toMatchObject({ status: 404 });
    expect(sleep).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe("the session-expired stub on downloads", () => {
    it("returns ordinary HTML containing an expired-login link without refreshing authentication", async () => {
      const tm = tokenManager();
      const getToken = vi.spyOn(tm, "getToken");
      const c = await client(tm);
      const body = '<html><body><a href="/d2l/login?sessionExpired=1">Login help</a></body></html>';
      fetchMock.mockResolvedValueOnce(new Response(body, { headers: { "content-type": "text/html" } }));

      const result = await c.getRaw(file);

      expect(await result.text()).toBe(body);
      expect(getToken).toHaveBeenCalledTimes(1);
      expect(getToken).toHaveBeenCalledWith();
      expect(tm.cleared).toBe(0);
    });

    it.each([
      '<script>location="/d2l/login?sessionExpired=1";</script>',
      '<script>window.location.href="/d2l/login?sessionExpired=1";</script>',
      '<script>window.location.replace("/d2l/login?sessionExpired=1");</script>',
      '<meta http-equiv="refresh" content="0;url=/d2l/login?sessionExpired=1">',
    ])("recognizes an actual login redirect in HTML: %s", async body => {
      const tm = tokenManager();
      const getToken = vi.spyOn(tm, "getToken");
      const c = await client(tm);
      fetchMock.mockResolvedValue(new Response(body, { headers: { "content-type": "text/html" } }));

      await expect(c.getRaw(file)).rejects.toMatchObject({ status: 401 });
      expect(getToken).toHaveBeenCalledWith("bearer-jwt");
    });

    it("does not treat a redirect to another site as proof the school session expired", async () => {
      const tm = tokenManager();
      const c = await client(tm);
      const body = '<script>window.location.replace("https://another.example/d2l/login?sessionExpired=1");</script>';
      fetchMock.mockResolvedValueOnce(new Response(body, { headers: { "content-type": "text/html" } }));
      expect(await (await c.getRaw(file)).text()).toBe(body);
    });

    it("is treated as a 401 without deleting shared session material", async () => {
      const tm = tokenManager();
      const c = await client(tm, { maxAttempts: 1 });
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        text: async () => EXPIRED_STUB,
      });

      await expect(c.getRaw(file)).rejects.toMatchObject({ status: 401 });
      expect(tm.cleared).toBe(0);
    });

    it("leaves a real binary download untouched and unbuffered", async () => {
      const c = await client();
      const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
      const text = vi.fn(async () => "should not be read");
      const response = {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/pdf" }),
        text,
        arrayBuffer: async () => bytes.buffer,
      };
      fetchMock.mockResolvedValueOnce(response);

      const result = await c.getRaw(file);

      expect(result).toBe(response);
      expect(text).not.toHaveBeenCalled();
    });

    it("returns a legitimate HTML page with its body intact", async () => {
      const c = await client();
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "content-type": "text/html" }),
        text: async () => "<html><body>Syllabus</body></html>",
      });

      const result = await c.getRaw("/d2l/api/le/1.96/1/overview/attachment");

      expect(result.status).toBe(200);
      expect(await result.text()).toContain("Syllabus");
    });

    // Backtracking regexes took several seconds or more on each of these,
    // blocking the event loop. A linear scan takes milliseconds.
    it.each([
      ["a long attribute name in a <meta> tag", "<meta " + "a".repeat(200_000) + ">"],
      ["many <meta tags with no >", "<meta".repeat(40_000)],
      ["many <script tags with no >", "<script ".repeat(25_000)],
      ["trailing whitespace in a refresh URL", '<meta http-equiv="refresh" content="0;url=x' + " ".repeat(200_000) + 'y">'],
    ])("checks a large HTML file with %s in linear time", async (_shape, body) => {
      const c = await client();
      fetchMock.mockResolvedValueOnce(new Response(body, { headers: { "content-type": "text/html" } }));

      const started = performance.now();
      const result = await c.getRaw("/d2l/api/le/1.96/1/content/topics/9/file");

      expect(performance.now() - started).toBeLessThan(1_000);
      expect(await result.text()).toBe(body);
    });
  });

  describe("base URL validation", () => {
    it.each([
      ["rejects http with the established message", "http://purdue.brightspace.com", "HTTPS is required"],
      ["rejects a base URL that does not parse", "purdue.brightspace.com", /base URL/i],
      ["rejects a non-http scheme", "ftp://purdue.brightspace.com", "HTTPS is required"],
    ] as const)("%s", (_, baseUrl, message) => {
      expect(() => new D2LApiClient({ baseUrl, tokenManager: tokenManager() })).toThrow(message);
    });
  });
});

describe("TTLCache timers", () => {
  it("do not keep the event loop alive", async () => {
    const { TTLCache } = await import("../../src/api/cache.js");
    const spy = vi.spyOn(global, "setTimeout");
    const cache = new TTLCache();
    cache.set("k", 1, 60_000);
    const timer = spy.mock.results[spy.mock.results.length - 1]?.value as { hasRef?: () => boolean };
    expect(typeof timer.hasRef).toBe("function");
    expect(timer.hasRef!()).toBe(false);
    cache.clear();
    spy.mockRestore();
  });
});

