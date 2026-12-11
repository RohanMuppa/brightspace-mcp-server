import { describe, it, expect } from "vitest";
import { fetchCourseAssignments } from "../../src/tools/get-assignments.js";

const BASE = "https://x.example.edu";
const sub = (id: number, date: string, extra: object = {}) => ({
  Id: id, SubmittedBy: { Identifier: "7", DisplayName: `Student ${id}` }, SubmissionDate: date,
  Comment: { Text: `note ${id}`, Html: "" }, Files: [{ FileId: id * 10, FileName: `v${id}.pdf`, Size: 4 }], ...extra,
});
const OLD = sub(1, "2026-10-01T00:00:00Z");
const MID = sub(2, "2026-10-02T00:00:00Z");
const NEW = sub(3, "2026-10-03T00:00:00Z");

function client(submissions: unknown, groupTypeId: number | null = null, groups: unknown = [{ GroupId: 42, Enrollments: [7] }]) {
  return {
    le: (course: number, path: string) => `/le/${course}${path}`,
    lp: (path: string) => `/lp${path}`,
    getPage: async () => null,
    get: async (path: string) => {
      if (path.endsWith("/dropbox/folders/")) return [{ Id: 55, Name: "Lab", IsHidden: false, GroupTypeId: groupTypeId }];
      if (path.includes("/submissions/mysubmissions/")) {
        if (typeof submissions === "number") throw Object.assign(new Error("API error"), { status: submissions });
        return submissions;
      }
      if (path.endsWith("/users/whoami")) return { Identifier: "7" };
      if (path.includes("/groupcategories/")) return groups;
      if (path.includes("/feedback/")) throw Object.assign(new Error("API error"), { status: 404 });
      return [];
    },
  };
}
const read = async (...args: Parameters<typeof client>) =>
  (await fetchCourseAssignments(client(...args) as any, 101, BASE))[0];

describe("get_assignments: more than one submission", () => {
  it.each([
    ["a flat list", [MID, OLD, NEW]],
    ["an EntityDropbox answer", [{ Entity: { EntityId: 7 }, Submissions: [OLD, NEW, MID] }]],
  ])("shows the latest as submission and lists all newest first, from %s", async (_label, answer) => {
    const a = await read(answer);
    expect(a.submission).toEqual({
      submittedDate: NEW.SubmissionDate, files: [{ name: "v3.pdf", size: 4, fileId: 30 }], comment: "note 3",
    });
    expect(a.submissionCount).toBe(3);
    expect(a.submissions.map((s: any) => s.submittedDate)).toEqual([NEW, MID, OLD].map((s) => s.SubmissionDate));
    expect(a.submissions[2]).toEqual({
      submittedDate: OLD.SubmissionDate, files: [{ name: "v1.pdf", size: 4, fileId: 10 }], comment: "note 1",
      submittedBy: "Student 1",
    });
  });

  it("says zero only when Brightspace answered that there are none", async () => {
    for (const none of [[], 404]) {
      expect(await read(none)).toMatchObject({ submissionCount: 0, submissions: [], submission: null });
    }
  });

  it.each([
    ["a refused read", 403],
    ["a failed read", 500],
    ["an entry that is not a submission", [{ Entity: { EntityId: 7 }, Status: 1 }]],
  ])("leaves count and list unknown after %s", async (_label, answer) => {
    expect(await read(answer)).toMatchObject({ submissionCount: null, submissions: null });
  });

  it("links to the submission history page", async () => {
    const page = `${BASE}/d2l/lms/dropbox/user/folders_history.d2l?db=55`;
    expect((await read([NEW])).submissionHistoryUrl).toBe(`${page}&grpid=0&isprv=0&bp=0&ou=101`);
    expect((await read([NEW], 9)).submissionHistoryUrl).toBe(`${page}&grpid=42&isprv=0&bp=0&ou=101`);
    expect((await read([NEW], 9, [])).submissionHistoryUrl).toBeNull();
  });

  it("takes embedded feedback from the newest released entry", async () => {
    const graded = (Score: number, IsGraded = true) => ({ Score, IsGraded, Feedback: null });
    const a = await read([
      sub(1, OLD.SubmissionDate, { Feedback: graded(1) }),
      sub(3, NEW.SubmissionDate, { Feedback: graded(3, false) }),
      sub(2, MID.SubmissionDate, { Feedback: graded(2) }),
    ]);
    expect(a.feedback.score).toBe(2);
  });
});
