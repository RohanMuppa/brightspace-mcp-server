import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TTLCache } from "../../src/api/cache.js";
import { D2LApiClient } from "../../src/api/client.js";
import type { TokenManager } from "../../src/auth/token-manager.js";

const wall = Date.UTC(2026, 11, 1, 12, 0, 0);
const origin = "https://fixture.invalid";
const path = "/d2l/api/le/1.100/42/fixture/";
let cache: TTLCache<string>;
let client: D2LApiClient | undefined;
let fetcher: ReturnType<typeof vi.fn>;
let getToken: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  vi.setSystemTime(wall);
  cache = new TTLCache<string>();
  client = undefined;
  fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  client?.clearCache();
  cache.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Use only a fake, non-school endpoint and inert token dependency. Already
// resolved paths do not need discovery; the finite requests never exhaust the
// existing rate limiter, even after the small backwards clock correction.
function makeClient() {
  getToken = vi.fn(async () => ({
    accessToken: "fixture-token", source: "browser" as const,
    capturedAt: wall, expiresAt: wall + 60_000,
  }));
  client = new D2LApiClient({
    baseUrl: origin,
    tokenManager: { getToken, sessionChanged: async () => false } as unknown as TokenManager,
  });
  for (const body of ["old", "fresh", "uncached"]) {
    fetcher.mockResolvedValueOnce({
      ok: true, status: 200, text: async () => JSON.stringify(body),
    });
  }
  return client;
}

function trace(count: number) {
  expect(fetcher.mock.calls.map(([url, options]) => [url, options.method]))
    .toEqual(Array.from({ length: count }, () => [origin + path, "GET"]));
  expect(getToken).toHaveBeenCalledTimes(count);
}

describe("cache freshness follows elapsed time rather than the wall clock", () => {
  it("keeps elapsed age after a backwards wall-clock correction", () => {
    cache.set("key", "value", 3000);
    vi.advanceTimersByTime(1100);
    vi.setSystemTime(wall - 60_000);
    expect(cache.has("key")).toBe(true);
    expect(cache.ageOf("key")).toBe(1100);
  });

  it("keeps elapsed age after a forwards wall-clock correction", () => {
    cache.set("key", "value", 3000);
    vi.advanceTimersByTime(500);
    vi.setSystemTime(wall + 60_000);
    expect(cache.has("key")).toBe(true);
    expect(cache.ageOf("key")).toBe(500);
  });

  it("refetches for the shorter TTL reader despite a backwards correction", async () => {
    const c = makeClient();
    expect(await c.get(path, { ttl: 3000 })).toBe("old");
    vi.advanceTimersByTime(1100);
    vi.setSystemTime(wall + 900);
    expect(c.cacheSize).toBe(1);
    expect(await c.get(path, { ttl: 1000 })).toBe("fresh");
    expect(await c.get(path, { ttl: 3000 })).toBe("fresh");
    trace(2);
    expect(c.stats()).toMatchObject({ cacheHits: 1, cacheMisses: 2 });
  });

  it("keeps a fresh entry for the shorter TTL reader despite a forwards correction", async () => {
    const c = makeClient();
    expect(await c.get(path, { ttl: 3000 })).toBe("old");
    vi.advanceTimersByTime(500);
    vi.setSystemTime(wall + 2000);
    expect(c.cacheSize).toBe(1);
    expect(await c.get(path, { ttl: 1000 })).toBe("old");
    expect(await c.get(path, { ttl: 3000 })).toBe("old");
    trace(1);
    expect(c.stats()).toMatchObject({ cacheHits: 2, cacheMisses: 1 });
  });

  it("keeps the reader TTL boundary inclusive and zero TTL uncached", async () => {
    const c = makeClient();
    expect(await c.get(path, { ttl: 3000 })).toBe("old");
    vi.advanceTimersByTime(1000);
    expect(await c.get(path, { ttl: 1000 })).toBe("old");
    vi.advanceTimersByTime(1);
    expect(await c.get(path, { ttl: 1000 })).toBe("fresh");
    expect(await c.get(path, { ttl: 0 })).toBe("uncached");
    expect(await c.get(path, { ttl: 3000 })).toBe("fresh");
    trace(3);
    expect(c.stats()).toMatchObject({ cacheHits: 2, cacheMisses: 2 });
  });

  it("keeps overwrite and timer expiry behavior across clock corrections", () => {
    cache.set("key", "old", 1000);
    vi.advanceTimersByTime(400);
    vi.setSystemTime(wall + 60_000);
    cache.set("key", "new", 2000);
    expect(cache.ageOf("key")).toBe(0);
    vi.advanceTimersByTime(600);
    vi.setSystemTime(wall - 60_000);
    expect(cache.get("key")).toBe("new");
    vi.advanceTimersByTime(1399);
    expect(cache.has("key")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(cache.has("key")).toBe(false);
    expect(cache.ageOf("key")).toBeUndefined();
  });

  it("keeps zero-TTL timer and deleted/missing entries unchanged", () => {
    expect(cache.ageOf("missing")).toBeUndefined();
    cache.set("zero", "value", 0);
    expect(cache.ageOf("zero")).toBe(0);
    vi.advanceTimersByTime(1);
    expect(cache.has("zero")).toBe(false);
    expect(cache.ageOf("zero")).toBeUndefined();
    cache.set("removed", "value", 3000);
    expect(cache.delete("removed")).toBe(true);
    expect(cache.ageOf("removed")).toBeUndefined();
  });
});
