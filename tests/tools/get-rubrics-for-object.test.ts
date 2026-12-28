import { describe, it, expect } from "vitest";
import { courseTool, parse as body } from "./tool-fixtures.js";
import { registerGetRubricsForObject } from "../../src/tools/get-rubrics-for-object.js";
import { ApiError } from "../../src/api/errors.js";

const COURSE_ID = 101;
const FOLDER_ID = 55;

const notFound = (): never => { throw new ApiError(404, "/dropbox/folders/", "Not Found"); };
const forbidden = (): never => { throw new ApiError(403, "/dropbox/folders/", "Forbidden"); };

function rubrics(respond: (path: string) => unknown, args: object = {}) {
  return courseTool(registerGetRubricsForObject, respond).call({ courseId: COURSE_ID, folderId: FOLDER_ID, ...args });
}

const rubricFolder = () => ({
  Id: FOLDER_ID, Name: "HW 1",
  Assessment: {
    ScoreDenominator: 100,
    Rubrics: [{
      RubricId: 9, Name: "Lab rubric",
      Criteria: [{
        CriterionId: 1, Name: "Correctness",
        Levels: [{ LevelId: 1, Name: "Excellent", Points: 10, Description: { Text: "Flawless", Html: "" } }],
      }],
    }],
  },
});

function essay(Cells: unknown[], group: object = {}) {
  const criteriaGroup = {
    ...group,
    Levels: [{ Id: 71, Name: "Excellent", Points: 5 }, { Id: 72, Name: "Weak", Points: 1 }],
    Criteria: [{ Id: 81, Name: "Clarity", Cells }],
  };
  const rubric = { RubricId: 9, Name: "Essay rubric", CriteriaGroups: [criteriaGroup] };
  return [{ Id: FOLDER_ID, Name: "HW 1", Assessment: { ScoreDenominator: 10, Rubrics: [rubric] } }];
}

describe("get_rubrics_for_object", () => {
  it("handles a bare-array folders response", async () => {
    const result = await rubrics(() => [rubricFolder()]);

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.rubrics).toHaveLength(1);
    expect(parsed.rubrics[0].criteria[0].levels[0]).toMatchObject({ levelId: 1, points: 10 });
  });

  it("handles an {Objects: []}-wrapped folders response", async () => {
    const parsed = body(await rubrics(() => ({ Objects: [rubricFolder()] })));
    expect(parsed.rubrics).toHaveLength(1);
  });

  // Students can read the folder list, so a 403 must not blame a missing staff role (#437).
  it("explains a 403 as enrolment or a hidden Assignments tool, not a staff-only read", async () => {
    const result = await rubrics(forbidden);

    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).not.toContain("Instructor or TA");
    expect(text).toContain("refused to list this course's assignment folders");
    expect(text).toContain("not enrolled");
    expect(text).toContain("get_my_courses");
  });

  it("does not report the folder missing when its listing could not be read", async () => {
    const empty = await rubrics(() => ({ Objects: [] }));
    expect(empty.isError).toBeUndefined();
    expect(body(empty)).toEqual({
      courseId: COURSE_ID, folderId: FOLDER_ID, folderName: null, rubrics: [],
      note: `Dropbox folder ${FOLDER_ID} not found in course ${COURSE_ID}.`,
    });

    const outcomes: string[] = [];
    for (const raw of [{}, { Objects: null }, { Objects: 1 }, null]) {
      const { call, requested } = courseTool(registerGetRubricsForObject, () => raw);
      const result = await call({ courseId: COURSE_ID, folderId: FOLDER_ID });
      expect(requested).toEqual([`/d2l/api/le/1.0/${COURSE_ID}/dropbox/folders/`]);
      outcomes.push(result.isError === true ? result.content[0].text : body(result).note);
    }

    expect(outcomes).toEqual(Array(4).fill(
      "Brightspace returned an unreadable assignment folder list. Do not treat this as no folders " +
      "or as a missing assignment. Check the course in Brightspace."
    ));
  });

  it("returns an empty rubrics list with a note on 404, not a failure", async () => {
    const result = await rubrics(notFound);

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.rubrics).toEqual([]);
    expect(parsed.note).toBeTruthy();
  });

  it("returns an empty rubrics list with a note when the folder has none attached", async () => {
    const parsed = body(await rubrics(() => [{ Id: FOLDER_ID, Name: "HW 1", Assessment: { ScoreDenominator: 100, Rubrics: [] } }]));
    expect(parsed.rubrics).toEqual([]);
    expect(parsed.note).toBe("No rubrics are attached to this dropbox folder.");
  });

  it("returns an empty rubrics list with a note when the folder id itself doesn't exist", async () => {
    const parsed = body(await rubrics(() => [rubricFolder()], { folderId: 999 }));
    expect(parsed.rubrics).toEqual([]);
    expect(parsed.note).toContain("999");
  });

  // The documented Valence shape: CriteriaGroups with shared Levels and per-criterion Cells (#458).
  it("reads the documented CriteriaGroups/Cells rubric shape", async () => {
    const result = await rubrics(() => essay([
      { LevelId: 71, Points: 5, Description: { Text: "", Html: "<p>Very <b>clear</b>.</p>" } },
      { LevelId: 72, Points: null, Description: { Text: "Hard to follow.", Html: "" } },
    ], { Name: "Writing" }));

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const parsed = body(result);
    expect(parsed.rubrics[0].criteriaUnavailable).toBeUndefined();
    expect(parsed.rubrics[0].criteria).toEqual([{
      criterionId: 81,
      name: "Clarity",
      group: "Writing",
      levels: [
        { levelId: 71, name: "Excellent", points: 5, description: expect.stringContaining("clear") },
        { levelId: 72, name: "Weak", points: 1, description: "Hard to follow." },
      ],
    }]);
  });

  it("matches cells to the group's levels by position when a cell has no LevelId", async () => {
    const parsed = body(await rubrics(() => essay([{ Points: 5 }, { Points: 1 }])));

    expect(parsed.rubrics[0].criteria[0].group).toBeUndefined();
    expect(parsed.rubrics[0].criteria[0].levels.map((l: any) => [l.levelId, l.name])).toEqual([
      [71, "Excellent"],
      [72, "Weak"],
    ]);
  });

  it("flags a rubric listed without criteria instead of returning it as empty", async () => {
    const result = await rubrics(() => [{
      Id: FOLDER_ID,
      Name: "HW 1",
      Assessment: { ScoreDenominator: 10, Rubrics: [{ RubricId: 9, Name: "Lab rubric" }] },
    }]);

    const parsed = body(result);
    expect(parsed.rubrics[0]).toMatchObject({ rubricId: 9, criteria: [], criteriaUnavailable: true });
    const notice = result.content[1].text;
    expect(notice).toContain("Lab rubric");
    expect(notice).toContain("get_assignment_rubric");
  });
});
