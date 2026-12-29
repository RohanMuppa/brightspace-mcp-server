import { describe, it, expect, vi } from "vitest";
import { toolHandler, le, lp, parse as body } from "./tool-fixtures.js";
import { registerGetDropboxFeedback } from "../../src/tools/get-dropbox-feedback.js";
import { ApiError } from "../../src/api/errors.js";

const COURSE_ID = 101;
const FOLDER_ID = 55;
const student = { entityType: "user", entityId: 501 };

const notFound = (): never => { throw new ApiError(404, "/feedback/user", "Not Found"); };
const forbidden = (): never => { throw new ApiError(403, "/feedback/user", "Forbidden"); };

function feedback(respond: (path: string) => unknown, args: object = {}) {
  const apiClient = {
    le,
    lp,
    get: vi.fn(async (path: string) => (path.endsWith("/users/whoami") ? { Identifier: "501" } : respond(path))),
  };

  const call = toolHandler(registerGetDropboxFeedback, apiClient);
  return call({ courseId: COURSE_ID, folderId: FOLDER_ID, ...args });
}

describe("get_dropbox_feedback", () => {
  it("returns feedback with a markdown rendering of the HTML body", async () => {
    const result = await feedback(() => ({
      Score: 95,
      Feedback: { Text: "Great job", Html: "<p>Great <b>job</b></p>" },
      IsGraded: true,
      RubricAssessments: [
        {
          RubricId: 7,
          Name: "Lab rubric",
          TotalPoints: 10,
          Criteria: [{ CriterionId: 1, LevelId: 2, Points: 5, Comments: { Text: "nice", Html: "" } }],
        },
      ],
    }), student);
    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.feedback.score).toBe(95);
    expect(parsed.feedback.feedbackMarkdown).toContain("**job**");
    expect(parsed.feedback.rubricAssessments[0]).toMatchObject({ rubricId: 7, criteria: [{ criterionId: 1, points: 5 }] });
  });

  it("renders HTML-only rubric comments without replacing supplied plain text", async () => {
    const result = await feedback(() => ({
      Score: 0,
      Feedback: null,
      IsGraded: true,
      RubricAssessments: [{
        RubricId: 7,
        Name: "Lab rubric",
        TotalPoints: 0,
        Criteria: [
          { CriterionId: 1, LevelId: 2, Points: 0, Comments: { Text: "", Html: "<p>Use <strong>two</strong> examples.</p>" } },
          { CriterionId: 2, LevelId: 2, Points: 0, Comments: { Text: "  Already plain.  ", Html: "<p>Different HTML</p>" } },
          { CriterionId: 3, LevelId: null, Points: null, Comments: { Text: " ", Html: "<p> </p>" } },
          { CriterionId: 4, LevelId: null, Points: null, Comments: null },
        ],
      }],
    }), student);

    expect(result.isError).toBeUndefined();
    expect(body(result).feedback).toMatchObject({
      score: 0,
      isGraded: true,
      feedbackText: null,
      feedbackMarkdown: null,
      rubricAssessments: [{
        rubricId: 7,
        totalPoints: 0,
        criteria: [
          { criterionId: 1, selectedLevelId: 2, points: 0, comments: "Use **two** examples." },
          { criterionId: 2, selectedLevelId: 2, points: 0, comments: "  Already plain.  " },
          { criterionId: 3, selectedLevelId: null, points: null, comments: " " },
          { criterionId: 4, selectedLevelId: null, points: null, comments: null },
        ],
      }],
    });
  });

  it("reads the documented rubric block with CriteriaOutcome and OverallScore", async () => {
    const result = await feedback(() => ({
      Score: 7,
      Feedback: null,
      IsGraded: true,
      RubricAssessments: [
        { RubricId: 7, OverallScore: 7, Criteria: [], CriteriaOutcome: [
          { CriterionId: 1, LevelId: 2, Score: 4, Feedback: { Text: "", Html: "<p>Use <strong>two</strong> examples.</p>" } },
          { CriterionId: 2, Score: null, Feedback: null },
        ] },
        { RubricId: 8, OverallOutcome: { Score: 3 } },
      ],
    }), student);

    expect(body(result).feedback.rubricAssessments).toEqual([
      { rubricId: 7, totalPoints: 7, criteria: [
        { criterionId: 1, selectedLevelId: 2, points: 4, comments: "Use **two** examples." },
        { criterionId: 2, selectedLevelId: null, points: null, comments: null },
      ] },
      { rubricId: 8, totalPoints: 3, criteria: [] },
    ]);
  });

  it("returns a clear instructor/TA note on 403, not a generic error", async () => {
    const result = await feedback(forbidden, student);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Instructor or TA access required for this course");
  });

  it("returns feedback: null with a note on 404 (not graded yet), not a failure", async () => {
    const result = await feedback(notFound, student);

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.feedback).toBeNull();
    expect(parsed.note).toContain("not been graded yet");
  });

  it("treats a null Criteria array on a rubric assessment as empty, not a crash", async () => {
    const result = await feedback(() => ({
      Score: 80,
      Feedback: null,
      IsGraded: true,
      RubricAssessments: [
        { RubricId: 7, Name: "Lab rubric", TotalPoints: 10, Criteria: null },
      ],
    }), student);
    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.feedback.rubricAssessments[0]).toMatchObject({ rubricId: 7, criteria: [] });
  });

  it("keeps the grade when a rubric or criterion row is empty", async () => {
    const result = await feedback(() => ({
      Score: 80,
      Feedback: null,
      IsGraded: true,
      RubricAssessments: [null, { RubricId: 7, Name: "Lab rubric", CriteriaOutcome: [null, { CriterionId: 2, Score: 4 }] }],
    }), student);
    expect(result.isError).toBeUndefined();
    const { score, rubricAssessments } = body(result).feedback;
    expect(score).toBe(80);
    expect(rubricAssessments).toHaveLength(1);
    expect(rubricAssessments[0].criteria).toEqual([expect.objectContaining({ criterionId: 2, points: 4 })]);
  });

  it("supports entityType group", async () => {
    const requested: string[] = [];
    await feedback((path) => {
      requested.push(path);
      return { Score: null, Feedback: null, IsGraded: false, RubricAssessments: null };
    }, { entityType: "group", entityId: 42 });
    expect(requested[0]).toContain("/feedback/group/42");
  });

  describe("a student's own feedback", () => {
    it("defaults to the signed-in user when entityType and entityId are omitted", async () => {
      const requested: string[] = [];
      const result = await feedback((path) => {
        requested.push(path);
        return { Score: 8, Feedback: { Text: "Good", Html: "" }, IsGraded: true, RubricAssessments: null };
      });
      expect(result.isError).toBeUndefined();
      expect(requested.at(-1)).toContain("/dropbox/folders/55/feedback/user/501");
      expect(body(result)).toMatchObject({ entityType: "user", entityId: 501, feedback: { score: 8, feedbackText: "Good" } });
    });

    it("still needs an entityId for a group", async () => {
      const result = await feedback(() => ({}), { entityType: "group" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("entityId");
    });

    it("explains a 403 on your own feedback as not released, not as a missing staff role", async () => {
      const result = await feedback(forbidden);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("not been released");
      expect(result.content[0].text).not.toContain("Instructor or TA access required");
    });

    it("tells a student that another user's feedback is staff-only on an explicit 403", async () => {
      const result = await feedback(forbidden, { entityType: "user", entityId: 999 });
      expect(result.content[0].text).toContain("Instructor or TA access required for this course");
      expect(result.content[0].text).toContain("omit entityType and entityId");
    });

    it("says not graded or not released on a 404 for your own feedback", async () => {
      const parsed = body(await feedback(notFound));
      expect(parsed.feedback).toBeNull();
      expect(parsed.note).toContain("not been graded yet");
      expect(parsed.note).toContain("not been released");
    });
  });
});
