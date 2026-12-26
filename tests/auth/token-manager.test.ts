import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { TokenManager } from "../../src/auth/token-manager.js";
import { SessionStore } from "../../src/auth/session-store.js";
import type { TokenData } from "../../src/types/index.js";
import type { mintAccessToken } from "../../src/auth/token-mint.js";
import { TokenRefreshError } from "../../src/api/errors.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

type MintFn = typeof mintAccessToken;

// Session encryption has separate integration coverage. No unit test should
// access the developer's native credential store.
vi.mock("../../src/auth/session-store.js", () => {
  const sessions = new Map<string, TokenData>();
  return { SessionStore: class {
    constructor(private dir: string) {}
    async load() { return sessions.get(this.dir) ?? null; }
    async save(token: TokenData) { sessions.set(this.dir, structuredClone(token)); }
    async clear() { sessions.delete(this.dir); }
    async saveIfCurrent(token: TokenData, expected: TokenData) {
      if (JSON.stringify(await this.load()) !== JSON.stringify(expected)) return false;
      await this.save(token);
      return true;
    }
    async clearIfCurrent(expected: TokenData) {
      if (JSON.stringify(await this.load()) !== JSON.stringify(expected)) return false;
      await this.clear();
      return true;
    }
  } };
});

describe("TokenManager", () => {
  let testDir: string;
  let tokenManager: TokenManager;

  beforeEach(() => {
    testDir = path.join(os.tmpdir(), `token-manager-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    tokenManager = new TokenManager(testDir);
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
  });

  // Minutes relative to now. The refresh buffer is five minutes.
  function browserToken(accessToken: string, expiresIn = 60, captured = 0): TokenData {
    return {
      accessToken, source: "browser",
      capturedAt: Date.now() + captured * 60_000,
      expiresAt: Date.now() + expiresIn * 60_000,
    };
  }

  const stored = () => new SessionStore(testDir);
  const freshManager = () => new TokenManager(testDir);

  describe("getToken", () => {
    it("returns null when no token cached and no session file", async () => {
      expect(await tokenManager.getToken()).toBeNull();
    });

    it.each([
      ["returns null for expired token", "expired-token", -60, -120],
      ["returns null for token expiring within refresh buffer", "soon-to-expire", 4, 0],
    ] as const)("%s", async (_, name, expires, captured) => {
      await tokenManager.setToken(browserToken(name, expires, captured));
      expect(await tokenManager.getToken()).toBeNull();
    });

    it("loads from session store if not in memory", async () => {
      const token = browserToken("stored-token", 10);
      await stored().save(token);
      expect(await freshManager().getToken()).toEqual(token);
    });
  });

  describe("setToken", () => {
    it.each([
      ["caches token in memory", "cached-token", () => tokenManager],
      ["persists token to session store", "persisted-token", freshManager],
    ] as const)("%s", async (_, name, reader) => {
      const token = browserToken(name);
      await tokenManager.setToken(token);
      expect(await reader().getToken()).toEqual(token);
    });
  });

  describe("isValid", () => {
    it.each([
      ["returns false for expired tokens", "expired", -60, -120, false],
      ["returns false for tokens expiring within buffer", "soon-expired", 4, 0, false],
      ["returns true for tokens with sufficient time", "valid", 10, 0, true],
    ] as const)("%s", (_, name, expires, captured, valid) => {
      expect(tokenManager.isValid(browserToken(name, expires, captured))).toBe(valid);
    });
  });

  describe("clearToken", () => {
    it("removes from memory and disk", async () => {
      const token = browserToken("to-be-cleared");
      await tokenManager.setToken(token);
      expect(await tokenManager.getToken()).toEqual(token);
      await tokenManager.clearToken();
      expect(await tokenManager.getToken()).toBeNull();
      expect(await freshManager().getToken()).toBeNull();
    });
  });

  describe("needsRefresh", () => {
    it("returns true when no valid token available", async () => {
      expect(await tokenManager.needsRefresh()).toBe(true);
    });

    it.each([
      ["returns true when token is expired", "expired", -60, -120, true],
      ["returns false when valid token exists", "valid", 10, 0, false],
    ] as const)("%s", async (_, name, expires, captured, refresh) => {
      await tokenManager.setToken(browserToken(name, expires, captured));
      expect(await tokenManager.needsRefresh()).toBe(refresh);
    });
  });

  describe("minting from the session cookie", () => {
    const BASE_URL = "https://purdue.brightspace.com";
    const TOKEN_TTL = 3600;

    /** An expired token that still carries the material needed to mint. */
    const expiredWithCookies = (): TokenData => ({
      ...browserToken("stale-jwt", -60, -120),
      tenantOrigin: BASE_URL,
      cookieHeader: "d2lSessionVal=aaa; d2lSecureSessionVal=bbb",
      csrfToken: "xsrf-123",
    });

    const makeManager = (mint: MintFn) =>
      new TokenManager({ sessionDir: testDir, baseUrl: BASE_URL, tokenTtl: TOKEN_TTL, mint });

    async function withExpiredSession(mint: MintFn) {
      const manager = makeManager(mint);
      await manager.setToken(expiredWithCookies());
      return manager;
    }

    const successfulMint = (accessToken = "fresh-jwt") =>
      vi.fn<MintFn>(async () => ({ ok: true, accessToken } as const));

    it("mints a fresh token when the stored one expired", async () => {
      const stale = expiredWithCookies();
      const mint = successfulMint();
      const manager = makeManager(mint);
      await manager.setToken(stale);

      const before = Date.now();
      const retrieved = await manager.getToken();

      expect(mint).toHaveBeenCalledTimes(1);
      expect(mint.mock.calls[0][0]).toMatchObject({
        baseUrl: BASE_URL,
        cookieHeader: stale.cookieHeader,
        csrfToken: stale.csrfToken,
      });
      expect(retrieved?.accessToken).toBe("fresh-jwt");
      expect(retrieved?.expiresAt).toBeGreaterThanOrEqual(before + TOKEN_TTL * 1000);
      expect(retrieved?.cookieHeader).toBe(stale.cookieHeader);
      expect(retrieved?.csrfToken).toBe(stale.csrfToken);
    });

    it("carries uniqueName/displayName through a cookie-mint refresh", async () => {
      const stale = { ...expiredWithCookies(), uniqueName: "jdoe", displayName: "Jane Doe" };
      const mint = successfulMint();
      const manager = makeManager(mint);
      await manager.setToken(stale);

      const retrieved = await manager.getToken();

      expect(retrieved?.uniqueName).toBe("jdoe");
      expect(retrieved?.displayName).toBe("Jane Doe");
      expect(await stored().load()).toMatchObject({ uniqueName: "jdoe", displayName: "Jane Doe" });
    });

    it("persists the minted token to the session store", async () => {
      const manager = await withExpiredSession(successfulMint());
      await manager.getToken();

      const persisted = await stored().load();
      expect(persisted?.accessToken).toBe("fresh-jwt");
      expect(persisted?.csrfToken).toBe("xsrf-123");
    });

    it("does not mint when the expired token carries no session material", async () => {
      const mint = successfulMint();
      const manager = makeManager(mint);
      await manager.setToken(browserToken("stale-jwt", -60, -120));
      expect(await manager.getToken()).toBeNull();
      expect(mint).not.toHaveBeenCalled();
    });

    it("does not mint when no base URL is configured", async () => {
      const mint = successfulMint();
      const manager = new TokenManager({ sessionDir: testDir, mint });
      await manager.setToken(expiredWithCookies());

      expect(await manager.getToken()).toBeNull();
      expect(mint).not.toHaveBeenCalled();
    });

    it("clears the store when the session itself has expired", async () => {
      const mint = vi.fn(async () => ({ ok: false, reason: "sessionExpired" }) as const);
      const manager = await withExpiredSession(mint);

      expect(await manager.getToken()).toBeNull();
      expect(await stored().load()).toBeNull();
    });

    it("keeps the stored token on a transport failure", async () => {
      const mint = vi.fn(async () => ({ ok: false, reason: "transport", detail: "HTTP 503" }) as const);
      const manager = await withExpiredSession(mint);

      await expect(manager.getToken()).rejects.toBeInstanceOf(TokenRefreshError);
      expect(await stored().load()).not.toBeNull();
    });

    it("mints once for two concurrent getToken calls", async () => {
      let resolveMint: (value: { ok: true; accessToken: string }) => void = () => {};
      const mint = vi.fn(
        () =>
          new Promise<{ ok: true; accessToken: string }>((resolve) => {
            resolveMint = resolve;
          })
      );
      const manager = makeManager(mint as unknown as MintFn);
      await manager.setToken(expiredWithCookies());

      const both = Promise.all([manager.getToken(), manager.getToken()]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      resolveMint({ ok: true, accessToken: "fresh-jwt" });
      const [first, second] = await both;

      expect(mint).toHaveBeenCalledTimes(1);
      expect(first?.accessToken).toBe("fresh-jwt");
      expect(second?.accessToken).toBe("fresh-jwt");
    });

    it("prefers newly persisted cookie material over stale cached cookies", async () => {
      const mint = successfulMint();
      const manager = await withExpiredSession(mint);
      await stored().save({ ...expiredWithCookies(), cookieHeader: "d2lSessionVal=newer" });

      await manager.getToken();

      expect(mint).toHaveBeenCalledWith(expect.objectContaining({ cookieHeader: "d2lSessionVal=newer" }));
    });

    it.each(["success", "sessionExpired", "transport"] as const)(
      "preserves another process's new login when an old mint returns %s", async (outcome) => {
        const current = { ...expiredWithCookies(), accessToken: "other-process-jwt", expiresAt: Date.now() + 3600000 };
        const mint = vi.fn(async () => {
          await stored().save(current);
          return outcome === "success" ? { ok: true, accessToken: "obsolete-mint" } as const :
            { ok: false, reason: outcome } as const;
        });
        const manager = await withExpiredSession(mint);

        expect(await manager.getToken()).toEqual(current);
        expect(await stored().load()).toEqual(current);
      },
    );

    it("refreshes a rejected JWT even when its local expiry is still in the future", async () => {
      const mint = successfulMint("replacement-jwt");
      const manager = makeManager(mint);
      const stale = { ...expiredWithCookies(), expiresAt: Date.now() + 3600000 };
      await manager.setToken(stale);

      expect((await manager.getToken(stale.accessToken))?.accessToken).toBe("replacement-jwt");
      expect(mint).toHaveBeenCalledTimes(1);
    });

    it("reloads a new stored JWT when a cached JWT is rejected", async () => {
      const mint = successfulMint("unused");
      const manager = makeManager(mint);
      const old = { ...expiredWithCookies(), expiresAt: Date.now() + 3600000 };
      const next = { ...old, accessToken: "other-process" };
      await manager.setToken(old);
      await stored().save(next);

      expect(await manager.getToken(old.accessToken)).toEqual(next);
      expect(mint).not.toHaveBeenCalled();
    });

    it.each([undefined, "https://another-school.example"])(
      "never returns or mints saved credentials bound to %s for the configured school", async tenantOrigin => {
        const mint = successfulMint("must-not-mint");
        const manager = makeManager(mint);
        const foreign = { ...expiredWithCookies(), tenantOrigin, expiresAt: Date.now() + 3600000 };
        await manager.setToken(foreign);

        expect(await manager.getToken()).toBeNull();
        expect(await stored().load()).toEqual(foreign);
        expect(mint).not.toHaveBeenCalled();
      },
    );

    it("binds refreshed JWTs to the validated school origin", async () => {
      const manager = await withExpiredSession(successfulMint());
      expect((await manager.getToken())?.tenantOrigin).toBe(BASE_URL);
    });

    it("surfaces unexpected mint exceptions without discarding session material", async () => {
      const manager = makeManager(vi.fn(async () => { throw new Error("connection reset"); }));
      const stale = expiredWithCookies();
      await manager.setToken(stale);

      await expect(manager.getToken()).rejects.toBeInstanceOf(TokenRefreshError);
      expect(await stored().load()).toEqual(stale);
    });

    it("still accepts the positional session directory constructor", async () => {
      const positional = new TokenManager(testDir);
      const validToken = browserToken("valid", 10);
      await positional.setToken(validToken);

      expect(await positional.getToken()).toEqual(validToken);
    });
  });
});

