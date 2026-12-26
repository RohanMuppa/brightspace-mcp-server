import { describe, it, expect } from "vitest";
import { courseTool, parse as body } from "./tool-fixtures.js";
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

  it("caps returned submissions at limit and reports truncation", async () => {
    const parsed = body(await list(submissionsBy("S1", "S2", "S3"), { limit: 2 }));
    expect(parsed.totalSubmissions).toBe(3);
    expect(parsed.returnedSubmissions).toBe(2);
    expect(parsed.truncated).toBe(true);
    expect(parsed.note).toContain("Showing 2 of 3");
    expect(parsed.submissions).toHaveLength(2);
  });

  it("does not report truncation when total is within limit", async () => {
    const parsed = body(await list([submission()], { limit: 50 }));
    expect(parsed.truncated).toBe(false);
    expect(parsed.note).toBeUndefined();
  });

  it("fetches feedback only for the kept (post-limit) slice, not the truncated tail", async () => {
    const feedbackRequests: string[] = [];
    await list(submissionsBy("S1", "S2", "S3"), { limit: 2 }, (path) => {
      feedbackRequests.push(path);
      return notFound();
    });
    expect(feedbackRequests).toHaveLength(2);
    expect(feedbackRequests.some((p) => p.includes("/feedback/user/503"))).toBe(false);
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

