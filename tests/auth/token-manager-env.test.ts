import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { BASE_URL, COOKIE_HEADER as COOKIE } from "./fetch-fixture.js";
import { TokenManager, type TokenManagerOptions } from "../../src/auth/token-manager.js";
import { D2LApiClient } from "../../src/api/client.js";
import { ApiError, CredentialRejectedError } from "../../src/api/errors.js";
import { AuthRunner } from "../../src/auth/auth-runner.js";

// D2L_ACCESS_TOKEN / D2L_SESSION_COOKIE never touch disk, so no SessionStore
// mock is needed here (unlike token-manager.test.ts) — these tests prove that
// by never exercising session-store I/O in the first place.

vi.mock("node:child_process", () => ({ spawn: vi.fn(), execFileSync: vi.fn() }));

const admin = { envAccessToken: "my-admin-token" };
const cookie = { envSessionCookie: COOKIE };

describe("TokenManager — D2L_ACCESS_TOKEN / D2L_SESSION_COOKIE", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = path.join(os.tmpdir(), `token-manager-env-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    vi.mocked(spawn).mockClear();
  });

  const configured = (options: TokenManagerOptions = {}) =>
    new TokenManager({ sessionDir: testDir, baseUrl: BASE_URL, ...options });

  describe("D2L_ACCESS_TOKEN", () => {
    it("is used directly as a Bearer token, with no disk, mint, or browser involved", async () => {
      const manager = configured(admin);
      const token = await manager.getToken();

      expect(token).toMatchObject({ accessToken: "my-admin-token", source: "env", tenantOrigin: BASE_URL });
      expect(token?.cookieHeader).toBeUndefined();
    });

    it("keeps returning the same token across repeated calls", async () => {
      const manager = configured(admin);
      const first = await manager.getToken();
      const second = await manager.getToken();

      expect(first?.accessToken).toBe("my-admin-token");
      expect(second?.accessToken).toBe("my-admin-token");
    });

    it("returns null once Brightspace rejects it, instead of handing back the same rejected value", async () => {
      const manager = configured(admin);
      await manager.getToken();

      const retried = await manager.getToken("my-admin-token");

      expect(retried).toBeNull();
    });

    it("takes precedence over D2L_SESSION_COOKIE when both are set", async () => {
      const manager = configured({ ...admin, ...cookie });
      const token = await manager.getToken();

      expect(token?.accessToken).toBe("my-admin-token");
      expect(token?.source).toBe("env");
      // Course files are web pages, which take only the cookie.
      expect(token?.cookieHeader).toBe("d2lSessionVal=aaa; d2lSecureSessionVal=bbb");
    });

    it("carries no cookie when D2L_ACCESS_TOKEN is set alone", async () => {
      const manager = configured(admin);
      expect((await manager.getToken())?.cookieHeader).toBeUndefined();
    });
  });

  describe("D2L_SESSION_COOKIE", () => {
    it("is used as-is via the client's cookie passthrough, never minted into a Bearer JWT", async () => {
      const manager = configured(cookie);
      const token = await manager.getToken();

      expect(token).toMatchObject({ accessToken: `cookie:${COOKIE}`, cookieHeader: COOKIE, source: "env", tenantOrigin: BASE_URL });
    });

    it("returns null once Brightspace rejects it", async () => {
      const manager = configured(cookie);
      const token = await manager.getToken();

      const retried = await manager.getToken(token!.accessToken);

      expect(retried).toBeNull();
    });
  });

  describe("D2L_SESSION_COOKIE with mintEnvCookie", () => {
    const xsrf = () => vi.fn(async () => ({ ok: true as const, csrfToken: "xsrf-1" }));
    const mintJwt = () => vi.fn(async () => ({ ok: true as const, accessToken: "minted-jwt" }));
    const makeManager = (fetchXsrf: TokenManagerOptions["fetchXsrf"], mint: TokenManagerOptions["mint"]) =>
      configured({ ...cookie, mintEnvCookie: true, fetchXsrf, mint });

    it("trades the cookie for a Bearer JWT using the XSRF token read off the home page", async () => {
      const fetchXsrf = xsrf();
      const mint = mintJwt();
      const manager = makeManager(fetchXsrf, mint);

      const token = await manager.getToken();

      expect(token).toMatchObject({ accessToken: "minted-jwt", source: "env", cookieHeader: COOKIE, tenantOrigin: BASE_URL });
      expect(mint).toHaveBeenCalledWith({ baseUrl: BASE_URL, cookieHeader: COOKIE, csrfToken: "xsrf-1" });
    });

    it("serves the minted JWT from memory until it is rejected, then mints again", async () => {
      const fetchXsrf = xsrf();
      const mint = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, accessToken: "jwt-1" })
        .mockResolvedValueOnce({ ok: true, accessToken: "jwt-2" });
      const manager = makeManager(fetchXsrf, mint);

      expect((await manager.getToken())?.accessToken).toBe("jwt-1");
      expect((await manager.getToken())?.accessToken).toBe("jwt-1");
      expect((await manager.getToken("jwt-1"))?.accessToken).toBe("jwt-2");
      expect(mint).toHaveBeenCalledTimes(2);
      // The XSRF token that worked is reused instead of fetching the page again.
      expect(fetchXsrf).toHaveBeenCalledTimes(1);
    });

    it("shares one mint between concurrent callers", async () => {
      const fetchXsrf = xsrf();
      const mint = mintJwt();
      const manager = makeManager(fetchXsrf, mint);

      const [a, b] = await Promise.all([manager.getToken(), manager.getToken()]);

      expect(a?.accessToken).toBe("minted-jwt");
      expect(b?.accessToken).toBe("minted-jwt");
      expect(mint).toHaveBeenCalledTimes(1);
    });

    it("falls back to the cookie passthrough, and stops trying, when the page has no XSRF token", async () => {
      const fetchXsrf = vi.fn(async () => ({ ok: false as const, reason: "notFound" as const }));
      const mint = vi.fn();
      const manager = makeManager(fetchXsrf, mint);

      expect((await manager.getToken())?.accessToken).toBe(`cookie:${COOKIE}`);
      expect((await manager.getToken())?.accessToken).toBe(`cookie:${COOKIE}`);
      expect(fetchXsrf).toHaveBeenCalledTimes(1);
      expect(mint).not.toHaveBeenCalled();
    });

    it("keeps the paste-a-fresh-one path for a dead cookie", async () => {
      const fetchXsrf = vi.fn(async () => ({ ok: false as const, reason: "sessionExpired" as const }));
      const manager = makeManager(fetchXsrf, vi.fn());

      const token = await manager.getToken();
      expect(token?.accessToken).toBe(`cookie:${COOKIE}`);
      expect(await manager.getToken(token!.accessToken)).toBeNull();
    });

    it("falls back to the cookie when the mint refuses, and retries after a transport failure", async () => {
      vi.useFakeTimers();
      try {
        const fetchXsrf = xsrf();
        const mint = vi
          .fn()
          .mockResolvedValueOnce({ ok: false, reason: "transport", detail: "HTTP 403" })
          .mockResolvedValueOnce({ ok: true, accessToken: "minted-jwt" });
        const manager = makeManager(fetchXsrf, mint);

        expect((await manager.getToken())?.accessToken).toBe(`cookie:${COOKIE}`);
        expect((await manager.getToken())?.accessToken).toBe(`cookie:${COOKIE}`);
        expect(mint).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(61_000);
        expect((await manager.getToken())?.accessToken).toBe("minted-jwt");
        // The refused XSRF token was dropped, so a fresh one was read.
        expect(fetchXsrf).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is off by default, so read-only callers make no requests", async () => {
      const fetchXsrf = vi.fn();
      const manager = configured({ ...cookie, fetchXsrf });

      expect((await manager.getToken())?.accessToken).toBe(`cookie:${COOKIE}`);
      expect(fetchXsrf).not.toHaveBeenCalled();
    });

    it("never mints when D2L_ACCESS_TOKEN is also set", async () => {
      const fetchXsrf = vi.fn();
      const manager = configured({ ...admin, ...cookie, mintEnvCookie: true, fetchXsrf });
      expect((await manager.getToken())?.accessToken).toBe("my-admin-token");
      expect(fetchXsrf).not.toHaveBeenCalled();
    });
  });

  describe("byte-identical behavior when neither variable is set", () => {
    it("falls through to the ordinary disk-backed flow and returns null with nothing cached", async () => {
      const manager = configured();
      expect(await manager.getToken()).toBeNull();
    });
  });

  describe("end-to-end: a 401 under env auth never spawns auth-cli", () => {
    afterEach(() => { vi.unstubAllGlobals(); });

    it.each([
      ["reports the pasted cookie as expired and never calls AuthRunner", cookie,
        "The pasted D2L_SESSION_COOKIE has expired. Copy a fresh d2lSessionVal/d2lSecureSessionVal pair and paste a fresh one.",
        "paste a fresh one"],
      ["reports D2L_ACCESS_TOKEN as expired/invalid and never calls AuthRunner", { envAccessToken: "admin-issued-token" },
        "D2L_ACCESS_TOKEN was rejected by Brightspace (expired or invalid). Issue a fresh token.",
        "expired or invalid"],
    ] as const)("%s", async (_, options, authExpiredMessage, expected) => {
      const tokenManager = configured(options);
      // Even with a runner present, env auth must never spawn its child.
      if ("envSessionCookie" in options) new AuthRunner();
      vi.stubGlobal("fetch", vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => [
          { ProductCode: "lp", LatestVersion: "1.56" },
          { ProductCode: "le", LatestVersion: "1.91" },
        ],
        headers: new Headers(),
      })));
      // Env auth has no stored credential to drive onAuthExpired.
      const client = new D2LApiClient({ baseUrl: BASE_URL, tokenManager, authExpiredMessage });
      await client.initialize();

      vi.stubGlobal("fetch", vi.fn(async () => ({
        ok: false,
        status: 401,
        text: async () => "Unauthorized",
        headers: new Headers(),
      })));

      await expect(client.get("/d2l/api/lp/1.56/users/whoami")).rejects.toMatchObject({
        status: 401,
        message: expect.stringContaining(expected),
      } as Partial<ApiError>);
      await expect(client.get("/d2l/api/lp/1.56/users/whoami")).rejects.toBeInstanceOf(CredentialRejectedError);

      expect(spawn).not.toHaveBeenCalled();
    });
  });
});

