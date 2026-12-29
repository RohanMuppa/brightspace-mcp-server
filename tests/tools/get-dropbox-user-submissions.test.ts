import { describe, it, expect } from "vitest";
import { courseTool, parse as body } from "./tool-fixtures.js";
import { registerGetDropboxUserSubmissions } from "../../src/tools/get-dropbox-user-submissions.js";
import { ApiError, CredentialRejectedError } from "../../src/api/errors.js";

const COURSE_ID = 101;
const FOLDER_ID = 55;
const USER_ID = 501;

const notFound = (): never => { throw new ApiError(404, "/submissions/users", "Not Found"); };
const forbidden = (): never => { throw new ApiError(403, "/submissions/users", "Forbidden"); };

function list(rows: unknown, args: object = {}, feedback: () => unknown = notFound) {
  const { call } = courseTool(registerGetDropboxUserSubmissions, (path) => {
    if (path.endsWith(`/submissions/users/${USER_ID}`)) return rows;
    if (path.includes(`/feedback/user/${USER_ID}`)) return feedback();
    return notFound();
  });
  return call({ courseId: COURSE_ID, folderId: FOLDER_ID, userId: USER_ID, ...args });
}

function listFailure(reject: () => never) {
  const { call } = courseTool(registerGetDropboxUserSubmissions, reject);
  return call({ courseId: COURSE_ID, folderId: FOLDER_ID, userId: USER_ID });
}

const submission = () => ({
  Id: 9001,
  SubmittedBy: { Identifier: String(USER_ID), DisplayName: "Sam Student" },
  SubmissionDate: "2026-09-09T12:00:00.000Z",
  Comment: { Text: "here you go", Html: "" },
  Files: [{ FileId: 1, FileName: "hw1.pdf", Size: 1024 }],
});

describe("get_dropbox_user_submissions", () => {
  it("handles a bare-array response", async () => {
    const result = await list([submission()], { ignoreFeedback: true });
    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.submissions).toHaveLength(1);
    expect(parsed.submissions[0]).toMatchObject({ submissionId: 9001, comment: "here you go" });
  });

  it("reads submissions nested in EntityDropbox entries", async () => {
    const rows = [{ Entity: {}, Status: 1, Submissions: [submission()] }];
    const result = await list(rows, { ignoreFeedback: true });
    expect(result.isError).toBeUndefined();
    expect(body(result).submissions[0]).toMatchObject({ submissionId: 9001, files: [{ fileId: 1, name: "hw1.pdf" }] });
  });

  it("handles an {Objects: []}-wrapped response", async () => {
    const parsed = body(await list({ Objects: [submission()] }, { ignoreFeedback: true }));
    expect(parsed.submissions).toHaveLength(1);
  });

  it("returns a clear instructor/TA note on 403, not a generic error", async () => {
    const result = await listFailure(forbidden);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Instructor or TA access required for this course");
  });

  it("marks a per-user 404 as unavailable, not a confirmed empty list", async () => {
    const { call, requested } = courseTool(registerGetDropboxUserSubmissions, notFound);
    const result = await call({ courseId: COURSE_ID, folderId: FOLDER_ID, userId: USER_ID });

    expect(result.isError).toBeUndefined();
    expect(body(result)).toEqual({
      courseId: COURSE_ID,
      folderId: FOLDER_ID,
      userId: USER_ID,
      submissions: [],
      submissionsUnavailable: true,
      note: "Brightspace returned 404 for this user's submission lookup. " +
        "The user may not have submitted, the lookup may not be available for this role or tenant, or the user or folder may not exist. " +
        "Do not report this as no submission or discard a submission confirmed elsewhere. " +
        "For your own work, check get_assignments or Brightspace.",
    });
    expect(requested).toEqual([`/d2l/api/le/1.0/${COURSE_ID}/dropbox/folders/${FOLDER_ID}/submissions/users/${USER_ID}`]);
  });

  it.each([
    { label: "bare empty list", rows: [] },
    { label: "wrapped empty list", rows: { Objects: [] } },
  ])("reports a $label as confirmed empty", async ({ rows }) => {
    const parsed = body(await list(rows));
    expect(parsed.submissions).toEqual([]);
    expect(parsed).not.toHaveProperty("submissionsUnavailable");
    expect(parsed.note).toBe("No submissions found for this user in the specified folder.");
  });

  it.each([
    { label: "missing list", rows: {} },
    { label: "non-array list", rows: { Objects: "unreadable" } },
  ])("reports $label as unreadable without asking for feedback", async ({ rows }) => {
    let feedbackReads = 0;
    const result = await list(rows, {}, () => { feedbackReads++; return {}; });

    expect(result.isError).toBeUndefined();
    expect(body(result)).toEqual({
      courseId: COURSE_ID,
      folderId: FOLDER_ID,
      userId: USER_ID,
      submissions: [],
      submissionsUnavailable: true,
      note: "Brightspace did not return a readable submission list. Do not report that nothing was submitted.",
    });
    expect(feedbackReads).toBe(0);
  });

  it("attaches feedback status when available", async () => {
    const parsed = body(await list([submission()], {}, () => ({
      Score: 88, Feedback: { Text: "Good job", Html: "" }, IsGraded: true,
    })));
    expect(parsed.feedbackStatus).toMatchObject({ isGraded: true, score: 88, feedbackText: "Good job" });
  });

  it("reports no feedback yet (404) as not graded, with no note", async () => {
    const parsed = body(await list([submission()]));
    expect(parsed.feedbackStatus).toMatchObject({ isGraded: false, score: null });
    expect(parsed.note).toBeUndefined();
  });

  it("reports a failed feedback read as unknown, not as not graded", async () => {
    const result = await list([submission()], {}, () => {
      throw new ApiError(500, "/feedback/user", "Internal Server Error");
    });
    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.submissions).toHaveLength(1);
    expect(parsed.feedbackStatus).toBeNull();
    expect(parsed.note).toContain("Couldn't read this user's feedback");
  });

  it("fails the call when the feedback read hits a rejected credential", async () => {
    const guidance = "Your D2L_ACCESS_TOKEN was rejected. Replace it and try again.";
    const result = await list([submission()], {}, () => {
      throw new CredentialRejectedError("/feedback/user", guidance);
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(guidance);
  });
});
