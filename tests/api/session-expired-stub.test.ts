import { describe, it, expect, vi, afterEach } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { ApiError } from "../../src/api/errors.js";
import { BASE_URL, EXPIRED_STUB, token, tokenManager, versions } from "./fixtures.js";

/**
 * A dead D2L session does not answer 401. It answers HTTP 200 carrying an HTML
 * stub whose script redirects to /d2l/login?sessionExpired=1. Cookie-authenticated
 * requests take that path, so the marker, not the status, is the only honest
 * signal that the session is gone.
 *
 * Reading the stub as success meant JSON.parse threw and the failure surfaced as
 * a network error, which never triggers re-authentication.
 */

const deadCookie = "cookie:d2lSessionVal=dead";
const whoami = "/d2l/api/lp/1.62/users/whoami";
const ok = (body: string) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  text: async () => body,
  json: async () => JSON.parse(body),
});

async function makeClient(tm = tokenManager(token(deadCookie)), onAuthExpired?: () => Promise<boolean>) {
  const fetchMock = vi.fn().mockResolvedValueOnce(ok(JSON.stringify(versions())));
  vi.stubGlobal("fetch", fetchMock);
  const client = new D2LApiClient({ baseUrl: BASE_URL, tokenManager: tm, onAuthExpired });
  await client.initialize();
  return { tm, client, fetchMock };
}

describe("the session-expired stub", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("is reported as an auth failure, not a network error", async () => {
    const { client, fetchMock } = await makeClient();

    // Every attempt answers with the stub, including the retry.
    fetchMock.mockResolvedValue(ok(EXPIRED_STUB));

    await expect(client.get(whoami)).rejects.toMatchObject({
      status: 401,
    });
    await expect(client.get(whoami)).rejects.toBeInstanceOf(ApiError);
  });

  it("forces token renewal without deleting shared session material", async () => {
    const { tm, client, fetchMock } = await makeClient();
    const getToken = vi.spyOn(tm, "getToken");
    fetchMock.mockResolvedValue(ok(EXPIRED_STUB));

    await expect(client.get(whoami)).rejects.toThrow();
    expect(getToken).toHaveBeenCalledWith("cookie:d2lSessionVal=dead");
    expect(tm.current?.accessToken).toBe("cookie:d2lSessionVal=dead");
  });

  it("triggers the auto-reauth callback when one is configured", async () => {
    const tm = tokenManager(token(deadCookie));
    const onAuthExpired = vi.fn(async () => {
      await tm.setToken(token("fresh-bearer-jwt"));
      return true;
    });
    const { client, fetchMock } = await makeClient(tm, onAuthExpired);

    // First call gets the stub; after re-auth the retry succeeds.
    fetchMock
      .mockResolvedValueOnce(ok(EXPIRED_STUB))
      .mockResolvedValueOnce(ok(JSON.stringify({ Identifier: "123" })));

    const result = await client.get<{ Identifier: string }>(whoami);

    expect(onAuthExpired).toHaveBeenCalledOnce();
    expect(result).toEqual({ Identifier: "123" });
  });

  it("does not mistake a real payload that mentions the marker for a dead session", async () => {
    const { client, fetchMock } = await makeClient(tokenManager(token("bearer-jwt")));

    // An announcement quoting the login URL is still a valid JSON payload.
    const body = JSON.stringify([
      { Id: 1, Title: "If you see sessionExpired=1, sign in again" },
    ]);
    fetchMock.mockResolvedValueOnce(ok(body));

    const result = await client.get<any[]>("/d2l/api/le/1.96/1/news/");
    expect(result).toHaveLength(1);
  });

  it("leaves ordinary JSON responses untouched", async () => {
    const { client, fetchMock } = await makeClient(tokenManager(token("bearer-jwt")));

    fetchMock.mockResolvedValueOnce(ok(JSON.stringify({ Items: [1, 2, 3] })));
    const result = await client.get<{ Items: number[] }>("/d2l/api/lp/1.62/enrollments/");
    expect(result.Items).toEqual([1, 2, 3]);
  });
});

