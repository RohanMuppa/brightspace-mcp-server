import { afterEach, expect, it, vi } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { ApiError, TokenRefreshError } from "../../src/api/errors.js";
import type { TokenData } from "../../src/types/index.js";
import { token, versions } from "./fixtures.js";

const BASE = "https://school.invalid";
const VERSION_PATH = "/d2l/api/versions/";
const A = "/d2l/api/le/1.96/101/content/toc";
const B = "/d2l/api/le/1.96/202/content/toc";
const FILE = "/d2l/api/le/1.96/101/content/topics/11/file";
const stale = token("fixture-stale");
const fresh = token("fixture-fresh");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

type Read = { path: string; method: string; session: string };
function client(
  lookup: (rejected?: string) => Promise<TokenData | null>,
  recover: () => Promise<boolean>,
  serve: (read: Read) => Response | Promise<Response>,
) {
  const getToken = vi.fn(lookup);
  const onAuthExpired = vi.fn(recover);
  const requests: Read[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== BASE) throw new Error("Unexpected synthetic origin");
    const bearer = new Headers(init?.headers).get("Authorization");
    const session = bearer === "Bearer fixture-stale" ? "stale"
      : bearer === "Bearer fixture-fresh" ? "fresh" : bearer === null ? "none" : "unexpected";
    const read = { path: url.pathname + url.search, method: init?.method ?? "GET", session };
    requests.push(read);
    if (read.method !== "GET" || session === "unexpected") throw new Error("Unexpected synthetic request");
    return serve(read);
  }));
  const api = new D2LApiClient({
    baseUrl: BASE, tokenManager: { getToken } as never, onAuthExpired,
    retry: { maxAttempts: 1, initialMs: 1, maxMs: 1 },
  });
  return { api, getToken, onAuthExpired, requests };
}
const noRequest = () => { throw new Error("Unexpected synthetic request"); };
const failedLogin = async () => false;
const observed = (promise: Promise<unknown>) => promise.then(
  value => ({ value, error: undefined }), error => ({ value: undefined, error }),
);
const failure = (error: unknown, reason: unknown) => error === reason ? "cancel"
  : error instanceof ApiError ? `http:${error.status}` : "unexpected";
const read = (path: string, session: string) => ({ path, method: "GET", session });
const resultText = (f: ReturnType<typeof client>, result: Awaited<ReturnType<typeof observed>>, reason: unknown) =>
  `lookup=${f.getToken.mock.calls.length};login=${f.onAuthExpired.mock.calls.length};outcome=${failure(result.error, reason)}`;

afterEach(() => { vi.unstubAllGlobals(); });

it("does not start authentication if a file read is cancelled during version discovery", async () => {
  const started = deferred<void>(), response = deferred<Response>();
  const f = client(async () => null, failedLogin, event => {
    expect(event).toEqual(read(VERSION_PATH, "none"));
    started.resolve();
    return response.promise;
  });
  const controller = new AbortController(), reason = new Error("fictional cancel");
  const pending = observed(f.api.getRaw(f.api.le(101, "/content/topics/11/file"), { signal: controller.signal }));
  await started.promise;
  controller.abort(reason);
  response.resolve(Response.json(versions()));
  const result = await pending;
  expect(f.requests).toEqual([read(VERSION_PATH, "none")]);
  expect(f.api.stats().statusClasses["401"]).toBe(0);
  // The completed shared discovery is still reusable; cancellation was only this caller's.
  expect(await f.api.ensureVersions()).toEqual({ lp: "1.62", le: "1.96" });
  expect(f.requests).toHaveLength(1);
  expect(resultText(f, result, reason)).toBe("lookup=0;login=0;outcome=cancel");
});

it.each([false, true])("does not start a new login after cancelled initial token lookup (raw=%s)", async raw => {
  const entered = deferred<void>(), value = deferred<TokenData | null>();
  const f = client(async () => { entered.resolve(); return value.promise; }, failedLogin, noRequest);
  const controller = new AbortController(), reason = new Error("fictional cancel");
  const pending = observed(raw
    ? f.api.getRaw(FILE, { signal: controller.signal })
    : f.api.get(A, { signal: controller.signal }));
  await entered.promise;
  controller.abort(reason);
  value.resolve(null);
  const result = await pending;
  expect(f.requests).toEqual([]);
  expect(f.getToken.mock.calls).toEqual([[]]);
  expect(f.api.stats().tokenRefreshes).toBe(0);
  expect(resultText(f, result, reason)).toBe("lookup=1;login=0;outcome=cancel");
});

it.each([["missing", null], ["same", stale]] as const)("does not start a new login after cancelled 401 recovery lookup (%s)", async (_label, returned) => {
  const entered = deferred<void>(), value = deferred<TokenData | null>();
  const f = client(async rejected => {
    if (rejected === undefined) return stale;
    expect(rejected).toBe(stale.accessToken);
    entered.resolve();
    return value.promise;
  }, failedLogin, event => {
    expect(event).toEqual(read(A, "stale"));
    return new Response("fictional refusal", { status: 401 });
  });
  const controller = new AbortController(), reason = new Error("fictional cancel");
  const pending = observed(f.api.get(A, { signal: controller.signal }));
  await entered.promise;
  controller.abort(reason);
  value.resolve(returned);
  const result = await pending;
  expect(f.requests).toEqual([read(A, "stale")]);
  expect(f.getToken.mock.calls).toEqual([[], [stale.accessToken]]);
  expect(f.api.stats().statusClasses["401"]).toBe(1);
  expect(f.api.stats().tokenRefreshes).toBe(0);
  expect(resultText(f, result, reason)).toBe("lookup=2;login=0;outcome=cancel");
});

it.each([false, true])("does not start the next recovery when a 401 arrives as the caller aborts (freshRetry=%s)", async freshRetry => {
  const entered = deferred<void>(), response = deferred<Response>();
  const f = client(async rejected => {
    if (rejected === undefined) return stale;
    expect(rejected).toBe(stale.accessToken);
    return freshRetry ? fresh : null;
  }, failedLogin, event => {
    if (freshRetry && event.session === "stale") return new Response("fictional refusal", { status: 401 });
    expect(event).toEqual(read(A, freshRetry ? "fresh" : "stale"));
    entered.resolve();
    return response.promise;
  });
  const controller = new AbortController(), reason = new Error("fictional cancel");
  const pending = observed(f.api.get(A, { signal: controller.signal }));
  await entered.promise;
  // Fetch has delivered a 401; the cancel arrives before its response continuation.
  response.resolve(new Response("fictional final refusal", { status: 401 }));
  controller.abort(reason);
  const result = await pending;
  expect(f.requests).toEqual(freshRetry ? [read(A, "stale"), read(A, "fresh")] : [read(A, "stale")]);
  expect(f.api.stats().statusClasses["401"]).toBe(freshRetry ? 2 : 1);
  expect(f.api.stats().tokenRefreshes).toBe(freshRetry ? 1 : 0);
  expect(resultText(f, result, reason)).toBe(freshRetry ? "lookup=2;login=0;outcome=cancel" : "lookup=1;login=0;outcome=cancel");
});

it("retains the observed refresh counter without sending a fresh token for a cancelled read", async () => {
  const entered = deferred<void>(), value = deferred<TokenData | null>();
  const f = client(async rejected => {
    if (rejected === undefined) return stale;
    expect(rejected).toBe(stale.accessToken);
    entered.resolve();
    return value.promise;
  }, failedLogin, () => new Response("fictional refusal", { status: 401 }));
  const controller = new AbortController(), reason = new Error("fictional cancel");
  const pending = observed(f.api.get(A, { signal: controller.signal }));
  await entered.promise;
  controller.abort(reason);
  value.resolve(fresh);
  const result = await pending;
  expect(f.requests).toEqual([read(A, "stale")]);
  expect(f.getToken.mock.calls).toEqual([[], [stale.accessToken]]);
  expect(f.onAuthExpired).not.toHaveBeenCalled();
  expect(f.api.stats().statusClasses["401"]).toBe(1);
  expect(f.api.stats().tokenRefreshes).toBe(1);
  expect(result.error).toBe(reason);
});

it("leaves an already started shared sign-in available to an uncancelled caller", async () => {
  const bothEntered = deferred<void>(), completed = deferred<boolean>();
  let usable = false, entered = 0;
  const f = client(async () => usable ? fresh : null, async () => {
    if (++entered === 2) bothEntered.resolve();
    return completed.promise;
  }, event => {
    expect(event).toEqual(read(B, "fresh"));
    return Response.json({ grade: "synthetic" });
  });
  const controller = new AbortController(), reason = new Error("fictional cancel");
  const a = observed(f.api.get(A, { signal: controller.signal }));
  const b = observed(f.api.get(B));
  await bothEntered.promise;
  controller.abort(reason);
  usable = true;
  completed.resolve(true);
  const [left, stayed] = await Promise.all([a, b]);
  expect(left.error).toBe(reason);
  expect(stayed).toEqual({ value: { grade: "synthetic" }, error: undefined });
  expect(f.onAuthExpired).toHaveBeenCalledTimes(2);
  expect(f.getToken.mock.calls).toEqual([[], [], [undefined], [undefined]]);
  expect(f.requests).toEqual([read(B, "fresh")]);
  expect(f.api.stats().statusClasses["2xx"]).toBe(1);
});

it("preserves the existing typed failure of a lookup which was already running", async () => {
  const entered = deferred<void>(), value = deferred<TokenData | null>();
  const f = client(async () => { entered.resolve(); return value.promise; }, failedLogin, noRequest);
  const controller = new AbortController(), reason = new Error("fictional cancel");
  const pending = observed(f.api.get(A, { signal: controller.signal }));
  await entered.promise;
  controller.abort(reason);
  const failed = new TokenRefreshError("fictional mint refused");
  value.reject(failed);
  const result = await pending;
  expect(result.error).toBe(failed);
  expect(f.onAuthExpired).not.toHaveBeenCalled();
  expect(f.getToken.mock.calls).toEqual([[]]);
  expect(f.requests).toEqual([]);
});

it("keeps a normal 401 refresh and an actual requested response without starting a login", async () => {
  const f = client(async rejected => rejected === undefined ? stale : fresh, failedLogin, event => {
    if (event.session === "stale") return new Response("fictional refusal", { status: 401 });
    expect(event).toEqual(read(A, "fresh"));
    return Response.json({ grade: "synthetic" });
  });
  expect(await f.api.get(A, { signal: new AbortController().signal })).toEqual({ grade: "synthetic" });
  expect(f.getToken.mock.calls).toEqual([[], [stale.accessToken]]);
  expect(f.onAuthExpired).not.toHaveBeenCalled();
  expect(f.requests).toEqual([read(A, "stale"), read(A, "fresh")]);
  expect(f.api.stats().statusClasses["401"]).toBe(1);
  expect(f.api.stats().statusClasses["2xx"]).toBe(1);
  expect(f.api.stats().tokenRefreshes).toBe(1);
});

it("still performs one ordinary automatic recovery for an eligible uncancelled read", async () => {
  let recovered = false;
  const f = client(async rejected => {
    if (rejected === undefined) return stale;
    expect(rejected).toBe(stale.accessToken);
    return recovered ? fresh : null;
  }, async () => { recovered = true; return true; }, event => {
    if (event.session === "stale") return new Response("fictional refusal", { status: 401 });
    expect(event).toEqual(read(A, "fresh"));
    return Response.json({ grade: "synthetic" });
  });
  expect(await f.api.get(A, { signal: new AbortController().signal })).toEqual({ grade: "synthetic" });
  expect(f.getToken.mock.calls).toEqual([[], [stale.accessToken], [stale.accessToken]]);
  expect(f.onAuthExpired).toHaveBeenCalledTimes(1);
  expect(f.requests).toEqual([read(A, "stale"), read(A, "fresh")]);
  expect(f.api.stats().statusClasses["401"]).toBe(1);
  expect(f.api.stats().statusClasses["2xx"]).toBe(1);
  expect(f.api.stats().tokenRefreshes).toBe(1);
});
