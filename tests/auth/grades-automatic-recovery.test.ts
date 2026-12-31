import { nextChild, closeChildren, type Child } from "./runner-fixture.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as realTurn } from "node:timers/promises";
import { spawn, execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthProcessError, AuthRunner, type AuthFailureKind } from "../../src/auth/auth-runner.js";
import { TokenManager, type TokenManagerOptions } from "../../src/auth/token-manager.js";
import { D2LApiClient } from "../../src/api/client.js";
import { ApiError, CredentialRejectedError, TokenRefreshError } from "../../src/api/errors.js";
import type { TokenData, AppConfig } from "../../src/types/index.js";
import { registerGetMyGrades } from "../../src/tools/get-my-grades.js";
import { signInWithApprovalPrompt } from "../../src/tools/mfa-prompt.js";
import { authPendingNotice, sanitizeError } from "../../src/tools/tool-helpers.js";
import { resultErrorKind } from "../../src/utils/error-kind.js";
import { AUTH_COMMAND } from "../../src/utils/commands.js";
import { clearUpdateNotice } from "../../src/utils/update-checker.js";
import { captureTool, deferred } from "../tools/tool-fixtures.js";

// Match the existing relay fixture: private test files are real, but the relay
// poll's file calls settle in microtasks rather than racing the fake clock.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const sync = await import("node:fs");
  const immediate = <A extends unknown[], R>(fn: (...args: A) => R) =>
    async (...args: A): Promise<R> => fn(...args);
  const mocked = {
    ...actual,
    access: immediate(sync.accessSync), lstat: immediate(sync.lstatSync),
    mkdir: immediate(sync.mkdirSync), readFile: immediate(sync.readFileSync),
    rename: immediate(sync.renameSync), rmdir: immediate(sync.rmdirSync),
    unlink: immediate(sync.unlinkSync), utimes: immediate(sync.utimesSync),
    writeFile: immediate(sync.writeFileSync),
  };
  return { ...mocked, default: mocked };
});

const BASE = "https://school.invalid";
const V = "/d2l/api/versions/";
const E = "/d2l/api/lp/1.62/enrollments/myenrollments/?orgUnitTypeId=3&isActive=true";
const gradePath = (id: number) => "/d2l/api/le/1.96/" + id + "/grades/values/myGradeValues/";
const quizPath = (id: number) => "/d2l/api/le/1.96/" + id + "/quizzes/";
const getE = [E.replace("/1.62/", "/{lp}/"), { ttl: 3_600_000 }];
const getG = (id: number) => [gradePath(id).replace("/1.96/", "/{le}/"), { ttl: 120_000 }];
const getQ = (id: number) => [quizPath(id).replace("/1.96/", "/{le}/"), { ttl: 600_000 }];
const A = 101, B = 202;
const versions = [{ ProductCode: "lp", LatestVersion: "1.62" }, { ProductCode: "le", LatestVersion: "1.96" }];
const enrollments = { Items: [A, B].map(Id => ({
  OrgUnit: { Id, Name: "Course " + Id, Code: "Synthetic" + Id },
  Access: { IsActive: true, ClasslistRoleName: "Student" },
})), PagingInfo: { HasMoreItems: false } };
const row = (id: number) => ({
  GradeObjectIdentifier: String(id), GradeObjectName: "Synthetic grade " + id,
  DisplayedGrade: "95 %", PointsNumerator: 95, PointsDenominator: 100,
  WeightedNumerator: null, WeightedDenominator: null, Comments: null,
  LastModified: "2026-01-01T00:00:00.000Z",
});
const gradeUrl = (id: number) => BASE + "/d2l/lms/grades/my_grades/main.d2l?ou=" + id;
type Wire = { isError?: boolean; content: Array<{ type: string; text: string }> };
const decode = (wire: Wire) => JSON.parse(wire.content[0].text);
const notice = (wire: Wire) => decode(wire).notice as string;
const full = "Brightspace sign-in is answering its own verification code. No phone approval is being requested. " +
  "A retry joins the same attempt while it is running; each auth call has a 55-second budget, with polls up to 45 seconds. " +
  "In an unattended run retry this grade call now at most once, alone. If still pending, keep readable grades, report unread grades and pause. " +
  "Do not call sign_in automatically. Use the retry result if it returns requested data without pending; follow a different status.";
const brief = "Brightspace sign-in is already in progress, answering its own verification code. No phone approval. " +
  "Unattended: retry at most once now, alone; pause if pending. No auto sign_in. " +
  "Keep known grades; use nonpending result; follow new status.";
const age = (seconds: number) => ` Local sign-in elapsed at observation: ${seconds}s.`;
const singlePrefix = "Sign-in to Brightspace is still in progress, so grades for this course could not be fetched yet. ";
const allPrefix = `Sign-in to Brightspace is still in progress, so grades for 1 course(s) (${B}) could not be fetched yet. `;
const expired = "Authentication expired. Auto-reauthentication was attempted but failed. " +
  `Please run \`${AUTH_COMMAND}\` in your terminal, then try again.`;
const genericFull = "Brightspace sign-in is answering its own verification code from the saved authenticator " +
  "enrollment. No phone approval is being requested, so don't ask the user to approve anything. " +
  "Call this tool again right away: the next call joins the same sign-in and returns the result " +
  "as soon as it completes.";
const genericBrief = "Brightspace sign-in is already in progress, answering its own verification code; another call, " +
  "possibly in another open chat, has the details. Retry this call once the sign-in completes. " +
  "Don't ask the user to approve anything.";
type End = { started: number; ended?: number; outcome?: string; relayed?: boolean };
type HttpRead = { route: string; session: "old" | "fresh" | "none" | "unexpected" };

let child: Child;
let exitListeners = 0;
let clients: D2LApiClient[];
let relayRoot: string | undefined;
let releaseBarrier: (() => void) | undefined;

beforeEach(() => {
  exitListeners = process.listenerCount("exit");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubEnv("D2L_NOTIFY", "0");
  vi.stubEnv("D2L_ANONYMOUS_TELEMETRY", "false");
  vi.stubEnv("D2L_NO_UPDATE_CHECK", "1");
  clearUpdateNotice();
  child = nextChild();
  vi.mocked(execFileSync).mockReturnValue("12345 100\n" as never);
  vi.spyOn(process, "kill").mockReturnValue(true);
  clients = [];
  relayRoot = undefined;
  releaseBarrier = undefined;
});

async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1000) {
    await vi.advanceTimersByTimeAsync(Math.min(1000, left));
    await realTurn();
  }
  await vi.advanceTimersByTimeAsync(0);
  await realTurn();
}
async function until(predicate: () => boolean, description: string): Promise<void> {
  for (let turns = 0; turns < 40; turns++) {
    await pass(0);
    if (predicate()) return;
  }
  expect(predicate(), description).toBe(true);
}
function tracked<T>(promise: Promise<T>) {
  const state: { value?: T; error?: unknown; settled: boolean; at?: number; monoAt?: number } = { settled: false };
  const settled = promise.then(
    value => { state.value = value; state.settled = true; state.at = Date.now(); state.monoAt = performance.now(); },
    error => { state.error = error; state.settled = true; state.at = Date.now(); state.monoAt = performance.now(); },
  );
  return { state, settled };
}

afterEach(async () => {
  try {
    releaseBarrier?.();
    if (relayRoot) fs.rmSync(relayRoot, { recursive: true, force: true });
    closeChildren();
    await pass(2000);
    for (const client of clients) client.clearCache();
    expect(process.listenerCount("exit")).toBe(exitListeners);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

function fakeToken(label: "old" | "fresh"): TokenData {
  return {
    accessToken: "synthetic-" + label, tenantOrigin: BASE, uniqueName: "fictional",
    capturedAt: Date.now(), expiresAt: Date.now() + 3_600_000, source: "browser",
  };
}
function clientFixture(options: { warm?: boolean; sessionDir?: string } = {}) {
  let stored = options.warm ? fakeToken("old") : null;
  let fingerprint = 1;
  const sessionReads: Array<{ present: boolean }> = [];
  const replace = (value: TokenData | null) => { stored = value; fingerprint++; };
  const store: NonNullable<TokenManagerOptions["sessionStore"]> = {
    async load() { sessionReads.push({ present: stored !== null }); return stored; },
    async save(value) { replace(value); },
    async clear() { replace(null); },
    async fingerprint() { return stored ? String(fingerprint) : null; },
    async saveIfCurrent(value, expected) {
      if (JSON.stringify(stored) !== JSON.stringify(expected)) return false;
      replace(value); return true;
    },
    async clearIfCurrent(expected) {
      if (JSON.stringify(stored) !== JSON.stringify(expected)) return false;
      replace(null); return true;
    },
  };
  const mint = vi.fn(async () => { throw new Error("unexpected synthetic mint"); });
  const xsrf = vi.fn(async () => { throw new Error("unexpected synthetic xsrf"); });
  const manager = new TokenManager({ sessionStore: store, baseUrl: BASE, mint, fetchXsrf: xsrf });
  const runner = new AuthRunner(options.sessionDir ? { sessionDir: options.sessionDir } : {});
  const announce = vi.fn();
  const callbacks: End[] = [];
  const client = new D2LApiClient({
    baseUrl: BASE, tokenManager: manager,
    onAuthExpired: async () => {
      const current: End = { started: Date.now() };
      callbacks.push(current);
      try {
        const result = await signInWithApprovalPrompt(
          () => runner.run(announce), undefined,
          (first, next) => runner.joinApproval(first, next), () => runner.toldApproval(),
        );
        current.outcome = result ? "completed" : "false";
        return result;
      } catch (error) {
        current.outcome = error instanceof AuthProcessError ? error.kind : "unexpected";
        current.relayed = error instanceof AuthProcessError && error.relayed;
        throw error;
      } finally {
        current.ended = Date.now();
      }
    },
  });
  clients.push(client);
  const reads = vi.spyOn(client, "get");
  const calls: HttpRead[] = [];
  const invalid: string[] = [];
  let barrier: Promise<void> | undefined;
  let staleB = false;
  const beginInitialFanout = () => {
    const latch = deferred<void>();
    staleB = true;
    barrier = latch.promise;
    releaseBarrier = () => { barrier = undefined; latch.resolve(); };
  };
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw);
    const route = url.pathname + url.search;
    const auth = new Headers(init?.headers).get("Authorization");
    const session = auth === "Bearer synthetic-old" ? "old"
      : auth === "Bearer synthetic-fresh" ? "fresh" : auth === null ? "none" : "unexpected";
    calls.push({ route, session });
    if (url.origin !== BASE || (route !== V && init?.method !== "GET")) {
      invalid.push("wrong-origin-or-method"); throw new Error("unexpected synthetic request");
    }
    if (route === V && session === "none") return Response.json(versions);
    if (session === "none" || session === "unexpected") {
      invalid.push("wrong-session"); throw new Error("unexpected synthetic session");
    }
    if (route === E) return Response.json(enrollments);
    const id = route === gradePath(A) || route === quizPath(A) ? A
      : route === gradePath(B) || route === quizPath(B) ? B : undefined;
    if (id === undefined) { invalid.push("wrong-route"); throw new Error("unexpected synthetic route"); }
    if (barrier) await barrier;
    if (id === B && staleB && session === "old") return new Response("expired", { status: 401 });
    return Response.json(route === gradePath(id) ? [row(id)] : []);
  });
  vi.stubGlobal("fetch", fetch);
  const config: AppConfig = {
    baseUrl: BASE, sessionDir: options.sessionDir ?? "/not-used-in-synthetic-fixture",
    tokenTtl: 3600, headless: true, telemetry: false, courseFilter: { activeOnly: true },
  };
  const { call } = captureTool(server => registerGetMyGrades(server, client, config));
  return {
    client, runner, reads, call: (args: { courseId?: number }): Promise<Wire> => call(args),
    callbacks, calls, invalid, sessionReads, announce, mint, xsrf,
    beginInitialFanout, replaceFresh: () => replace(fakeToken("fresh")),
  };
}
function expectNoSideEffects(fixture: ReturnType<typeof clientFixture>) {
  expect(fixture.invalid).toEqual([]);
  expect(fixture.announce).not.toHaveBeenCalled();
  expect(fixture.mint).not.toHaveBeenCalled();
  expect(fixture.xsrf).not.toHaveBeenCalled();
}
function expectPending(wire: Wire, id: number, automatic = true) {
  expect(wire.isError).toBeUndefined();
  expect(wire.content).toHaveLength(1);
  const payload = decode(wire);
  expect(payload).toEqual({ courseId: id, grades: [], authPending: true, notice: expect.any(String) });
  if (automatic) expect(payload.notice).toMatch(/sign-in.*(?:in progress|verification code)/i);
  expect(payload.notice).not.toMatch(/enter \d+|approve the sign-in request/i);
}
function expectRead(wire: Wire, id: number) {
  expect(wire.isError).toBeUndefined();
  const payload = decode(wire);
  expect(payload).toMatchObject({
    courseId: id, gradeUrl: gradeUrl(id), gradeCoverage: "apiOnly",
    grades: [{ name: row(id).GradeObjectName, pointsNumerator: 95 }],
  });
  expect(payload).not.toHaveProperty("authPending");
  expect(payload).not.toHaveProperty("quizzesUnavailable");
}
const sortedHttp = (reads: HttpRead[]) => reads.map(x => x.route + "|" + x.session).sort();
function checkObservation(callbacks: End[], from: number, length: number, kind: string) {
  expect(callbacks.slice(from)).toHaveLength(length);
  for (const observation of callbacks.slice(from)) {
    expect(observation.outcome).toBe(kind);
    expect(observation.ended).toBeDefined();
    expect(observation.ended! - observation.started).toBeGreaterThanOrEqual(0);
    expect(observation.ended! - observation.started).toBeLessThanOrEqual(55_000);
  }
}

it("cold aggregate enrollment waits on one automatic sign-in before any data request", async () => {
  const f = clientFixture();
  const result = tracked(f.call({}));
  await until(() => vi.mocked(spawn).mock.calls.length === 1 && f.callbacks.length === 1, "cold child started");
  expect(f.calls).toEqual([{ route: V, session: "none" }]);
  expect(f.reads.mock.calls).toEqual([getE]);
  const startedAt = performance.now();
  await pass(15_000);
  child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
  await pass(39_999);
  expect(result.state.settled).toBe(false);
  await pass(1);
  await until(() => result.state.settled, "cold pending settled");
  expect(result.state.error).toBeUndefined();
  const wire = result.state.value!;
  expect(wire.isError).toBe(true);
  expect(resultErrorKind(wire)).toBe("auth");
  expect(wire.content).toHaveLength(1);
  expect(wire.content[0].text).toContain("answering its own verification code");
  expect(wire.content[0].text).not.toMatch(/enter \d+|approve the sign-in request/i);
  checkObservation(f.callbacks, 0, 1, "automaticPending");
  expect(f.callbacks[0].ended! - f.callbacks[0].started).toBe(55_000);
  expect(f.client.stats().statusClasses["2xx"]).toBe(0);
  expect(f.client.stats().tokenRefreshes).toBe(0);
  expect(f.runner.busy()).toBe(true);
  expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  expect(f.calls).toEqual([{ route: V, session: "none" }]);
  expectNoSideEffects(f);
  expect(result.state.monoAt! - startedAt).toBe(55_000);
  expect(wire.content[0].text).toBe("Grades could not be read yet. " + full + age(55));
});

it("warm grade reads distinguish coalesced GETs, owned login, two pending retries and actual recovery", async () => {
  const f = clientFixture({ warm: true });
  await f.client.get(getE[0] as string, { ttl: 3_600_000 });
  f.reads.mockClear();
  expect(f.calls).toEqual([{ route: V, session: "none" }, { route: E, session: "old" }]);
  f.beginInitialFanout();
  const all = tracked(f.call({}));
  await until(() => f.calls.length === 6, "all four independent HTTP sends started");
  // Caller initiation order is deterministic; concurrent HTTP responses need
  // not have a particular completion order.
  expect(f.reads.mock.calls).toEqual([getE, getG(A), getG(B), getQ(A), getQ(B)]);
  expect(sortedHttp(f.calls.slice(2))).toEqual(sortedHttp([gradePath(A), gradePath(B), quizPath(A), quizPath(B)]
    .map(route => ({ route, session: "old" }))));
  const duplicate = tracked(f.call({ courseId: B }));
  await until(() => f.client.stats().coalescedJoins === 2, "same B requests joined before release");
  expect(f.reads.mock.calls.slice(5)).toEqual([getQ(B), getG(B)]);
  releaseBarrier!();
  await until(() => f.callbacks.length === 2 && vi.mocked(spawn).mock.calls.length === 1, "distinct failed routes join one child");
  expect(f.calls).toHaveLength(6);
  const startedAt = performance.now();
  await pass(15_000);
  child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
  await pass(40_000);
  await until(() => all.state.settled && duplicate.state.settled, "parallel answers settled");
  expect(all.state.error).toBeUndefined();
  expect(duplicate.state.error).toBeUndefined();
  const aggregate = all.state.value!;
  const specific = duplicate.state.value!;
  expect(aggregate.isError).toBeUndefined();
  const payload = decode(aggregate);
  expect(payload).toMatchObject({
    gradeCoverage: "apiOnly", authPending: true, unavailableCourseIds: [B], restrictedCourses: [],
    courses: [
      { courseId: A, courseName: "Course " + A, gradeUrl: gradeUrl(A),
        grades: [{ name: row(A).GradeObjectName, pointsNumerator: 95 }] },
      { courseId: B, courseName: "Course " + B, grades: [], authPending: true },
    ],
  });
  expect(payload.courses[1]).toEqual({ courseId: B, courseName: "Course " + B, grades: [], authPending: true });
  expect(payload.courses[0]).not.toHaveProperty("authPending");
  expect(payload).not.toHaveProperty("failedCourses");
  expectPending(specific, B);
  expect(notice(aggregate).startsWith(allPrefix)).toBe(true);
  expect(notice(specific).startsWith(singlePrefix)).toBe(true);
  const texts = [notice(aggregate).slice(allPrefix.length), notice(specific).slice(singlePrefix.length)];
  expect(texts.filter(text => text.includes("Brightspace sign-in is already in progress"))).toHaveLength(1);
  const short = texts.find(text => text.includes("Brightspace sign-in is already in progress"))!;
  expect(short.length).toBeLessThan(texts.find(text => text !== short)!.length);
  expect(all.state.monoAt! - startedAt).toBe(55_000);
  expect(duplicate.state.monoAt! - startedAt).toBe(55_000);
  const observed = [...texts.sort()];
  checkObservation(f.callbacks, 0, 2, "automaticPending");
  expect(f.client.stats().statusClasses["401"]).toBe(2);
  expect(f.client.stats().statusClasses["2xx"]).toBe(3);
  expect(f.client.stats().tokenRefreshes).toBe(0);
  expect(f.runner.busy()).toBe(true);
  for (let i = 0; i < 2; i++) {
    await pass(15_000);
    const prior = f.callbacks.length;
    const before = f.calls.length;
    const again = tracked(f.call({ courseId: B }));
    await until(() => f.callbacks.length === prior + 2, "sequential retry entered both auth waits");
    await pass(55_000);
    await until(() => again.state.settled, "sequential retry answered pending");
    expect(again.state.error).toBeUndefined();
    expectPending(again.state.value!, B);
    expect(again.state.monoAt! - startedAt).toBe(125_000 + i * 70_000);
    observed.push(notice(again.state.value!));
    checkObservation(f.callbacks, prior, 2, "automaticPending");
    expect(f.calls).toHaveLength(before);
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
    expect(f.runner.busy()).toBe(true);
  }
  await pass(15_000);
  const prior = f.callbacks.length;
  const recovered = tracked(f.call({ courseId: B }));
  await until(() => f.callbacks.length === prior + 2, "recovery retry entered both waits");
  const before = f.calls.length;
  await pass(2000);
  f.replaceFresh();
  child.emit("close", 0);
  await until(() => recovered.state.settled, "actual requested grade data returned");
  expect(recovered.state.error).toBeUndefined();
  expectRead(recovered.state.value!, B);
  checkObservation(f.callbacks, prior, 2, "completed");
  expect(sortedHttp(f.calls.slice(before))).toEqual(sortedHttp([gradePath(B), quizPath(B)].map(route => ({ route, session: "fresh" }))));
  expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  expect(f.runner.busy()).toBe(false);
  expect(f.client.stats().tokenRefreshes).toBe(0);
  expect(f.client.stats().statusClasses["2xx"]).toBe(5);
  const beforeFinal = f.calls.length;
  const completedAll = await f.call({});
  const final = decode(completedAll);
  expect(completedAll.isError).toBeUndefined();
  expect(final).not.toHaveProperty("authPending");
  expect(final).not.toHaveProperty("unavailableCourseIds");
  expect(final.courses.map((course: { courseId: number }) => course.courseId)).toEqual([A, B]);
  expect(final.courses.map((course: { grades: Array<{ pointsNumerator: number }> }) => course.grades[0].pointsNumerator)).toEqual([95, 95]);
  // A's 2-minute grade TTL elapsed during the three-minute synthetic wait;
  // its 10-minute quizzes and the 1-hour enrollment have not expired.
  expect(f.calls.slice(beforeFinal)).toEqual([{ route: gradePath(A), session: "fresh" }]);
  expectNoSideEffects(f);
  expect(observed.join("\n---\n")).toBe([...[full + age(55), brief + age(55)].sort(),
    singlePrefix + full + age(125), singlePrefix + full + age(195)].join("\n---\n"));
});

it.each([true, false])("relayed owner ending with usable session=%s does not itself prove grade recovery", async usable => {
  relayRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brightspace-674-relay-"));
  const lock = path.join(relayRoot, ".auth.lock");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "challenge.json"), JSON.stringify({ kind: "automatic" }));
  const f = clientFixture({ sessionDir: relayRoot });
  const result = tracked(f.call({ courseId: B }));
  await until(() => f.callbacks.length === 2 && vi.mocked(spawn).mock.calls.length === 1, "one probe child started");
  child.stdout.write("AUTH_RELAYED\nAUTH_AUTOMATIC_PENDING\n");
  await pass(1);
  child.emit("close", 2);
  await pass(8_000);
  expect(result.state.settled).toBe(false);
  expect(f.calls).toEqual([{ route: V, session: "none" }]);
  if (usable) f.replaceFresh();
  fs.rmSync(lock, { recursive: true });
  await pass(2000);
  await until(() => result.state.settled, "relay ended and actual client rechecked token");
  expect(result.state.error).toBeUndefined();
  checkObservation(f.callbacks, 0, 2, "completed");
  expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1); // probe, not the owning browser
  if (usable) {
    expectRead(result.state.value!, B);
    expect(sortedHttp(f.calls.slice(1))).toEqual(sortedHttp([gradePath(B), quizPath(B)].map(route => ({ route, session: "fresh" }))));
  } else {
    expectPending(result.state.value!, B, false);
    expect(notice(result.state.value!)).toContain("Authentication expired.");
    expect(f.calls).toEqual([{ route: V, session: "none" }]);
  }
  expect(f.runner.busy()).toBe(false);
  expectNoSideEffects(f);
  if (!usable) expect(notice(result.state.value!)).toBe("Brightspace could not return grades for this course. " + expired);
});

it("aborting one numbered approval waiter leaves another on the same child", async () => {
  const runner = new AuthRunner();
  const initial = tracked(runner.run());
  child.stdout.write("MFA_NUMBER:47\n");
  await until(() => initial.state.settled, "number was answered");
  expect(initial.state.error).toBeInstanceOf(AuthProcessError);
  const first = initial.state.error as AuthProcessError;
  expect(first.kind).toBe("mfaPending");
  const abort = new AbortController();
  const left = tracked(runner.joinApproval(first, { deadline: Date.now() + 55_000, signal: abort.signal }));
  const stayed = tracked(runner.joinApproval(first, { deadline: Date.now() + 55_000 }));
  await pass(1000);
  abort.abort();
  await until(() => left.state.settled, "one waiter stopped");
  expect(left.state.error).toMatchObject({ kind: "mfaPending", numberMatch: "47" });
  expect(stayed.state.settled).toBe(false);
  expect(runner.busy()).toBe(true);
  expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  child.emit("close", 0);
  await until(() => stayed.state.settled, "other waiter finished");
  expect(stayed.state.value).toBe(true);
  expect(runner.busy()).toBe(false);
});

it("a still-pending relayed owner gives bounded grade advice without a guessed age", async () => {
  relayRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brightspace-674-relay-"));
  const lock = path.join(relayRoot, ".auth.lock");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "challenge.json"), JSON.stringify({ kind: "automatic" }));
  const f = clientFixture({ sessionDir: relayRoot });
  const result = tracked(f.call({ courseId: B }));
  await until(() => f.callbacks.length === 2 && vi.mocked(spawn).mock.calls.length === 1, "one probe child started");
  child.stdout.write("AUTH_RELAYED\nAUTH_AUTOMATIC_PENDING\n");
  await pass(1);
  child.emit("close", 2);
  await pass(55_000);
  await until(() => result.state.settled, "relayed challenge still pending");
  expect(result.state.error).toBeUndefined();
  expectPending(result.state.value!, B);
  checkObservation(f.callbacks, 0, 2, "automaticPending");
  expect(f.callbacks.every(c => c.relayed)).toBe(true);
  expect(fs.existsSync(lock)).toBe(true);
  expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  expect(f.calls).toEqual([{ route: V, session: "none" }]);
  expect(f.reads.mock.calls).toEqual([getQ(B), getG(B)]);
  expectNoSideEffects(f);
  expect(notice(result.state.value!)).toBe(singlePrefix + full);
});

it("local ages survive wall correction and deduplication but reset for the next owned child", async () => {
  const runner = new AuthRunner();
  const owner = tracked(runner.run());
  const sibling = tracked(runner.run());
  await until(() => vi.mocked(spawn).mock.calls.length === 1, "one local child");
  const startedAt = performance.now();
  await pass(15_000);
  child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
  await pass(10_000);
  const beforeCorrection = performance.now();
  vi.setSystemTime(Date.now() - 120_000);
  expect(performance.now()).toBe(beforeCorrection);
  await pass(5000);
  const afterCorrection = performance.now();
  vi.setSystemTime(Date.now() + 60_000);
  expect(performance.now()).toBe(afterCorrection);
  await pass(25_000);
  await until(() => owner.state.settled && sibling.state.settled, "both automatic observations");
  expect(owner.state.monoAt! - startedAt).toBe(55_000);
  expect(sibling.state.monoAt! - startedAt).toBe(55_000);
  const first = owner.state.error as AuthProcessError;
  const other = sibling.state.error as AuthProcessError;
  for (const error of [first, other]) {
    expect(error).toBeInstanceOf(AuthProcessError);
    expect(error.kind).toBe("automaticPending");
    expect(error.relayed).toBe(false);
    expect(Object.keys(error).sort()).toEqual(Object.keys(new AuthProcessError("automaticPending", "synthetic")).sort());
  }
  const firstText = authPendingNotice(first);
  const otherText = authPendingNotice(other, "grades");
  expect(firstText).toBe(genericFull);
  expect(otherText.length).toBeLessThan(firstText.length);
  child.emit("close", 0);
  await until(() => !runner.busy(), "first owned child finished");
  child = nextChild();
  const next = tracked(runner.run());
  await until(() => vi.mocked(spawn).mock.calls.length === 2, "new owned child");
  const nextStartedAt = performance.now();
  child.stdout.write("AUTH_AUTOMATIC_PENDING\n");
  await pass(45_000);
  await until(() => next.state.settled, "new attempt still pending");
  expect(next.state.monoAt! - nextStartedAt).toBe(45_000);
  expect(next.state.error).toBeInstanceOf(AuthProcessError);
  expect((next.state.error as AuthProcessError).kind).toBe("automaticPending");
  expect(vi.mocked(spawn)).toHaveBeenCalledTimes(2);
  const nextText = authPendingNotice(next.state.error, "grades");
  const oldAgain = authPendingNotice(other, "grades");
  await pass(1000);
  const manual = tracked(runner.run());
  await pass(0);
  child.stdout.write("MFA_NUMBER:47\n");
  await until(() => manual.state.settled, "new number supersedes automatic observation");
  expect(manual.state.error).toMatchObject({ kind: "mfaPending", numberMatch: "47" });
  const numberNotice = authPendingNotice(manual.state.error, "grades");
  expect(numberNotice).toContain("enter 47");
  expect(numberNotice).not.toContain("Local sign-in elapsed");
  expect(numberNotice).not.toContain("Unattended:");
  expect(vi.mocked(spawn)).toHaveBeenCalledTimes(2);
  expect([otherText, nextText, oldAgain].join("\n---\n")).toBe(
    [brief + age(55), full + age(45), brief + age(55)].join("\n---\n"));
});

it("keeps a readable course when the other returns a terminal residual 401", async () => {
  const f = clientFixture({ warm: true });
  f.reads.mockImplementation(async route => {
    if (route === getE[0]) return enrollments as never;
    if (route === getG(A)[0]) return [row(A)] as never;
    if (route === getG(B)[0]) throw new ApiError(401, route, "synthetic final refusal");
    if (route === getQ(A)[0] || route === getQ(B)[0]) return [] as never;
    throw new Error("unexpected synthetic route");
  });
  const result = await f.call({});
  const payload = decode(result);
  expect(result.isError).toBeUndefined();
  expect(payload).toMatchObject({ gradeCoverage: "apiOnly", authPending: true, unavailableCourseIds: [B], restrictedCourses: [],
    courses: [
      { courseId: A, courseName: "Course " + A, gradeUrl: gradeUrl(A),
        grades: [{ name: row(A).GradeObjectName, pointsNumerator: 95 }] },
      { courseId: B, courseName: "Course " + B, grades: [], authPending: true },
    ],
  });
  expect(payload.courses[1]).toEqual({ courseId: B, courseName: "Course " + B, grades: [], authPending: true });
  expect(payload.courses[0]).not.toHaveProperty("authPending");
  expect(payload).not.toHaveProperty("failedCourses");
  expect(f.reads.mock.calls).toEqual([getE, getG(A), getG(B), getQ(A), getQ(B)]);
  expect(f.calls).toEqual([]);
  expect(f.callbacks).toEqual([]);
  expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  expectNoSideEffects(f);
  expect(payload.notice).toBe(`Brightspace could not return grades for 1 course(s) (${B}). ` + expired);
});

it("keeps generic automatic and every other grade error kind and error envelope unchanged", () => {
  expect(authPendingNotice(new AuthProcessError("automaticPending", "synthetic"))).toBe(genericFull);
  expect(authPendingNotice(new AuthProcessError("automaticPending", "synthetic", undefined, true))).toBe(genericBrief);
  const kinds = ["busy", "cooldown", "unsupported", "secureStorage", "transport", "timeout", "failed",
    "mfaPending", "inProgress", "browserInstall", "dependencyMissing", "cancelled", "mfaHeld", "stuck"] as const satisfies readonly AuthFailureKind[];
  for (const kind of kinds) {
    const fixture = () => new AuthProcessError(kind, "synthetic", kind === "mfaPending" ? "47" : undefined);
    expect(authPendingNotice(fixture(), "grades")).toBe(authPendingNotice(fixture()));
    const plain = sanitizeError(fixture());
    const grade = sanitizeError(fixture(), "grades");
    expect(grade).toEqual(plain);
    expect(resultErrorKind(grade)).toBe(resultErrorKind(plain));
  }
  const errors = [
    new TokenRefreshError("synthetic"), new ApiError(401, "/synthetic", "expired"),
    new CredentialRejectedError("/synthetic", "Replace synthetic credential"),
    new ApiError(403, "/synthetic", "refused"), new ApiError(500, "/synthetic", "failed"),
  ];
  for (const error of errors) {
    const plain = sanitizeError(error);
    const grade = sanitizeError(error, "grades");
    expect(grade).toEqual(plain);
    expect(resultErrorKind(grade)).toBe(resultErrorKind(plain));
  }
  expect(vi.mocked(spawn)).not.toHaveBeenCalled();
});
