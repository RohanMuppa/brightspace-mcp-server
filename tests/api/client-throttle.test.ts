import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import type { TokenData } from "../../src/types/index.js";

/**
 * A fan-out is limited by how many requests are on the wire, not by a clock:
 * every request starts as soon as a slot is free, and a 429 holds back the
 * ones that have not started.
 */

const VERSIONS = JSON.stringify([
  { ProductCode: "lp", LatestVersion: "1.62" },
  { ProductCode: "le", LatestVersion: "1.96" },
]);

const token: TokenData = {
  accessToken: "bearer-jwt",
  capturedAt: Date.now(),
  expiresAt: Date.now() + 3_600_000,
  source: "browser",
};
const tokenManager = { async getToken() { return token; } } as unknown as TokenManager;

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({
  ok: status < 400,
  status,
  headers: new Headers(headers),
  text: async () => JSON.stringify(body),
  json: async () => body,
});

describe("D2LApiClient throttling", () => {
  let originalFetch: typeof global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  async function client(options: Partial<ConstructorParameters<typeof D2LApiClient>[0]> = {}) {
    const c = new D2LApiClient({ baseUrl: "https://purdue.brightspace.com", tokenManager, ...options });
    fetchMock.mockResolvedValueOnce(reply(JSON.parse(VERSIONS)));
    await c.initialize();
    fetchMock.mockClear();
    return c;
  }

  it("keeps at most 12 requests on the wire, and still completes every one", async () => {
    const c = await client();
    let inFlight = 0;
    let peak = 0;
    fetchMock.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return reply({ ok: true });
    });

    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => c.get<{ ok: boolean }>(`/d2l/api/lp/1.62/users/${i}`)),
    );

    expect(results).toHaveLength(40);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(40);
    expect(peak).toBe(12);
  });

  it("honours a smaller maxConcurrent", async () => {
    const c = await client({ maxConcurrent: 2 });
    let inFlight = 0;
    let peak = 0;
    fetchMock.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
      return reply({});
    });
    await Promise.all(Array.from({ length: 10 }, (_, i) => c.get(`/d2l/api/lp/1.62/users/${i}`)));
    expect(peak).toBe(2);
  });

  it("does not pace a normal fan-out by the clock", async () => {
    const c = await client();
    fetchMock.mockImplementation(async () => reply({}));
    const started = performance.now();
    await Promise.all(Array.from({ length: 90 }, (_, i) => c.get(`/d2l/api/lp/1.62/users/${i}`)));
    // The old 20 token bucket at 8/s needed about 9 s for 90 requests.
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("retries a 429 after its Retry-After and answers with the retried body", async () => {
    const sleep = vi.fn(async () => {});
    const c = await client({ retry: { sleep, jitter: () => 0 } });
    fetchMock
      .mockResolvedValueOnce(reply({}, 429, { "Retry-After": "2" }))
      .mockResolvedValueOnce(reply({ Identifier: "42" }));

    await expect(c.get("/d2l/api/lp/1.62/users/whoami")).resolves.toEqual({ Identifier: "42" });
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("holds back requests that had not started when another got a 429", async () => {
    const sleep = vi.fn(async () => {});
    const c = await client({ maxConcurrent: 1, retry: { sleep, jitter: () => 0 } });
    const started: string[] = [];
    fetchMock.mockImplementation(async (url: string) => {
      started.push(url);
      return started.length === 1 ? reply({}, 429, { "Retry-After": "3" }) : reply({ ok: true });
    });

    const first = c.get("/d2l/api/lp/1.62/users/a");
    const second = c.get("/d2l/api/lp/1.62/users/b");
    await Promise.all([first, second]);

    // The queued request waits out the pause before it is sent. The fake
    // sleep does not advance the clock, so the first request's own retry
    // waits too.
    expect(sleep.mock.calls.every(([ms]) => ms > 2000 && ms <= 3000)).toBe(true);
    const secondFetchOrder = fetchMock.mock.invocationCallOrder[1];
    expect(sleep.mock.invocationCallOrder.some((order) => order < secondFetchOrder)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  describe("on a clock the test controls", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("makes a request already waiting out a pause honour a longer pause set while it waited", async () => {
      const c = await client({ maxConcurrent: 3, retry: { jitter: () => 0 } });
      const t0 = Date.now();
      const sentAt = new Map<string, number>();
      const answeredOnce = new Set<string>();
      fetchMock.mockImplementation(async (url: string) => {
        const key = String(url).split("/").pop()!;
        if (!sentAt.has(key)) sentAt.set(key, Date.now() - t0);
        if (key === "a" && !answeredOnce.has(key)) {
          answeredOnce.add(key);
          return reply({}, 429, { "Retry-After": "1" }); // pause until 1.0 s
        }
        if (key === "c" && !answeredOnce.has(key)) {
          answeredOnce.add(key);
          await new Promise((resolve) => setTimeout(resolve, 400));
          return reply({}, 429, { "Retry-After": "5" }); // pause until 5.4 s
        }
        return reply({ ok: true });
      });
      const base = "/d2l/api/lp/1.62/users/";

      const requests = [c.get(base + "c"), c.get(base + "a")];
      await vi.advanceTimersByTimeAsync(100); // b arrives after a's 429, before c's
      requests.push(c.get(base + "b"));
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.all(requests);

      expect(sentAt.get("b")).toBeGreaterThanOrEqual(5400);
    });

    it("lets a caller that aborts while a pause is in force stop waiting at once", async () => {
      const c = await client({ maxConcurrent: 1, retry: { jitter: () => 0 } });
      let first = true;
      fetchMock.mockImplementation(async () => {
        if (first) {
          first = false;
          return reply({}, 429, { "Retry-After": "3" });
        }
        return reply({ ok: true });
      });
      void c.get("/d2l/api/lp/1.62/users/a").catch(() => {});
      await vi.advanceTimersByTimeAsync(50);
      const controller = new AbortController();
      let outcome = "waiting";
      c.get("/d2l/api/lp/1.62/users/b", { signal: controller.signal }).then(
        () => { outcome = "resolved"; },
        (error) => { outcome = `rejected: ${error.message}`; },
      );
      await vi.advanceTimersByTimeAsync(100);

      controller.abort(new Error("user cancelled"));
      await vi.advanceTimersByTimeAsync(10);

      expect(outcome).toBe("rejected: user cancelled");
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/users/b"))).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
    });

    it("lets a caller that aborts while queued for a slot stop waiting at once, and never send", async () => {
      const c = await client({ maxConcurrent: 1 });
      const gate = new Promise<void>((resolve) => setTimeout(resolve, 60_000));
      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).endsWith("/users/a")) await gate;
        return reply({ ok: true });
      });
      const slow = c.get("/d2l/api/lp/1.62/users/a");
      await vi.advanceTimersByTimeAsync(10);
      const controller = new AbortController();
      let outcome = "waiting";
      c.get("/d2l/api/lp/1.62/users/b", { signal: controller.signal }).then(
        () => { outcome = "resolved"; },
        (error) => { outcome = `rejected: ${error.message}`; },
      );
      await vi.advanceTimersByTimeAsync(100);

      controller.abort(new Error("user cancelled"));
      await vi.advanceTimersByTimeAsync(10);

      expect(outcome).toBe("rejected: user cancelled");
      await vi.advanceTimersByTimeAsync(60_000);
      await slow;
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/users/b"))).toBe(false);
    });
  });

  it("does not hold other requests for a Retry-After too long to wait out", async () => {
    const sleep = vi.fn(async () => {});
    const c = await client({ maxConcurrent: 1, retry: { sleep, jitter: () => 0 } });
    fetchMock
      .mockResolvedValueOnce(reply({}, 429, { "Retry-After": "3600" }))
      .mockResolvedValueOnce(reply({ ok: true }));

    await expect(c.get("/d2l/api/lp/1.62/users/a")).rejects.toMatchObject({ retryAfter: 3600 });
    await expect(c.get("/d2l/api/lp/1.62/users/b")).resolves.toEqual({ ok: true });
    expect(sleep).not.toHaveBeenCalled();
  });
});
