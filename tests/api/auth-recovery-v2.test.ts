import { afterEach, describe, expect, it, vi } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { TokenManager } from "../../src/auth/token-manager.js";
import { TokenRefreshError } from "../../src/api/errors.js";
import type { MintResult } from "../../src/auth/token-mint.js";
import type { TokenData } from "../../src/types/index.js";

const path = "/d2l/api/lp/1.62/users/whoami";
const baseUrl = "https://purdue.brightspace.com";
const token = (): TokenData => ({
  accessToken: "old-jwt", capturedAt: Date.now() - 7200000,
  tenantOrigin: baseUrl,
  expiresAt: Date.now() - 3600000, source: "browser",
  cookieHeader: "d2lSessionVal=test-cookie", csrfToken: "test-xsrf",
});

function fixture(answer: MintResult) {
  const mint = vi.fn(async () => answer);
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  let saved: TokenData | null = token();
  function update(expected: TokenData, next: TokenData | null) {
    if (saved !== expected) return false;
    saved = next;
    return true;
  }
  const sessionStore = {
    load: vi.fn(async () => saved),
    save: vi.fn(async (next: TokenData) => { saved = next; }),
    clear: vi.fn(async () => { saved = null; }),
    saveIfCurrent: vi.fn(async (next: TokenData, expected: TokenData) => update(expected, next)),
    clearIfCurrent: vi.fn(async (expected: TokenData) => update(expected, null)),
  };
  const manager = new TokenManager({ baseUrl, mint, sessionStore });
  const authenticate = vi.fn(async () => {
    await sessionStore.save({ ...token(), accessToken: "login-jwt", expiresAt: Date.now() + 3600000 });
    return true;
  });
  const client = new D2LApiClient({
    baseUrl, tokenManager: manager, onAuthExpired: authenticate,
    retry: { maxAttempts: 1 }, rateLimitConfig: { capacity: 100, refillRate: 100 },
  });
  return { sessionStore, manager, authenticate, client, mint, fetchMock };
}

const unauthorized = () => new Response("Unauthorized", { status: 401 });
afterEach(() => vi.unstubAllGlobals());

describe("v2 authentication recovery", () => {
  it.each(["get", "getRaw"] as const)("%s preserves the session and skips MFA when minting has an outage", async method => {
    const state = fixture({ ok: false, reason: "transport", detail: "HTTP 503" });

    await expect(state.client[method](path)).rejects.toBeInstanceOf(TokenRefreshError);
    expect(state.authenticate).not.toHaveBeenCalled();
    expect(state.fetchMock).not.toHaveBeenCalled();
    expect(state.sessionStore.clear).not.toHaveBeenCalled();
    expect(await state.sessionStore.load()).not.toBeNull();
  });

  it.each(["get", "getRaw"] as const)("%s refreshes a rejected JWT over HTTP before asking for MFA", async method => {
    const state = fixture({ ok: true, accessToken: "mint-jwt" });
    await state.manager.setToken({ ...token(), expiresAt: Date.now() + 3600000 });
    state.fetchMock
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(Response.json({ Identifier: "42" }));

    const answer = await state.client[method](path);
    // A download that nobody reads keeps its timer for a stalled transfer.
    if (answer instanceof Response) await answer.text();

    expect(state.mint).toHaveBeenCalledTimes(1);
    expect(state.authenticate).not.toHaveBeenCalled();
    expect(state.fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer mint-jwt");
    expect(await state.sessionStore.load()).toMatchObject({ accessToken: "mint-jwt" });
  });

  it("a mint outage after a 401 still never starts MFA", async () => {
    const state = fixture({ ok: false, reason: "transport", detail: "timeout" });
    await state.manager.setToken({ ...token(), expiresAt: Date.now() + 3600000 });
    state.fetchMock.mockResolvedValue(unauthorized());

    await expect(state.client.get(path)).rejects.toBeInstanceOf(TokenRefreshError);
    expect(state.authenticate).not.toHaveBeenCalled();
    expect(await state.sessionStore.load()).not.toBeNull();
  });

  it("a permission 403 does not clear the session or start MFA", async () => {
    const state = fixture({ ok: true, accessToken: "unused" });
    await state.manager.setToken({ ...token(), expiresAt: Date.now() + 3600000 });
    state.fetchMock.mockResolvedValue(new Response("Forbidden", { status: 403 }));

    await expect(state.client.get(path)).rejects.toMatchObject({ status: 403 });
    expect(state.authenticate).not.toHaveBeenCalled();
    expect(state.mint).not.toHaveBeenCalled();
    expect(await state.sessionStore.load()).not.toBeNull();
  });

  it("confirmed cookie expiry starts one login and loads the child's persisted token", async () => {
    const state = fixture({ ok: false, reason: "sessionExpired" });
    state.fetchMock.mockResolvedValue(Response.json({ Identifier: "42" }));

    expect(await state.client.get(path)).toEqual({ Identifier: "42" });
    expect(state.authenticate).toHaveBeenCalledTimes(1);
    expect(state.fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer login-jwt");
  });

  it("a post-login 401 does not create an infinite MFA loop", async () => {
    const state = fixture({ ok: false, reason: "sessionExpired" });
    state.fetchMock.mockResolvedValue(unauthorized());

    await expect(state.client.get(path)).rejects.toMatchObject({ status: 401 });
    expect(state.authenticate).toHaveBeenCalledTimes(1);
  });

  it("counts one token refresh, not two, when the minted retry also 401s before login", async () => {
    const state = fixture({ ok: true, accessToken: "mint-jwt" });
    await state.manager.setToken({ ...token(), expiresAt: Date.now() + 3600000 });
    state.fetchMock
      .mockResolvedValueOnce(unauthorized()) // the stale token
      .mockResolvedValueOnce(unauthorized()) // the minted retry
      .mockResolvedValueOnce(Response.json({ Identifier: "42" })); // the post-login token

    const result = await state.client.get(path);

    expect(result).toEqual({ Identifier: "42" });
    expect(state.mint).toHaveBeenCalledTimes(1);
    expect(state.authenticate).toHaveBeenCalledTimes(1);
    expect(state.client.stats().tokenRefreshes).toBe(1);
  });
});
