import { describe, it, expect, vi } from "vitest";
import {
  registerGetAssignmentRubric,
  fetchAssignmentRubrics,
} from "../../src/tools/get-assignment-rubric.js";
import { body, captureTool, le } from "./course-tool-fixtures.js";
import { ApiError } from "../../src/api/errors.js";
import { CredentialRejectedError } from "../../src/api/index.js";

/**
 * get_assignments only ever surfaced rubric NAMES. This tool answers "what
 * does the rubric actually want": the full criteria/level/points table, plus
 * the student's own graded outcome once it's released.
 *
 * Shapes below mirror the real D2L analytic-rubric payload: a criteria group
 * owns a shared Levels column list, and each criterion carries one Cell per
 * level with that criterion x level pair's own points/description.
 */

const COURSE = 101;
const FOLDER = 7001;

// These must actually THROW (not return) an error when invoked as a thunk,
// so that a mocked route truly rejects instead of "succeeding" with an Error
// object as its resolved value — a prior version of this helper returned
// the error instead of throwing it, which let the 403/404 tests below pass
// without ever exercising the tool's catch block.
const notFound = (): never => { throw new ApiError(404, "/dropbox/folders", "Not Found"); };
const forbidden = (): never => { throw new ApiError(403, "/dropbox/folders", "Forbidden"); };

const rubric = (overrides: Record<string, unknown> = {}) => ({
  RubricId: 8001,
  Name: "Lab 4 rubric",
  Description: { Text: "", Html: "" },
  ScoringMethod: 3,
  CriteriaGroups: [{
    Name: "Analysis",
    Levels: [
      { Id: 8201, Name: "Excellent", Points: 5 },
      { Id: 8202, Name: "Poor", Points: 0 },
    ],
    Criteria: [{
      Id: 8301,
      Name: "Identifies issues",
      Cells: [
        { LevelId: 8201, Description: { Text: "", Html: "<p>Identifies <b>all</b> issues.</p>" }, Points: 5 },
        { LevelId: 8202, Description: { Text: "Identifies few issues.", Html: "" }, Points: 0 },
      ],
    }],
  }],
  ...overrides,
});

const folderWith = (Assessment: object | null) => ({ Id: FOLDER, Assessment });
const inline = (row = rubric()) => folderWith({ Rubrics: [row] });
const args = { courseId: COURSE, assignmentId: FOLDER };

function setup(folder: unknown, rubrics: unknown = notFound, feedback: unknown = notFound) {
  const requested: string[] = [];
  const resolve = (value: unknown) => typeof value === "function" ? value() : value;
  const get = vi.fn(async (path: string) => {
    requested.push(path);
    if (path.endsWith(`/dropbox/folders/${FOLDER}`)) return resolve(folder);
    if (path.includes("/rubrics?objectType=Dropbox")) return resolve(rubrics);
    if (path.endsWith(`/dropbox/folders/${FOLDER}/feedback/myFeedback/`)) return resolve(feedback);
    return notFound();
  });
  const { call } = captureTool(server => registerGetAssignmentRubric(server, { le, get } as any));
  return { call, requested };
}

async function read(...routes: Parameters<typeof setup>) {
  const { call, requested } = setup(...routes);
  return { payload: body(await call(args)), requested };
}

describe("get_assignment_rubric: folder with inline rubrics", () => {
  it("returns the full criteria/level/points table from Assessment.Rubrics", async () => {
    const { payload, requested } = await read(inline());

    expect(payload.rubrics).toHaveLength(1);
    const [r] = payload.rubrics;
    expect(r.rubricId).toBe(8001);
    expect(r.name).toBe("Lab 4 rubric");
    expect(r.scoringMethod).toBe(3);
    expect(r.criteriaGroups).toEqual([{
      name: "Analysis",
      criteria: [{
        name: "Identifies issues",
        levels: [
          { name: "Excellent", points: 5, description: "Identifies **all** issues." },
          { name: "Poor", points: 0, description: "Identifies few issues." },
        ],
      }],
    }]);
    expect(r.totalPoints).toBe(5);
    expect(r.rubricAssessment).toBeUndefined();

    // Rubrics rode along on the folder, so the fallback listing was never asked.
    expect(requested.some((p) => p.includes("/rubrics?objectType=Dropbox"))).toBe(false);
  });

  it("omits totalPoints for a purely text rubric with no points anywhere", async () => {
    const textOnly = rubric({
      CriteriaGroups: [{
        Name: "Writing",
        Levels: [{ Id: 1, Name: "Good", Points: null }],
        Criteria: [{
          Id: 2,
          Name: "Clarity",
          Cells: [{ LevelId: 1, Description: { Text: "Clear.", Html: "" }, Points: null }],
        }],
      }],
    });
    const { payload } = await read(inline(textOnly));
    expect(payload.rubrics[0].totalPoints).toBeUndefined();
  });
});

describe("get_assignment_rubric: fallback to the rubrics endpoint", () => {
  it("asks /rubrics?objectType=Dropbox when the folder carries no embedded rubric", async () => {
    const { payload, requested } = await read(folderWith({ Rubrics: [] }), [rubric()]);

    expect(payload.rubrics).toHaveLength(1);
    expect(payload.rubrics[0].rubricId).toBe(8001);
    expect(requested).toContain(
      `/d2l/api/le/1.0/${COURSE}/rubrics?objectType=Dropbox&objectId=${FOLDER}`
    );
  });

  it("also falls back when Assessment itself is missing", async () => {
    const { payload, requested } = await read(folderWith(null), { Objects: [rubric()] });
    expect(payload.rubrics).toHaveLength(1);
    expect(requested.some((p) => p.includes("/rubrics?objectType=Dropbox"))).toBe(true);
  });

  it("returns empty with a note when neither source has a rubric", async () => {
    const { payload } = await read(folderWith({ Rubrics: [] }));
    expect(payload.rubrics).toEqual([]);
    expect(payload.note).toMatch(/no rubric/i);
    expect(payload.rubricsUnreadable).toBeUndefined();
  });

  it("keeps the no-rubric note when the rubrics endpoint 403s", async () => {
    const { payload } = await read(folderWith({ Rubrics: [] }), forbidden);
    expect(payload.rubrics).toEqual([]);
    expect(payload.note).toBe("This assignment has no rubric attached.");
    expect(payload.rubricsUnreadable).toBeUndefined();
  });

  it("never reports 'no rubric' when the rubrics endpoint fails with a 5xx", async () => {
    const { call, requested } = setup(folderWith({ Rubrics: [] }), () => {
      throw new ApiError(503, "/rubrics", "Service Unavailable");
    });

    const result = await call(args);
    expect(result.isError).toBeFalsy();
    const payload = body(result);
    expect(payload.rubrics).toEqual([]);
    expect(payload.rubricsUnreadable).toBe(true);
    expect(payload.note).not.toMatch(/has no rubric attached/i);
    expect(payload.note).toMatch(/could not be read/i);
    // The outcome lookup is pointless without a rubric to merge it into.
    expect(requested.some((p) => p.includes("/feedback/myFeedback/"))).toBe(false);
  });

  it("never reports 'no rubric' when the rubrics endpoint has a network error", async () => {
    const { payload } = await read(folderWith(null), () => {
      throw new Error("socket hang up");
    });
    expect(payload.rubricsUnreadable).toBe(true);
    expect(payload.note).not.toMatch(/has no rubric attached/i);
  });

  it("passes a rejected credential through instead of hiding it", async () => {
    const guidance = "The pasted D2L_SESSION_COOKIE has expired. Copy a fresh pair.";
    const { call } = setup(folderWith({ Rubrics: [] }), () => {
      throw new CredentialRejectedError("/rubrics", guidance);
    });

    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(guidance);
  });
});

describe("get_assignment_rubric: access failures never surface as errors", () => {
  it("403 on the folder returns empty rubrics with a permission-specific note", async () => {
    const { call } = setup(forbidden);

    const result = await call(args);
    expect(result.isError).toBeFalsy();
    const payload = body(result);
    expect(payload.rubrics).toEqual([]);
    expect(payload.note).toMatch(/permission/i);
  });

  it("404 on the folder returns empty rubrics with a not-found note", async () => {
    const { payload } = await read(notFound);
    expect(payload.rubrics).toEqual([]);
    expect(payload.note).toMatch(/not found/i);
  });
});

describe("get_assignment_rubric: student's own outcome", () => {
  // D2L documents flat overall fields, but some responses nest them in OverallOutcome.
  const feedback = { Text: "", Html: "<p>Nice work.</p>" };
  it.each([
    ["merges myFeedback's RubricAssessments per criterion, additively",
      { OverallOutcome: { LevelId: 8201, Score: 5, Feedback: feedback } }],
    ["merges the documented flat OverallScore/OverallLevel/OverallFeedback shape",
      { OverallScore: 5, OverallLevel: 8201, OverallFeedback: feedback }],
  ])("%s", async (_title, outcome) => {
    const { payload } = await read(inline(), notFound, {
      Score: 5, Feedback: null,
      RubricAssessments: [{
        RubricId: 8001, ...outcome,
        CriteriaOutcome: [{ CriterionId: 8301, LevelId: 8201, Score: 5, Feedback: { Text: "", Html: "" } }],
      }],
    });
    expect(payload.rubrics[0].rubricAssessment).toEqual({
      levelName: "Excellent", score: 5, feedback: "Nice work.",
      criteria: [{ criterionName: "Identifies issues", levelName: "Excellent", score: 5 }],
    });
  });

  it("tolerates a flat-shape assessment with no CriteriaOutcome at all", async () => {
    const { payload } = await read(inline(), notFound, {
      RubricAssessments: [
        { RubricId: 8001, OverallScore: 5, OverallLevel: 8201, OverallFeedback: null },
      ],
    });
    const assessment = payload.rubrics[0].rubricAssessment;

    expect(assessment.score).toBe(5);
    expect(assessment.levelName).toBe("Excellent");
    expect(assessment.criteria).toEqual([]);
  });

  it("omits rubricAssessment entirely when myFeedback has none", async () => {
    const { payload } = await read(inline(), notFound, { Score: null, Feedback: null, RubricAssessments: [] });
    expect(payload.rubrics[0].rubricAssessment).toBeUndefined();
  });

  it("never calls an unstable rubric-assessment route", async () => {
    const { call, requested } = setup(inline(), notFound, { RubricAssessments: [] });

    await call(args);
    expect(requested.some((p) => p.includes("/unstable/"))).toBe(false);
  });

  it("swallows a 403/404 on myFeedback but rethrows anything else (e.g. a network error)", async () => {
    const { call } = setup(inline(), notFound, () => {
      throw new Error("socket hang up");
    });

    const result = await call(args);
    expect(result.isError).toBe(true);
  });
});

describe("get_assignment_rubric: scoringMethodName", () => {
  it("names the known D2L SCORING_M values", async () => {
    const cases: [number, string][] = [
      [0, "TextOnly"],
      [1, "Points"],
      [2, "TextAndNumeric"],
      [3, "CustomPoints"],
    ];

    for (const [value, name] of cases) {
      const { payload } = await read(inline(rubric({ ScoringMethod: value })));
      expect(payload.rubrics[0].scoringMethod).toBe(value);
      expect(payload.rubrics[0].scoringMethodName).toBe(name);
    }
  });

  it("omits scoringMethodName for an unrecognized value, keeping the raw number", async () => {
    const { payload } = await read(inline(rubric({ ScoringMethod: 99 })));
    expect(payload.rubrics[0].scoringMethod).toBe(99);
    expect(payload.rubrics[0].scoringMethodName).toBeUndefined();
  });
});

describe("get_assignment_rubric: input validation", () => {
  it.each([
    ["assignmentId", { courseId: COURSE }, /assignmentId/i],
    ["courseId", { assignmentId: FOLDER }, /courseId/i],
  ])("rejects a missing %s", async (_key, incomplete, message) => {
    const result = await setup(inline()).call(incomplete);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(message);
  });
});

describe("fetchAssignmentRubrics (direct)", () => {
  it("is exported for reuse the way fetchCourseAssignments is", async () => {
    const apiClient = {
      le,
      get: vi.fn(async (path: string) => {
        if (path.endsWith(`/dropbox/folders/${FOLDER}`)) return inline();
        return notFound();
      }),
    };

    const result = await fetchAssignmentRubrics(apiClient as any, COURSE, FOLDER);
    expect(result.rubrics).toHaveLength(1);
  });
});

describe("get_assignment_rubric: grouped flat outcome level names", () => {
  type Rubric = import("../../src/tools/get-assignment-rubric.js").RubricDto;
  type Assessment = import("../../src/tools/get-assignment-rubric.js").RubricAssessmentDto;

  const flat: Rubric = {
    RubricId: 8001,
    Name: "Synthetic rubric",
    ScoringMethod: 3,
    CriteriaGroups: [{
      Name: "Analysis",
      Criteria: [
        {
          Id: 8301,
          Name: "First criterion",
          Levels: [{ Id: 8201, Name: "  Strong  ", Points: 5, Description: { Text: "First description" } }],
        },
        {
          Id: 8302,
          Name: "Second criterion",
          Levels: [{ LevelId: 8201, Name: "Clear", Points: 4, Description: { Text: "Second description" } }],
        },
      ],
    }],
  };

  it("resolves the student's named level within each grouped flat criterion's own table", async () => {
    const feedback: Assessment = {
      RubricId: 8001,
      OverallScore: 9,
      OverallLevel: 8201,
      OverallFeedback: { Text: "Overall feedback" },
      CriteriaOutcome: [
        { CriterionId: 8301, LevelId: 8201, Score: 5, Feedback: { Text: "First feedback" } },
        { CriterionId: 8302, LevelId: 8201, Score: 4, Feedback: { Text: "Second feedback" } },
      ],
    };
    const folderPath = le(COURSE, `/dropbox/folders/${FOLDER}`);
    const feedbackPath = le(COURSE, `/dropbox/folders/${FOLDER}/feedback/myFeedback/`);
    const get = vi.fn(async (path: string, _options: { ttl: number }) => {
      if (path === folderPath) return folderWith({ Rubrics: [flat] });
      if (path === feedbackPath) return { RubricAssessments: [feedback] };
      throw new Error("Unexpected synthetic rubric request");
    });
    const { call } = captureTool(server => registerGetAssignmentRubric(server, { le, get } as any));
    const response = await call(args);
    expect(response.isError).toBeFalsy();
    const payload = body(response);
    expect(payload.courseId).toBe(COURSE);
    expect(payload.assignmentId).toBe(FOLDER);
    expect(payload.rubrics).toHaveLength(1);
    const { rubricAssessment, ...table } = payload.rubrics[0];
    expect(table).toEqual({
      rubricId: 8001,
      name: "Synthetic rubric",
      scoringMethod: 3,
      scoringMethodName: "CustomPoints",
      criteriaGroups: [{
        name: "Analysis",
        criteria: [
          { name: "First criterion", levels: [{ name: "  Strong  ", points: 5, description: "First description" }] },
          { name: "Second criterion", levels: [{ name: "Clear", points: 4, description: "Second description" }] },
        ],
      }],
      totalPoints: 9,
    });
    expect(get.mock.calls).toEqual([
      [folderPath, { ttl: 600_000 }],
      [feedbackPath, { ttl: 600_000 }],
    ]);
    expect(JSON.stringify(rubricAssessment)).toBe(JSON.stringify({
      criteria: [
        { criterionName: "First criterion", levelName: "  Strong  ", score: 5, feedback: "First feedback" },
        { criterionName: "Second criterion", levelName: "Clear", score: 4, feedback: "Second feedback" },
      ],
      score: 9,
      feedback: "Overall feedback",
    }));
  });

  function assess(criterionId: number, levelId: number): Assessment {
    return {
      RubricId: 8001,
      OverallScore: 0,
      OverallLevel: levelId,
      CriteriaOutcome: [{ CriterionId: criterionId, LevelId: levelId, Score: 0 }],
    };
  }

  it("preserves existing shared and root-flat level names and the overall outcome", async () => {
    const { toOutputAssessment } = await import("../../src/tools/get-assignment-rubric.js");
    const shared: Rubric = {
      ...flat,
      CriteriaGroups: [{
        Name: "Shared",
        Levels: [{ Id: 8201, Name: "Shared level" }],
        Criteria: flat.CriteriaGroups![0].Criteria,
      }],
    };
    const rootFlat: Rubric = {
      ...shared,
      Criteria: [{ Id: 8309, Name: "Root criterion", Levels: [{ Id: 8201, Name: "Root level" }] }],
    };
    expect(toOutputAssessment(shared, assess(8301, 8201))).toEqual({
      criteria: [{ criterionName: "First criterion", levelName: "Shared level", score: 0 }],
      score: 0, levelName: "Shared level",
    });
    expect(toOutputAssessment(rootFlat, assess(8301, 8201))).toEqual({
      criteria: [{ criterionName: "First criterion", levelName: "Root level", score: 0 }],
      score: 0, levelName: "Root level",
    });
    const rootOnly: Rubric = { ...rootFlat, CriteriaGroups: undefined };
    expect(toOutputAssessment(rootOnly, assess(8309, 8201))).toEqual({
      criteria: [{ criterionName: "Root criterion", levelName: "Root level", score: 0 }],
      score: 0, levelName: "Root level",
    });
    const blankShared: Rubric = {
      ...shared,
      CriteriaGroups: [{ ...shared.CriteriaGroups![0], Levels: [{ Id: 8201, Name: "" }] }],
    };
    expect(toOutputAssessment(blankShared, assess(8301, 8201))).toEqual({
      criteria: [{ criterionName: "First criterion", score: 0 }], score: 0,
    });
  });

  it("does not borrow a level from another criterion or from a list hidden by Cells", async () => {
    const { toOutputAssessment } = await import("../../src/tools/get-assignment-rubric.js");
    const group = flat.CriteriaGroups![0];
    const first = group.Criteria![0];
    const otherLevel: Rubric = {
      ...flat,
      CriteriaGroups: [{ ...group, Criteria: [
        first,
        { ...group.Criteria![1], Levels: [{ Id: 9201, Name: "Only second criterion" }] },
      ] }],
    };
    expect(toOutputAssessment(otherLevel, assess(8301, 9201))).toEqual({
      criteria: [{ criterionName: "First criterion", score: 0 }], score: 0,
    });
    expect(toOutputAssessment(flat, assess(9999, 8201))).toEqual({
      criteria: [{ criterionName: "Criterion 9999", score: 0 }], score: 0,
    });
    const usesCells: Rubric = {
      ...flat,
      CriteriaGroups: [{ ...group, Criteria: [
        { ...first, Cells: [{ LevelId: 8201, Points: 5 }] },
      ] }],
    };
    expect(toOutputAssessment(usesCells, assess(8301, 8201))).toEqual({
      criteria: [{ criterionName: "First criterion", score: 0 }], score: 0,
    });
    const duplicateCriterion: Rubric = {
      ...flat,
      CriteriaGroups: [{ ...group, Criteria: [
        first,
        { Id: 8301, Name: "Other criterion", Cells: [{ LevelId: 8201, Points: 5 }] },
      ] }],
    };
    expect(toOutputAssessment(duplicateCriterion, assess(8301, 8201))).toEqual({
      criteria: [{ criterionName: "Other criterion", score: 0 }], score: 0,
    });
  });

  it("does not guess when the exact criterion's local level name is blank or conflicting", async () => {
    const { toOutputAssessment } = await import("../../src/tools/get-assignment-rubric.js");
    const group = flat.CriteriaGroups![0];
    const first = group.Criteria![0];
    for (const names of [[""], ["  "], ["Strong", "Weak"], ["Strong", "  "], [7]]) {
      const candidate: Rubric = {
        ...flat,
        CriteriaGroups: [{ ...group, Criteria: [
          { ...first, Levels: names.map(name => ({ Id: 8201, Name: name as unknown as string })) },
        ] }],
      };
      expect(toOutputAssessment(candidate, assess(8301, 8201))).toEqual({
        criteria: [{ criterionName: "First criterion", score: 0 }], score: 0,
      });
    }
  });
});
