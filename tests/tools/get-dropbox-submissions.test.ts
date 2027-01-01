import { describe, it, expect } from "vitest";
import { courseClient, courseTool, le, parse as body, toolHandler } from "./tool-fixtures.js";
import { registerGetDropboxSubmissions } from "../../src/tools/get-dropbox-submissions.js";
import { ApiError, CredentialRejectedError } from "../../src/api/errors.js";

const COURSE_ID = 101;
const FOLDER_ID = 55;

const notFound = (): never => { throw new ApiError(404, "/dropbox/folders/", "Not Found"); };
const forbidden = (): never => { throw new ApiError(403, "/dropbox/folders/", "Forbidden"); };

function list(rows: unknown, args: object = {}, feedback: (path: string) => unknown = notFound, folders: unknown = [folder]) {
  const { call } = courseTool(registerGetDropboxSubmissions, (path) => {
    if (path.endsWith("/dropbox/folders/")) return folders;
    if (path.endsWith("/submissions/")) return rows;
    if (path.includes("/feedback/user/")) return feedback(path);
    return notFound();
  });
  return call({ courseId: COURSE_ID, folderId: FOLDER_ID, ...args });
}

function listFailure(reject: () => never) {
  return courseTool(registerGetDropboxSubmissions, reject).call({ courseId: COURSE_ID, folderId: FOLDER_ID });
}

const folder = { Id: FOLDER_ID, Name: "HW 1", DueDate: "2026-09-10T00:00:00.000Z", Assessment: { ScoreDenominator: 100 } };

const submission = (overrides: Record<string, unknown> = {}) => ({
  Id: 9001,
  SubmittedBy: { Identifier: "501", DisplayName: "Sam Student" },
  SubmissionDate: "2026-09-09T12:00:00.000Z",
  Comment: null,
  Files: [{ FileId: 1, FileName: "hw1.pdf", Size: 1024 }],
  ...overrides,
});

const submissionsBy = (...names: string[]) => names.map((DisplayName, i) =>
  submission({ Id: i + 1, SubmittedBy: { Identifier: String(501 + i), DisplayName } })
);

function graded(path: string) {
  if (path.includes("/feedback/user/501")) return { Score: 90, Feedback: { Text: "Nice work", Html: "" }, IsGraded: true };
  return notFound();
}

describe("get_dropbox_submissions", () => {
  it("handles a bare-array submissions response alongside an {Objects} folders response", async () => {
    const result = await list([submission()], {}, notFound, { Objects: [folder] });
    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.submissions).toHaveLength(1);
    expect(parsed.submissions[0]).toMatchObject({ submissionId: 9001, userId: "501", isLate: false });
    expect(parsed.folderName).toBe("HW 1");
  });

  it("handles a bare-array folders response alongside an {Objects} submissions response", async () => {
    const parsed = body(await list({ Objects: [submission()] }, { ignoreFeedback: true }));
    expect(parsed.submissions).toHaveLength(1);
    expect(parsed.submissions[0].feedbackStatus).toBeUndefined();
  });

  it("returns a clear instructor/TA note on 403, not a generic error", async () => {
    const result = await listFailure(forbidden);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Instructor or TA access required for this course");
  });

  it("returns an empty submissions list with a note on 404, not a failure", async () => {
    const result = await listFailure(notFound);
    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.submissions).toEqual([]);
    expect(parsed.note).toContain(String(FOLDER_ID));
  });

  it("returns an empty submissions list with a note when nobody has submitted yet", async () => {
    const parsed = body(await list([]));
    expect(parsed.submissions).toEqual([]);
    expect(parsed.note).toBe("No submissions found for this dropbox folder.");
  });

  it("defaults activeOnly to false, returning graded submissions too", async () => {
    const parsed = body(await list(submissionsBy("Graded"), {}, graded));
    expect(parsed.activeOnly).toBe(false);
    expect(parsed.submissions.map((s: any) => s.userId)).toEqual(["501"]);
  });

  it("reports truncation and fetches feedback only for the kept submissions", async () => {
    const feedbackRequests: string[] = [];
    const parsed = body(await list(submissionsBy("S1", "S2", "S3"), { limit: 2 }, (path) => {
      feedbackRequests.push(path);
      return notFound();
    }));
    expect(parsed.totalSubmissions).toBe(3);
    expect(parsed.returnedSubmissions).toBe(2);
    expect(parsed.truncated).toBe(true);
    expect(parsed.note).toContain("Showing 2 of 3");
    expect(parsed.submissions).toHaveLength(2);
    expect(feedbackRequests).toHaveLength(2);
    expect(feedbackRequests.some((p) => p.includes("/feedback/user/503"))).toBe(false);
  });

  it("does not report truncation when total is within limit", async () => {
    const parsed = body(await list([submission()], { limit: 50 }));
    expect(parsed.truncated).toBe(false);
    expect(parsed.note).toBeUndefined();
  });

  it("activeOnly filters out submissions already graded", async () => {
    const parsed = body(await list(submissionsBy("Graded", "Ungraded"), { activeOnly: true }, graded));
    expect(parsed.submissions.map((s: any) => s.userId)).toEqual(["502"]);
    expect(parsed.totalSubmissions).toBe(2);
    expect(parsed.returnedSubmissions).toBe(1);
  });

  it("reports a failed feedback read as unknown, keeps it under activeOnly, and names the submitter", async () => {
    const rows = submissionsBy("Graded", "Unreadable", "Ungraded");
    const parsed = body(await list(rows, { activeOnly: true }, (path) => {
      if (path.includes("/feedback/user/502")) throw new ApiError(500, "/feedback/user/502", "Internal Server Error");
      return graded(path);
    }));
    expect(parsed.submissions.map((s: any) => s.userId)).toEqual(["502", "503"]);
    expect(parsed.submissions[0].feedbackStatus).toBeNull();
    expect(parsed.submissions[1].feedbackStatus).toMatchObject({ isGraded: false });
    expect(parsed.note).toContain('"Unreadable"');
    expect(parsed.note).not.toContain('"Ungraded"');
  });

  it("joins the truncation and unread-feedback notes", async () => {
    const parsed = body(await list(submissionsBy("Unreadable", "Tail"), { limit: 1 }, forbidden));
    expect(parsed.note).toContain("Showing 1 of 2 submissions");
    expect(parsed.note).toContain('"Unreadable"');
    expect(parsed.note).not.toContain('"Tail"');
  });

  it("leaves note out when every feedback read succeeds or is a 404", async () => {
    const parsed = body(await list([submission()]));
    expect(parsed.note).toBeUndefined();
    expect(parsed.submissions[0].feedbackStatus).toMatchObject({ isGraded: false, score: null });
  });

  it("fails the call when a feedback read hits a rejected credential", async () => {
    const guidance = "Your D2L_ACCESS_TOKEN was rejected. Replace it and try again.";
    const result = await list([submission()], {}, () => {
      throw new CredentialRejectedError("/feedback/user/501", guidance);
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(guidance);
  });
});

describe("get_dropbox_submissions feedback record boundary", () => {
  const foldersPath = le(COURSE_ID, "/dropbox/folders/");
  const submissionsPath = le(COURSE_ID, `/dropbox/folders/${FOLDER_ID}/submissions/`);
  const feedbackPath = (id: string) => le(COURSE_ID, `/dropbox/folders/${FOLDER_ID}/feedback/user/${id}`);
  const noFeedback = { isGraded: false, score: null, maxScore: 100, hasFeedbackText: false };
  const unreadNote = (name: string) =>
    `Couldn't read the feedback for "${name}", so whether they are graded is unknown (feedbackStatus is null).`;

  async function readFeedback(rows: ReturnType<typeof submission>[], read: (id: string) => unknown, args: object = {}) {
    const { get } = courseClient((path) => {
      if (path === foldersPath) return [folder];
      if (path === submissionsPath) return rows;
      const id = rows.find((row) => feedbackPath(row.SubmittedBy.Identifier) === path)?.SubmittedBy.Identifier;
      if (id !== undefined) return read(id);
      throw new Error("Unexpected synthetic feedback request");
    });
    const result = await toolHandler(registerGetDropboxSubmissions, { le, get })({
      courseId: COURSE_ID, folderId: FOLDER_ID, activeOnly: false, ignoreFeedback: false, limit: 100, ...args,
    });
    expect(result.isError).toBeUndefined();
    return { parsed: body(result), calls: get.mock.calls };
  }

  it("keeps unreadable record shapes under activeOnly with siblings and truncation intact", async () => {
    const values = [false, 0, "", true, 1, "unexpected", [], [{}]];
    const rows = submissionsBy("Unreadable", "Graded", "Zero", "Tail");
    const actual: unknown[] = [];
    const truncationNote = "Showing 3 of 4 submissions. Raise the limit argument to see more.";
    for (const value of values) {
      const { parsed, calls } = await readFeedback(rows, (id) => {
        if (id === "501") return value;
        if (id === "502") return { IsGraded: true, Score: 80, Feedback: null };
        if (id === "503") return { IsGraded: false, Score: 0, Feedback: null };
        throw new Error("Truncated feedback should not be requested");
      }, { activeOnly: true, limit: 3 });
      expect(calls).toEqual([
        [foldersPath, { ttl: 600_000 }], [submissionsPath],
        [feedbackPath("501")], [feedbackPath("502")], [feedbackPath("503")],
      ]);
      expect(parsed).toMatchObject({
        folderName: "HW 1", totalSubmissions: 4, returnedSubmissions: 2, truncated: true, maxScore: 100, activeOnly: true,
      });
      expect(parsed.submissions.map((s: any) => s.userId)).toEqual(["501", "503"]);
      expect(parsed.submissions[0]).toMatchObject({ submissionId: 1, isLate: false, files: [{ fileId: 1, name: "hw1.pdf", size: 1024 }] });
      expect(parsed.submissions[1].feedbackStatus).toEqual({ isGraded: false, score: 0, maxScore: 100, hasFeedbackText: false });
      actual.push([parsed.submissions[0].feedbackStatus, parsed.note ?? null]);
    }
    expect(JSON.stringify(actual)).toBe(JSON.stringify(values.map(() => [null, `${truncationNote} ${unreadNote("Unreadable")}`])));
  });

  it("preserves absent, ordinary, partial-object and denied feedback outcomes", async () => {
    const rows = submissionsBy("Sam");
    const cases = [
      { read: () => null, status: noFeedback },
      { read: () => undefined, status: noFeedback },
      { read: notFound, status: noFeedback },
      { read: forbidden, status: null, note: unreadNote("Sam") },
      { read: () => { throw new ApiError(500, feedbackPath("501"), "Internal Server Error"); }, status: null, note: unreadNote("Sam") },
      { read: () => ({ IsGraded: false, Score: 0, Feedback: null }),
        status: { isGraded: false, score: 0, maxScore: 100, hasFeedbackText: false } },
      { read: () => ({ IsGraded: true, Score: null, Feedback: { Text: "Reviewed", Html: "" } }),
        status: { isGraded: true, score: null, maxScore: 100, hasFeedbackText: true } },
      { read: () => ({ Score: 0, Feedback: null }),
        status: { score: 0, maxScore: 100, hasFeedbackText: false } },
      { read: () => ({}), status: { maxScore: 100, hasFeedbackText: false } },
    ];
    for (const { read, status, note } of cases) {
      const { parsed, calls } = await readFeedback(rows, read);
      expect(calls).toEqual([[foldersPath, { ttl: 600_000 }], [submissionsPath], [feedbackPath("501")]]);
      expect(parsed.submissions.map((s: any) => s.userId)).toEqual(["501"]);
      expect(parsed.submissions[0].feedbackStatus).toEqual(status);
      if (note === undefined) expect(parsed).not.toHaveProperty("note");
      else expect(parsed.note).toBe(note);
    }
    const { parsed, calls } = await readFeedback(rows, () => { throw new Error("Feedback should not be requested"); }, { ignoreFeedback: true, activeOnly: true });
    expect(calls).toEqual([[foldersPath, { ttl: 600_000 }], [submissionsPath]]);
    expect(parsed.submissions.map((s: any) => s.userId)).toEqual(["501"]);
    expect(parsed.submissions[0]).not.toHaveProperty("feedbackStatus");
    expect(parsed).not.toHaveProperty("note");
  });
});
