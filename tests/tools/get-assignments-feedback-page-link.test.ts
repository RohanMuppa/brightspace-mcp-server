import { expect, it, vi } from "vitest";
import { ApiError, D2LApiClient } from "../../src/api/index.js";
import { registerGetAssignments } from "../../src/tools/get-assignments.js";
import { tokenManager, token } from "../api/fixtures.js";
import { le, lp, toolHandler, parse } from "./tool-fixtures.js";
import { withFilter, COURSE_A, COURSE_B, enrollmentPage, mfaPending } from "./course-tool-fixtures.js";

vi.mock("../../src/utils/update-checker.js", () => ({ getUpdateNotice: vi.fn(() => null) }));

const BASE = "https://school.invalid";
const FIELD = "submissionFeedbackPageUrl";
const pagePath = (course: number, folder: unknown = 55) =>
  "/d2l/lms/dropbox/user/folder_user_view_feedback.d2l?db=" + folder + "&grpid=0&ou=" + course;
const POSITIVE = '<html><table><tr><td><label>700</label></td><td><span class="dfl"><a href="https://other.invalid/fixture?d2lSessionVal=synthetic-marker">photo.jpg</a></span></td></tr></table></html>';
const HEADER_ONLY = '<html><table><tr><th>Submission ID</th><th>Submission(s)</th></tr></table></html>';
const NOT_SUBMITTED = "<html><p>No submissions made for this assignment</p></html>";
const LOGIN = "<html><title>Sign in</title></html>";
const known = [{ Id: 700, SubmittedBy: { Identifier: "7", DisplayName: "Fixture" }, SubmissionDate: "2026-12-01T00:00:00Z", Comment: null, Files: [{ FileId: 77, FileName: "photo.jpg", Size: 260 }] }];
const denied = () => new ApiError(403, "/fixture", "Refused");
const failed = () => new ApiError(500, "/fixture", "Unavailable");

type Options = {
  folderId?: unknown; group?: number | null; omitGroup?: boolean; hidden?: boolean;
  list?: unknown; page?: string | null | Error;
  baseUrl?: string; origin?: string; originThrows?: boolean;
  all?: boolean; groupRows?: unknown[]; actualPage?: (path: string) => Promise<string | null>;
};
function own<T>(o: Options, k: keyof Options, fallback: T): T {
  return Object.hasOwn(o, k) ? o[k] as T : fallback;
}
async function run(opts: Options = {}) {
  const folderId = own(opts, "folderId", 55);
  const origin = own(opts, "origin", BASE);
  const baseUrl = own(opts, "baseUrl", BASE);
  const group = own(opts, "group", null);
  const list = own(opts, "list", denied());
  const page = own(opts, "page", POSITIVE);
  const requests: unknown[][] = [];
  const api = {
    le, lp,
    get origin() {
      if (opts.originThrows) throw new Error("Fixture origin unavailable");
      return origin;
    },
    get: vi.fn(async (route: string, options?: unknown) => {
      requests.push(["get", route, options ?? null]);
      const course = route.includes("/" + COURSE_B.Id + "/") ? COURSE_B.Id : COURSE_A.Id;
      if (route === lp("/enrollments/myenrollments/?orgUnitTypeId=3&isActive=true")) return enrollmentPage(COURSE_A, true, "next");
      if (route === lp("/enrollments/myenrollments/?orgUnitTypeId=3&isActive=true&bookmark=next")) return enrollmentPage(COURSE_B, true);
      if (route === le(course, "/dropbox/folders/")) return [{ Id: folderId, Name: "Fixture assignment", DueDate: null, IsHidden: opts.hidden === true, ...(opts.omitGroup ? {} : { GroupTypeId: group }) }];
      if (route === le(course, "/quizzes/") || route === le(course, "/grades/")) return [];
      if (route === le(course, "/content/toc?ignoreDateRestrictions=true&ignoreModuleDateRestrictions=true")) return { Modules: [] };
      if (route === le(course, "/dropbox/folders/" + folderId + "/submissions/mysubmissions/")) {
        if (opts.all && course === COURSE_A.Id) return [];
        if (list instanceof Error) throw list;
        return list;
      }
      if (route === le(course, "/dropbox/folders/" + folderId + "/feedback/myFeedback/")) return { Score: 9, Feedback: { Text: "Fixture feedback" }, IsGraded: true, RubricAssessments: [] };
      if (route === lp("/users/whoami")) return { Identifier: "7" };
      if (route === lp("/" + course + "/groupcategories/" + group + "/groups/")) return opts.groupRows ?? [{ GroupId: 42, Enrollments: [7] }];
      throw new Error("Unexpected fixture API route");
    }),
    getPage: vi.fn(async (route: string) => {
      requests.push(["page", route]);
      if (opts.actualPage) return opts.actualPage(route);
      if (page instanceof Error) throw page;
      return page;
    }),
    getRaw: vi.fn(async () => { throw new Error("Unexpected fixture file read"); }),
  };
  const call = toolHandler(registerGetAssignments, api, { ...withFilter(), baseUrl } as any);
  const result = await call(opts.all ? {} : { courseId: COURSE_A.Id });
  expect(api.getRaw).not.toHaveBeenCalled();
  expect(result.isError).toBeUndefined();
  const data = parse(result);
  expect(JSON.stringify(data)).toBe(result.content[0].text);
  const rows: any[] = opts.all ? data.courses.flatMap((c: any) => c.assignments) : data.assignments;
  const legacy = JSON.parse(JSON.stringify(data));
  const legacyRows = opts.all ? legacy.courses.flatMap((c: any) => c.assignments) : legacy.assignments;
  for (const row of legacyRows) delete row[FIELD];
  expect(result.content.map((b: any) => b.text ?? "").join(" ")).not.toContain("synthetic-marker");
  expect(result.content.map((b: any) => b.text ?? "").join(" ")).not.toContain("https://other.invalid/fixture");
  return { result, data, rows, legacy, requests, pages: api.getPage.mock.calls.map(([p]) => p) };
}

function submitted(row: any) {
  expect(row).toMatchObject({ submissionStatus: "submitted", submissionSource: "feedbackPage", submission: null, submissions: null, submissionCount: null });
  expect(row.submissionStatusNote).toBe("Brightspace did not return this assignment's submission list, but its feedback page lists a submission, so it was submitted. File details are only shown on that page.");
}
function exactSingleReads(runResult: Awaited<ReturnType<typeof run>>, folder: unknown = 55, page = true) {
  const course = COURSE_A.Id, ttl = { ttl: 600_000 }, base = "/dropbox/folders/" + folder;
  expect(runResult.requests).toEqual([
    ["get", le(course, "/dropbox/folders/"), ttl],
    ["get", le(course, "/quizzes/"), ttl],
    ["get", le(course, "/grades/"), ttl],
    ["get", le(course, "/content/toc?ignoreDateRestrictions=true&ignoreModuleDateRestrictions=true"), { ttl: 1_800_000 }],
    ["get", le(course, base + "/submissions/mysubmissions/"), ttl],
    ...(page ? [["page", pagePath(course, folder)]] : []),
    ["get", le(course, base + "/feedback/myFeedback/"), ttl],
  ]);
}

it("links to the actual confirmed individual feedback page on each course", async () => {
  const a = await run(), b = await run({ list: failed(), omitGroup: true, baseUrl: BASE + "/" }), all = await run({ all: true });
  const positive = [a.rows[0], b.rows[0], all.rows[1]];
  for (const row of positive) submitted(row);
  exactSingleReads(a); exactSingleReads(b);
  expect(a.pages).toEqual([pagePath(COURSE_A.Id)]);
  expect(b.pages).toEqual([pagePath(COURSE_A.Id)]);
  expect(all.pages).toEqual([pagePath(COURSE_B.Id)]);
  expect(all.data.courses.map((c: any) => c.courseId)).toEqual([COURSE_A.Id, COURSE_B.Id]);
  expect(all.rows[0]).toMatchObject({ submissionStatus: "not_submitted", submissions: [], submissionCount: 0 });
  expect(all.rows[0]).not.toHaveProperty(FIELD);
  expect(a.rows[0].submissionHistoryUrl).toBe(BASE + "/d2l/lms/dropbox/user/folders_history.d2l?db=55&grpid=0&isprv=0&bp=0&ou=101");
  expect(a.rows[0].feedbackUrl).toBe(BASE + "/d2l/lms/grades/my_grades/main.d2l?ou=101");
  expect(positive.map(row => row[FIELD] ?? "absent").join("|")).toBe([BASE + pagePath(101), BASE + pagePath(101), BASE + pagePath(202)].join("|"));
});

it("does not add a link for known lists or an unconfirmed feedback page", async () => {
  for (const list of [[], { Objects: [] }, new ApiError(404, "/fixture", "Missing"), known]) {
    const r = await run({ list });
    expect(r.rows[0]).not.toHaveProperty(FIELD);
    expect(r.pages).toEqual([]);
    exactSingleReads(r, 55, false);
    expect(r.rows[0].submissionStatus).toBe(list === known ? "submitted" : "not_submitted");
  }
  for (const page of [HEADER_ONLY, NOT_SUBMITTED, LOGIN, null, failed()]) {
    const r = await run({ page });
    expect(r.rows[0]).not.toHaveProperty(FIELD);
    expect(r.rows[0]).toMatchObject({ submissionStatus: "unknown", submission: null, submissions: null, submissionCount: null });
    exactSingleReads(r);
  }
});

it("keeps a confirmed result when the optional link context is unsafe or unavailable", async () => {
  for (const options of [
    { baseUrl: undefined }, { baseUrl: "invalid" }, { baseUrl: "http://school.invalid" },
    { baseUrl: BASE + "/path" }, { baseUrl: BASE + "?fixture=1" }, { baseUrl: BASE + "#fixture" },
    { baseUrl: "https://fixture:fixture@school.invalid" }, { baseUrl: BASE + ":8443" },
    { origin: undefined }, { origin: "https://other.invalid" }, { originThrows: true },
    { folderId: 0 }, { folderId: 55.5 }, { folderId: "55" }, { folderId: Number.MAX_SAFE_INTEGER + 1 },
  ] satisfies Options[]) {
    const r = await run(options);
    submitted(r.rows[0]);
    expect(r.rows[0]).not.toHaveProperty(FIELD);
    exactSingleReads(r, own(options, "folderId", 55));
  }
});

it("does not guess a group link or read hidden folders", async () => {
  for (const groupRows of [[{ GroupId: 42, Enrollments: [7] }], []]) {
    const r = await run({ group: 9, groupRows });
    expect(r.rows[0]).not.toHaveProperty(FIELD);
    expect(r.rows[0].submissionStatus).toBe("unknown");
    expect(r.pages).toEqual([]);
    expect(r.rows[0].submissionHistoryUrl).toBe(groupRows.length ? BASE + "/d2l/lms/dropbox/user/folders_history.d2l?db=55&grpid=42&isprv=0&bp=0&ou=101" : null);
  }
  const hidden = await run({ hidden: true });
  expect(hidden.rows).toEqual([]);
  expect(hidden.pages).toEqual([]);
  expect(hidden.requests).toHaveLength(4);
});

it("does not start browser sign-in or read the page on a bearer-only client", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fixture network"));
  const onAuthExpired = vi.fn(async () => true);
  try {
    const client = new D2LApiClient({ baseUrl: BASE, tokenManager: tokenManager(token()), onAuthExpired });
    const r = await run({ actualPage: client.getPage.bind(client) });
    expect(r.rows[0]).not.toHaveProperty(FIELD);
    expect(r.rows[0].submissionStatus).toBe("unknown");
    exactSingleReads(r);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onAuthExpired).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

it("preserves the sign-in-pending result when the submission read is blocked", async () => {
  const r = await run({ list: mfaPending() });
  expect(r.data).toMatchObject({ courseId: 101, assignments: [], authPending: true });
  expect(r.pages).toEqual([]);
  expect(r.requests).toHaveLength(5);
});
