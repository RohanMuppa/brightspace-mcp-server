/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { D2LApiClient } from "../../src/api/client.js";
import { fileVersionCache, versionCacheFileName, VERSION_CACHE_TTL_MS } from "../../src/api/version-cache.js";
import type { TokenManager } from "../../src/auth/token-manager.js";

// The test setup replaces the file cache with an in-memory one; this file tests the real one.
vi.unmock("../../src/api/version-cache.js");

/**
 * A new runtime may reuse the API versions the last one found, so it skips a
 * request. The saved answer only ever stands in for a request that would have
 * succeeded: anything doubtful (old, for another host, unreadable) is ignored
 * and Brightspace is asked as before.
 */

const BASE_URL = "https://purdue.brightspace.com";
const OTHER_URL = "https://other.brightspace.com";
const VERSIONS_URL = `${BASE_URL}/d2l/api/versions/`;
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

describe("the saved API versions", () => {
  let dir: string;
  const file = () => join(dir, versionCacheFileName(BASE_URL));
  const write = (value: unknown) => writeFileSync(file(), typeof value === "string" ? value : JSON.stringify(value));
  const saved = (overrides: Record<string, unknown> = {}) => ({ origin: BASE_URL, lp: "1.64", le: "1.100", savedAt: NOW - 60_000, ...overrides });
  const cache = (baseUrl = BASE_URL) => fileVersionCache(dir, baseUrl, () => NOW);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bs-version-cache-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads back what it saved, for the same host", async () => {
    await cache().save({ lp: "1.64", le: "1.100" });

    expect(await cache().load()).toEqual({ lp: "1.64", le: "1.100" });
  });

  it("saves only the host, the two versions and the time", async () => {
    await cache().save({ lp: "1.64", le: "1.100" });

    expect(JSON.parse(readFileSync(file(), "utf-8"))).toEqual({ origin: BASE_URL, lp: "1.64", le: "1.100", savedAt: NOW });
  });

  it("keeps each school in its own file, so two schools sharing a folder never overwrite each other", async () => {
    expect(versionCacheFileName(BASE_URL)).not.toBe(versionCacheFileName(OTHER_URL));
    await cache(BASE_URL).save({ lp: "1.64", le: "1.100" });
    await cache(OTHER_URL).save({ lp: "1.70", le: "1.110" });

    expect(await cache(BASE_URL).load()).toEqual({ lp: "1.64", le: "1.100" });
    expect(await cache(OTHER_URL).load()).toEqual({ lp: "1.70", le: "1.110" });
  });

  it("forgets the saved answer when cleared, and clearing nothing is fine", async () => {
    await cache().clear();
    await cache().save({ lp: "1.64", le: "1.100" });
    await cache().clear();

    expect(await cache().load()).toBeUndefined();
  });

  it("answers nothing when no file was saved", async () => {
    expect(await cache().load()).toBeUndefined();
  });

  it.each([
    ["older than a day", saved({ savedAt: NOW - VERSION_CACHE_TTL_MS - 1 })],
    ["from a clock that was ahead", saved({ savedAt: NOW + 3_600_000 })],
    ["saved for another host", saved({ origin: OTHER_URL })],
    ["with no host", saved({ origin: undefined })],
    ["with a version that is not a number", saved({ lp: "latest" })],
    ["with a version that is not text", saved({ le: 1.1 })],
    ["with a missing version", saved({ lp: undefined })],
    ["with no time", saved({ savedAt: undefined })],
    ["with a time that is not a number", saved({ savedAt: "yesterday" })],
    ["that is not an object", "null"],
    ["that is not JSON", "{not json"],
    ["that is empty", ""],
  ])("ignores a saved answer %s", async (_why, content) => {
    write(content);

    expect(await cache().load()).toBeUndefined();
  });

  it("still serves an answer a minute short of a day old", async () => {
    write(saved({ savedAt: NOW - VERSION_CACHE_TTL_MS + 60_000 }));

    expect(await cache().load()).toEqual({ lp: "1.64", le: "1.100" });
  });

  it("does not throw when the folder cannot be written", async () => {
    rmSync(dir, { recursive: true, force: true });

    await expect(cache().save({ lp: "1.64", le: "1.100" })).resolves.toBeUndefined();
    expect(await cache().load()).toBeUndefined();
  });

  it("keeps nothing for a base URL that does not parse", async () => {
    const broken = fileVersionCache(dir, "not a url", () => NOW);

    await broken.save({ lp: "1.64", le: "1.100" });

    expect(await broken.load()).toBeUndefined();
    expect(() => readFileSync(file())).toThrow();
  });
});

describe("a client with saved API versions", () => {
  let dir: string;
  let originalFetch: typeof global.fetch;
  let fetched: string[];
  let versionsAnswer: () => unknown;
  let otherAnswer: ((url: string) => unknown) | undefined;
  const now = () => Date.now();

  const tokenManager = {
    async getToken() {
      return { accessToken: "jwt", capturedAt: Date.now(), expiresAt: Date.now() + 3_600_000, source: "browser" };
    },
  } as unknown as TokenManager;

  const json = (body: unknown, status = 200) => ({
    ok: status < 400,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  });

  // The client saves in the background; the folder must outlive that write, or the delete fails with ENOTEMPTY.
  let clients: D2LApiClient[];
  const track = (made: D2LApiClient) => {
    clients.push(made);
    return made;
  };
  const client = () => track(new D2LApiClient({
    baseUrl: BASE_URL,
    tokenManager,
    retry: { maxAttempts: 1 },
    versionCache: fileVersionCache(dir, BASE_URL, now),
  }));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bs-version-client-"));
    clients = [];
    fetched = [];
    otherAnswer = undefined;
    versionsAnswer = () => json([{ ProductCode: "lp", LatestVersion: "1.70" }, { ProductCode: "le", LatestVersion: "1.110" }]);
    originalFetch = global.fetch;
    global.fetch = vi.fn(async (url: string) => {
      fetched.push(url);
      return url === VERSIONS_URL ? versionsAnswer() : (otherAnswer?.(url) ?? json({ ok: true }));
    }) as unknown as typeof global.fetch;
  });
  afterEach(async () => {
    global.fetch = originalFetch;
    await Promise.all(clients.map((made) => made.versionCacheSettled()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("asks Brightspace the first time, and saves the answer", async () => {
    await expect(client().ensureVersions()).resolves.toEqual({ lp: "1.70", le: "1.110" });

    expect(fetched).toEqual([VERSIONS_URL]);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(join(dir, versionCacheFileName(BASE_URL)), "utf-8"))).toMatchObject({ lp: "1.70", le: "1.110", origin: BASE_URL }));
  });

  it("does not ask again on the next start, and builds paths from the saved versions", async () => {
    writeFileSync(join(dir, versionCacheFileName(BASE_URL)), JSON.stringify({ origin: BASE_URL, lp: "1.64", le: "1.100", savedAt: Date.now() - 1_000 }));
    const second = client();

    await second.get(second.lp("/users/whoami"));

    expect(fetched).toEqual([`${BASE_URL}/d2l/api/lp/1.64/users/whoami`]);
  });

  it("asks Brightspace again when the saved answer is more than a day old, and replaces it", async () => {
    writeFileSync(join(dir, versionCacheFileName(BASE_URL)), JSON.stringify({ origin: BASE_URL, lp: "1.64", le: "1.100", savedAt: Date.now() - VERSION_CACHE_TTL_MS - 1_000 }));

    await expect(client().ensureVersions()).resolves.toEqual({ lp: "1.70", le: "1.110" });

    expect(fetched).toEqual([VERSIONS_URL]);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(join(dir, versionCacheFileName(BASE_URL)), "utf-8"))).toMatchObject({ lp: "1.70", le: "1.110" }));
  });

  it("asks Brightspace when the saved answer is garbage", async () => {
    writeFileSync(join(dir, versionCacheFileName(BASE_URL)), "\u0000\u0000 not json");

    await expect(client().ensureVersions()).resolves.toEqual({ lp: "1.70", le: "1.110" });

    expect(fetched).toEqual([VERSIONS_URL]);
  });

  it("never turns a failed request into an answer: a refused discovery still fails, and saves nothing", async () => {
    versionsAnswer = () => json({}, 503);

    await expect(client().ensureVersions()).rejects.toThrow(/status 503/);

    expect(() => readFileSync(join(dir, versionCacheFileName(BASE_URL)))).toThrow();
  });

  it("uses no saved answer when the client is given no cache", async () => {
    writeFileSync(join(dir, versionCacheFileName(BASE_URL)), JSON.stringify({ origin: BASE_URL, lp: "1.64", le: "1.100", savedAt: Date.now() }));
    const plain = new D2LApiClient({ baseUrl: BASE_URL, tokenManager, retry: { maxAttempts: 1 } });

    await expect(plain.ensureVersions()).resolves.toEqual({ lp: "1.70", le: "1.110" });

    expect(fetched).toEqual([VERSIONS_URL]);
  });

  describe("when the disk is slow", () => {
    const withCache = (cache: Partial<ReturnType<typeof fileVersionCache>>) => new D2LApiClient({
      baseUrl: BASE_URL,
      tokenManager,
      retry: { maxAttempts: 1 },
      versionCache: { load: async () => undefined, save: async () => {}, clear: async () => {}, ...cache },
    });

    it("asks Brightspace when reading the saved answer takes longer than a quarter of a second", async () => {
      const slow = withCache({ load: () => new Promise(resolve => setTimeout(() => resolve({ lp: "1.64", le: "1.100" }), 1_500)) });
      const started = Date.now();

      await expect(slow.ensureVersions()).resolves.toEqual({ lp: "1.70", le: "1.110" });

      expect(Date.now() - started).toBeLessThan(1_000);
      expect(fetched).toEqual([VERSIONS_URL]);
    });

    it("asks Brightspace when reading the saved answer never finishes", async () => {
      const hung = withCache({ load: () => new Promise<never>(() => {}) });

      await expect(hung.ensureVersions()).resolves.toEqual({ lp: "1.70", le: "1.110" });

      expect(fetched).toEqual([VERSIONS_URL]);
    });

    it("uses a saved answer that arrives within the wait", async () => {
      const quick = withCache({ load: () => new Promise(resolve => setTimeout(() => resolve({ lp: "1.64", le: "1.100" }), 50)) });

      await expect(quick.ensureVersions()).resolves.toEqual({ lp: "1.64", le: "1.100" });

      expect(fetched).toEqual([]);
    });

    it("does not wait for the write: a save that never finishes does not hold up the request", async () => {
      const stuck = withCache({ save: () => new Promise<void>(() => {}) });

      await expect(stuck.ensureVersions()).resolves.toEqual({ lp: "1.70", le: "1.110" });
    });
  });

  describe("when Brightspace refuses a request built from the saved versions", () => {
    const saveOldVersions = () => writeFileSync(join(dir, versionCacheFileName(BASE_URL)), JSON.stringify({ origin: BASE_URL, lp: "1.64", le: "1.100", savedAt: Date.now() - 1_000 }));
    const savedFile = () => join(dir, versionCacheFileName(BASE_URL));
    const refuse = (status: number, body: string) => {
      otherAnswer = (url: string) => (url.includes("/lp/1.64/") ? { ...json({ message: body }, status), text: async () => body } : undefined);
    };

    it("deletes the saved file and discovers again for the next request", async () => {
      saveOldVersions();
      refuse(404, "Not Found");
      const first = client();

      await expect(first.get(first.lp("/users/whoami"))).rejects.toMatchObject({ status: 404 });
      await first.versionCacheSettled();

      expect(() => readFileSync(savedFile())).toThrow();
      await expect(first.get(first.lp("/users/whoami"))).resolves.toEqual({ ok: true });
      expect(fetched).toEqual([`${BASE_URL}/d2l/api/lp/1.64/users/whoami`, VERSIONS_URL, `${BASE_URL}/d2l/api/lp/1.70/users/whoami`]);
      await first.versionCacheSettled();
      expect(JSON.parse(readFileSync(savedFile(), "utf-8"))).toMatchObject({ lp: "1.70", le: "1.110" });
    });

    it("does the same for a 400 that says the version is not supported", async () => {
      saveOldVersions();
      refuse(400, "API version 1.64 is not supported");
      const first = client();

      await expect(first.get(first.lp("/users/whoami"))).rejects.toMatchObject({ status: 400 });
      await first.versionCacheSettled();

      expect(() => readFileSync(savedFile())).toThrow();
    });

    it("leaves the saved file alone for a 404 on versions this process discovered itself", async () => {
      versionsAnswer = () => json([{ ProductCode: "lp", LatestVersion: "1.64" }, { ProductCode: "le", LatestVersion: "1.100" }]);
      refuse(404, "Not Found");
      const fresh = client();

      await expect(fresh.get(fresh.lp("/users/whoami"))).rejects.toMatchObject({ status: 404 });
      await fresh.versionCacheSettled();

      expect(JSON.parse(readFileSync(savedFile(), "utf-8"))).toMatchObject({ lp: "1.64", le: "1.100" });
      await expect(fresh.get(fresh.lp("/users/other"))).rejects.toMatchObject({ status: 404 });
      expect(fetched.filter(url => url === VERSIONS_URL)).toHaveLength(1);
    });

    it("leaves the saved file alone for a 400 that does not mention the version", async () => {
      saveOldVersions();
      refuse(400, "Bad request");
      const first = client();

      await expect(first.get(first.lp("/users/whoami"))).rejects.toMatchObject({ status: 400 });
      await first.versionCacheSettled();

      expect(JSON.parse(readFileSync(savedFile(), "utf-8"))).toMatchObject({ lp: "1.64" });
    });

    it("rediscovers once, not on every 404 that follows", async () => {
      saveOldVersions();
      refuse(404, "Not Found");
      const first = client();

      await expect(first.get(first.lp("/a"))).rejects.toMatchObject({ status: 404 });
      await expect(first.get(first.lp("/b"))).resolves.toEqual({ ok: true });
      await expect(first.get(first.lp("/c"))).resolves.toEqual({ ok: true });

      expect(fetched.filter(url => url === VERSIONS_URL)).toHaveLength(1);
    });
  });
});
