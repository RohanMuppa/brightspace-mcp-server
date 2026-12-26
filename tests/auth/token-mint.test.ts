import { describe, it, expect } from "vitest";
import { mintAccessToken } from "../../src/auth/token-mint.js";
import { BASE_URL, COOKIE_HEADER, stubFetch } from "./fetch-fixture.js";

const CSRF_TOKEN = "xsrf-123";

const success = { status: 200, body: JSON.stringify({ access_token: "minted-jwt" }) };
const mint = (fetchImpl: typeof fetch, baseUrl = BASE_URL) =>
  mintAccessToken({ baseUrl, cookieHeader: COOKIE_HEADER, csrfToken: CSRF_TOKEN, fetchImpl });

describe("mintAccessToken", () => {
  it("returns the access token on a 200 JSON answer", async () => {
    expect(await mint(stubFetch(success).fetchImpl)).toEqual({ ok: true, accessToken: "minted-jwt" });
  });

  it("sends the cookie, the CSRF header and the wildcard scope body", async () => {
    const { fetchImpl, calls } = stubFetch(success);

    await mint(fetchImpl);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE_URL}/d2l/lp/auth/oauth2/token`);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.body).toBe("scope=*:*:*");

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["cookie"]).toBe(COOKIE_HEADER);
    expect(headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(headers["User-Agent"]).toContain("BrightspaceMCP");
  });

  // A dead session can answer 200 with an HTML redirect stub.
  const marker = "/d2l/login?sessionExpired=1";
  const expired = { ok: false, reason: "sessionExpired" };
  it.each([
    ["classifies the HTTP 200 expiry stub as sessionExpired", 200, '<html><script>location="/d2l/login?sessionExpired=1"</script></html>', expired],
    ["checks the expiry marker before the status code", 403, marker, expired],
    ["reports a non-2xx status as a transport failure", 403, "Forbidden", { ok: false, reason: "transport", detail: "HTTP 403" }],
    ["treats a 401 as confirmed expiry", 401, "Unauthorized", expired],
    ["never treats an outage body as proof that the saved session expired", 503, marker, { ok: false, reason: "transport", detail: "HTTP 503" }],
    ["accepts a JSON payload that happens to mention the expiry marker", 200,
      JSON.stringify({ access_token: "jwt", description: marker }), { ok: true, accessToken: "jwt" }],
  ] as const)("%s", async (_, status, body, expected) => {
    expect(await mint(stubFetch({ status, body }).fetchImpl)).toEqual(expected);
  });

  it("does not follow redirects with session credentials", async () => {
    const { fetchImpl, calls } = stubFetch({ status: 302, body: "" });
    expect(await mint(fetchImpl)).toMatchObject({ ok: false, reason: "transport" });
    expect(calls[0].init.redirect).toBe("manual");
  });

  it("reports JSON without an access_token as a transport failure", async () => {
    const { fetchImpl } = stubFetch({
      status: 200,
      body: JSON.stringify({ token_type: "Bearer" }),
    });

    const result = await mint(fetchImpl);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("transport");
    expect(result.detail).toBeTruthy();
  });

  it("reports unparseable JSON as a transport failure", async () => {
    const { fetchImpl } = stubFetch({ status: 200, body: "not json at all" });

    const result = await mint(fetchImpl);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("transport");
  });

  it("reports a thrown fetch as a transport failure", async () => {
    const { fetchImpl } = stubFetch({ throws: new Error("ECONNRESET") });

    const result = await mint(fetchImpl);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("transport");
    expect(result.detail).toContain("ECONNRESET");
  });

  it("strips a trailing slash from the base URL", async () => {
    const { fetchImpl, calls } = stubFetch(success);

    await mint(fetchImpl, BASE_URL + "/");
    expect(calls[0].url).toBe(`${BASE_URL}/d2l/lp/auth/oauth2/token`);
  });
});

