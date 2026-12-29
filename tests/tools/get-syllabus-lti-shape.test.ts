import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, CredentialRejectedError, DEFAULT_CACHE_TTLS } from "../../src/api/index.js";
import { registerGetSyllabus } from "../../src/tools/get-syllabus.js";
import { le, lp, parse, toolHandler } from "./tool-fixtures.js";

const id = 101;
const global = (p: string) => "/d2l/api/le/1.0" + p;
const overviewPath = le(id, "/overview");
const attachmentPath = le(id, "/overview/attachment");
const legacyPath = global("/lti/link/101/");
const advantagePath = global("/ltiadvantage/links/orgunit/101/");
const tocPath = le(id, "/content/toc");
const sibling = { Name: "Course syllabus", URL: "https://sibling.invalid/launch", IsEnabled: true, IsAvailable: true };
const siblingSource = { title: "Course syllabus", location: "lti-link", url: "https://sibling.invalid/launch" };

async function read(legacy: unknown, advantage: unknown[] = [sibling]) {
  const externalFetch = vi.fn(async () => { throw new Error("Unexpected external fixture request"); });
  vi.stubGlobal("fetch", externalFetch);
  const trace: unknown[] = [];
  const get = vi.fn(async (p: string, opts: unknown) => {
    trace.push(["get", p, opts]);
    if (p === overviewPath) return { Description: null };
    if (p === legacyPath) {
      if (legacy instanceof Error) throw legacy;
      return legacy;
    }
    if (p === advantagePath) return { Objects: advantage, Next: null };
    if (p === tocPath) return { Modules: [] };
    throw new Error("Unexpected fixture path");
  });
  const getRaw = vi.fn(async (p: string) => {
    trace.push(["raw", p]);
    throw new ApiError(404, p, "Not Found");
  });
  const call = toolHandler(registerGetSyllabus, { le, lp, leGlobal: global, get, getRaw });
  const reply = await call({ courseId: id });
  const opts = { ttl: DEFAULT_CACHE_TTLS.courseContent };
  expect(trace).toStrictEqual([
    ["get", overviewPath, opts], ["raw", attachmentPath], ["get", legacyPath, opts],
    ["get", advantagePath, opts], ["get", tocPath, opts],
  ]);
  expect(externalFetch).not.toHaveBeenCalled();
  return reply;
}

async function answer(legacy: unknown, advantage?: unknown[]) {
  const reply = await read(legacy, advantage);
  expect(reply.isError).toBeUndefined();
  return parse(reply);
}

function unavailable(result: any, reason: string, status?: number) {
  expect(result.externalSyllabusDiscovery?.unavailable?.[0]?.reason ?? "missing").toBe(reason);
  expect(result.externalSyllabusDiscovery).toMatchObject({
    complete: false,
    unavailable: [{ lookup: "lti-links", reason, ...(status === undefined ? {} : { status }) }],
  });
  expect(result.externalSyllabusDiscovery.unavailable).toStrictEqual([
    { lookup: "lti-links", reason, ...(status === undefined ? {} : { status }) },
  ]);
  expect(result.externalSyllabusDiscovery.note).toContain("Missing external sources here does not mean the course has no syllabus.");
}

async function malformed(legacy: unknown) {
  const result = await answer(legacy);
  expect(result.courseId).toBe(id);
  expect(result.description).toBeNull();
  expect(result.hasAttachment).toBe(false);
  expect(result.externalSyllabusSources).toStrictEqual([siblingSource]);
  unavailable(result, "response-unreadable");
  expect(result.externalSyllabusDiscovery.notChecked).toBeUndefined();
  expect(result.externalSyllabusDiscovery.note).toContain("course LTI links: Brightspace did not return a link list");
  expect(result.externalSyllabusDiscovery.note).not.toContain("network error");
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("get_syllabus legacy LTI list read coverage", () => {
  it("does not claim complete discovery from a null LTI list", async () => { await malformed(null); });
  it("does not claim complete discovery from an unrecognized LTI envelope", async () => { await malformed({ Objects: [] }); });
  it("does not claim complete discovery from a numeric LTI response", async () => { await malformed(0); });
  it("does not claim complete discovery from a textual LTI response", async () => { await malformed("fixture text"); });
  it("names an unreadable LTI lookup even when no sibling source was found", async () => {
    const result = await answer({}, []);
    expect(result.externalSyllabusSources).toBeUndefined();
    unavailable(result, "response-unreadable");
    expect(result.externalSyllabusDiscovery.notChecked).toStrictEqual(["course-navbar"]);
  });
  it("keeps known empty LTI lists complete alongside a valid sibling", async () => {
    const result = await answer([]);
    expect(result.externalSyllabusSources).toStrictEqual([siblingSource]);
    expect(result.externalSyllabusDiscovery).toBeUndefined();
  });
  it("keeps known empty discovery and the existing unchecked navbar notice", async () => {
    const result = await answer([], []);
    expect(result.externalSyllabusSources).toBeUndefined();
    expect(result.externalSyllabusDiscovery).toMatchObject({
      complete: false, unavailable: [], notChecked: ["course-navbar"],
    });
  });
  it("preserves valid legacy link visibility, source order and query stripping", async () => {
    const result = await answer([
      { Title: "Syllabus A", Url: "https://first.invalid/launch?ctx=fixture", IsVisible: true },
      { Title: "Syllabus Hidden", Url: "https://hidden.invalid/launch", IsVisible: false },
      { Title: "Homework tool", Url: "https://other.invalid/launch", IsVisible: true },
    ]);
    expect(result.externalSyllabusSources).toStrictEqual([
      { title: "Syllabus A", location: "lti-link", url: "https://first.invalid/launch" },
      siblingSource,
    ]);
    expect(result.externalSyllabusDiscovery).toBeUndefined();
  });
  it("retains HTTP 403 permission classification", async () => {
    const result = await answer(new ApiError(403, legacyPath, "Forbidden"));
    expect(result.externalSyllabusSources).toStrictEqual([siblingSource]);
    unavailable(result, "permission-denied", 403);
    expect(result.externalSyllabusDiscovery.note).toContain("permission denied");
  });
  it("retains HTTP 404 request-failed classification", async () => {
    const result = await answer(new ApiError(404, legacyPath, "Not Found"));
    expect(result.externalSyllabusSources).toStrictEqual([siblingSource]);
    unavailable(result, "request-failed", 404);
    expect(result.externalSyllabusDiscovery.note).toContain("HTTP 404");
  });
  it("retains HTTP 503 request-failed classification", async () => {
    const result = await answer(new ApiError(503, legacyPath, "Unavailable"));
    expect(result.externalSyllabusSources).toStrictEqual([siblingSource]);
    unavailable(result, "request-failed", 503);
    expect(result.externalSyllabusDiscovery.note).toContain("HTTP 503");
  });
  it("keeps an actual transport failure distinct from a malformed response", async () => {
    const result = await answer(new TypeError("fixture network failure"));
    expect(result.externalSyllabusSources).toStrictEqual([siblingSource]);
    unavailable(result, "request-failed");
    expect(result.externalSyllabusDiscovery.note).toContain("network error");
  });
  it("retains the sign-in failure answer rather than masking it with a sibling", async () => {
    const guidance = "Fixture sign-in error";
    const result = await read(new CredentialRejectedError(legacyPath, guidance));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(guidance);
  });
});
