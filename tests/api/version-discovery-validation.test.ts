import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { discoverVersions } from "../../src/api/version-discovery.js";
import { NetworkError } from "../../src/api/errors.js";
import type { TokenManager } from "../../src/auth/token-manager.js";

const baseUrl = "https://fixture.invalid";
const url = baseUrl + "/d2l/api/versions/";
const valid = { lp: "1.64", le: "1.100" };
const row = (product: string, version: unknown) => ({ ProductCode: product, LatestVersion: version });
const good = [row("lp", valid.lp), row("le", valid.le)];
const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
let fetcher: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function expectVersionReads(count: number) {
  expect(fetcher.mock.calls.map(([requested]) => requested)).toEqual(Array.from({ length: count }, () => url));
  for (const [, options] of fetcher.mock.calls) {
    expect(options).toMatchObject({ signal: expect.any(AbortSignal), headers: { "User-Agent": expect.stringContaining("Mozilla") } });
  }
}

async function invalidThenValid(payload: unknown, product: "LP" | "LE") {
  // Failure to discover versions is separate from signing in. The client must
  // never ask for a token, save an invalid result, or keep a rejected latch.
  const getToken = vi.fn(async () => { throw new Error("fixture unexpected token read"); });
  const cache = {
    load: vi.fn(async () => undefined),
    save: vi.fn(async (_versions: unknown) => {}),
    clear: vi.fn(async () => {}),
  };
  const client = new D2LApiClient({
    baseUrl, tokenManager: { getToken } as unknown as TokenManager, versionCache: cache,
  });
  fetcher.mockResolvedValueOnce(reply(payload)).mockResolvedValueOnce(reply(good));
  const first = await Promise.allSettled([client.ensureVersions(), client.ensureVersions()]);
  for (const result of first) {
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.reason).toBeInstanceOf(NetworkError);
      expect(result.reason.message).toContain(product === "LP"
        ? "LP (Learning Platform) version is invalid in /d2l/api/versions/ response"
        : "LE (Learning Environment) version is invalid in /d2l/api/versions/ response");
    }
  }
  await client.versionCacheSettled();
  expectVersionReads(1);
  expect(cache.load).toHaveBeenCalledTimes(1);
  expect(cache.save).not.toHaveBeenCalled();
  expect(cache.clear).not.toHaveBeenCalled();
  expect(() => client.apiVersions).toThrow("have not been discovered yet");

  expect(await client.ensureVersions()).toEqual(valid);
  await client.versionCacheSettled();
  expectVersionReads(2);
  expect(cache.load).toHaveBeenCalledTimes(2);
  expect(cache.save.mock.calls).toEqual([[valid]]);
  expect(cache.clear).not.toHaveBeenCalled();
  expect(client.apiVersions).toEqual(valid);
  expect(getToken).not.toHaveBeenCalled();
}

describe("discovery validates versions before saving or latching them", () => {
  it("rejects a missing LP version and rediscovers on the next call", async () => {
    await invalidThenValid([{ ProductCode: "lp" }, good[1]], "LP");
  });

  it("rejects a numeric LE version and rediscovers on the next call", async () => {
    await invalidThenValid([good[0], row("le", 1.1)], "LE");
  });

  it("rejects a null LP version and rediscovers on the next call", async () => {
    await invalidThenValid([row("lp", null), good[1]], "LP");
  });

  it("rejects an empty LE version and rediscovers on the next call", async () => {
    await invalidThenValid([good[0], row("le", "")], "LE");
  });

  it("rejects a non-version string and rediscovers on the next call", async () => {
    await invalidThenValid([row("lp", "latest"), good[1]], "LP");
  });

  it("keeps first-row selection when a later duplicate has a valid version", async () => {
    await invalidThenValid([row("lp", "12345.1"), ...good], "LP");
  });

  it("retains valid numeric version strings and the first matching product rows", async () => {
    const replies = [
      { payload: [row("other", null), ...good, row("lp", "9.9"), row("le", "8.8")], result: valid },
      { payload: [row("le", "9999.9999"), row("other", ""), row("lp", "0001.0020")], result: { lp: "0001.0020", le: "9999.9999" } },
    ];
    for (const entry of replies) {
      fetcher.mockResolvedValueOnce(reply(entry.payload));
      await expect(discoverVersions(baseUrl)).resolves.toEqual(entry.result);
    }
    expectVersionReads(2);
  });

  it("retains missing product and HTTP status errors", async () => {
    for (const entry of [
      { payload: [good[1]], status: 200, message: "LP (Learning Platform) version not found" },
      { payload: [good[0]], status: 200, message: "LE (Learning Environment) version not found" },
      { payload: null, status: 503, message: "Version discovery failed with status 503" },
    ]) {
      fetcher.mockResolvedValueOnce(reply(entry.payload, entry.status));
      await expect(discoverVersions(baseUrl)).rejects.toMatchObject({ name: "NetworkError", message: expect.stringContaining(entry.message) });
    }
    expectVersionReads(3);
  });

  it("retains the NetworkError for unreadable response containers", async () => {
    fetcher.mockResolvedValueOnce(reply(null)).mockResolvedValueOnce({
      ok: true, status: 200, json: async () => { throw new Error("fixture malformed response"); },
    });
    await expect(discoverVersions(baseUrl)).rejects.toBeInstanceOf(NetworkError);
    await expect(discoverVersions(baseUrl)).rejects.toMatchObject({ name: "NetworkError", message: expect.stringContaining("Failed to discover API versions: fixture malformed response") });
    expectVersionReads(2);
  });
});
