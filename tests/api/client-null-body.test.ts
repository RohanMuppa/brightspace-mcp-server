import { afterEach, describe, expect, it, vi } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { ApiError, NetworkError, RateLimitError } from "../../src/api/errors.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import { token } from "./fixtures.js";

const baseUrl = "https://fixture.invalid";
const file = "/d2l/api/le/1.96/1/content/topics/2/file";
const html = "text/html; charset=utf-8";

function fixture(serve: (attempt: number) => Response) {
  const sent: Response[] = [];
  const trace: Array<[string, string]> = [];
  const getToken = vi.fn(async (_rejected?: string) => token("fixture-token"));
  const sleep = vi.fn(async (_ms: number) => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== baseUrl + file) throw new Error("Unexpected fixture URL");
    trace.push([url, init?.method ?? "GET"]);
    const response = serve(trace.length);
    sent.push(response);
    return response;
  }));
  const client = new D2LApiClient({
    baseUrl,
    tokenManager: { getToken } as unknown as TokenManager,
    retry: { maxAttempts: 3, initialMs: 10, maxMs: 10, jitter: () => 0, sleep },
  });
  return { client, sent, trace, getToken, sleep };
}
type Fixture = ReturnType<typeof fixture>;
type Outcome = { kind: "response"; response: Response } | { kind: "network-typeerror" | "unexpected-error"; error: unknown };

function read(f: Fixture): Promise<Outcome> {
  return f.client.getRaw(file).then(
    response => ({ kind: "response", response }),
    error => ({ kind: error instanceof NetworkError && error.cause instanceof TypeError ? "network-typeerror" : "unexpected-error", error }),
  );
}
function noBody(status: 204 | 205, contentType = html) {
  return new Response(null, {
    status,
    statusText: status === 204 ? "No Content" : "Reset Content",
    headers: status === 204 ? { "Content-Type": contentType, "X-Fixture": "empty" }
      : { "Content-Type": contentType, "Content-Length": "0", "Content-Encoding": "identity", "X-Fixture": "empty" },
  });
}
function expectedTrace(n: number) {
  return Array.from({ length: n }, () => [baseUrl + file, "GET"]);
}
function counters(f: Fixture) {
  const { statusClasses, networkErrors, tokenRefreshes } = f.client.stats();
  return [statusClasses["2xx"], statusClasses["401"], statusClasses["403"], statusClasses["404"],
    statusClasses["429"], statusClasses["5xx"], statusClasses.other, networkErrors, tokenRefreshes];
}
function single(f: Fixture) {
  expect(f.trace).toStrictEqual(expectedTrace(1));
  expect(f.getToken.mock.calls).toStrictEqual([[]]);
  expect(f.sleep.mock.calls).toStrictEqual([]);
}
async function requireOriginalNull(f: Fixture, outcome: Outcome, status: 204 | 205, contentType = html) {
  if (outcome.kind !== "response") throw new Error("Expected a successful fixture response");
  const answer = outcome.response;
  expect(answer).toBe(f.sent[0]);
  expect(answer.status).toBe(status);
  expect(answer.statusText).toBe(status === 204 ? "No Content" : "Reset Content");
  const expected: Record<string, string> = status === 204 ? { "Content-Type": contentType, "X-Fixture": "empty" }
    : { "Content-Type": contentType, "Content-Length": "0", "Content-Encoding": "identity", "X-Fixture": "empty" };
  expect([...answer.headers]).toStrictEqual([...new Headers(expected)]);
  expect(answer.body).toBeNull();
  expect(answer.bodyUsed).toBe(false);
  expect(await answer.text()).toBe("");
  expect(answer.bodyUsed).toBe(false);
  single(f);
  expect(counters(f)).toStrictEqual([1, 0, 0, 0, 0, 0, 0, 0, 0]);
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("raw HTML null-body status handling", () => {
  it("returns a genuine 204 HTML null-body response without retrying", async () => {
    const f = fixture(() => noBody(204));
    const outcome = await read(f);
    expect(outcome.kind).toBe("response");
    await requireOriginalNull(f, outcome, 204);
  });

  it("returns a genuine 205 HTML null-body response with its zero-length headers", async () => {
    const f = fixture(() => noBody(205, "TEXT/HTML; charset=utf-8"));
    const outcome = await read(f);
    expect(outcome.kind).toBe("response");
    await requireOriginalNull(f, outcome, 205, "TEXT/HTML; charset=utf-8");
    if (outcome.kind !== "response") throw new Error("Expected a successful fixture response");
    expect(outcome.response.headers.get("content-length")).toBe("0");
    expect(outcome.response.headers.get("content-encoding")).toBe("identity");
  });

  it("keeps the existing non-HTML null-body response path", async () => {
    for (const status of [204, 205] as const) {
      const f = fixture(() => noBody(status, "application/octet-stream"));
      await requireOriginalNull(f, await read(f), status, "application/octet-stream");
    }
  });

  it("still rebuilds ordinary 200 HTML including an empty body", async () => {
    for (const body of [null, "", "<html><body>Fixture page</body></html>"]) {
      const f = fixture(() => new Response(body, { status: 200, statusText: "OK", headers: { "Content-Type": html, "X-Fixture": "ordinary" } }));
      const answer = await f.client.getRaw(file);
      expect(answer).not.toBe(f.sent[0]);
      expect(answer.status).toBe(200);
      expect(answer.statusText).toBe("OK");
      expect([...answer.headers]).toStrictEqual([...new Headers({ "Content-Type": html, "X-Fixture": "ordinary" })]);
      expect(answer.body).not.toBeNull();
      expect(await answer.text()).toBe(body ?? "");
      single(f);
      expect(counters(f)).toStrictEqual([1, 0, 0, 0, 0, 0, 0, 0, 0]);
    }
  });

  it("still classifies a response whose final URL is the fixture login page before returning a null body", async () => {
    const f = fixture(() => {
      const response = noBody(204);
      Object.defineProperty(response, "url", { value: baseUrl + "/d2l/login" });
      return response;
    });
    const error = await f.client.getRaw(file).then(() => null, reason => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, endpoint: file });
    expect(error.message).toContain("Session expired.");
    expect(f.trace).toStrictEqual(expectedTrace(1));
    expect(f.getToken.mock.calls).toStrictEqual([[], ["fixture-token"]]);
    expect(f.sleep.mock.calls).toStrictEqual([]);
    expect(counters(f)).toStrictEqual([1, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("retains 403, 404 and over-cap 429 raw HTTP errors without retries", async () => {
    for (const status of [403, 404, 429] as const) {
      const f = fixture(() => new Response("Fixture error", {
        status, headers: { "Content-Type": html, ...(status === 429 ? { "Retry-After": "3600" } : {}) },
      }));
      const error = await f.client.getRaw(file).then(() => null, reason => reason);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, endpoint: file });
      expect(error.message).toContain(status === 403 ? "Fixture error" : status === 404 ? "File not found" : "Rate limited, retry after 3600s");
      if (status === 429) {
        expect(error).toBeInstanceOf(RateLimitError);
        expect(error).toMatchObject({ retryAfter: 3600 });
      }
      single(f);
      expect(counters(f)).toStrictEqual([0, 0, status === 403 ? 1 : 0, status === 404 ? 1 : 0,
        status === 429 ? 1 : 0, 0, 0, 0, 0]);
    }
  });

  it("still retries an ordinary temporary server failure before returning HTML", async () => {
    const f = fixture(attempt => new Response(attempt === 1 ? "Fixture temporary failure" : "<html>Fixture</html>", {
      status: attempt === 1 ? 503 : 200,
      headers: { "Content-Type": html },
    }));
    const answer = await f.client.getRaw(file);
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("<html>Fixture</html>");
    expect(f.trace).toStrictEqual(expectedTrace(2));
    expect(f.getToken.mock.calls).toStrictEqual([[]]);
    expect(f.sleep.mock.calls).toStrictEqual([[10]]);
    expect(counters(f)).toStrictEqual([1, 0, 0, 0, 0, 1, 0, 0, 0]);
  });
});
