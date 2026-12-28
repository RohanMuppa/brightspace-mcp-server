import { describe, it, expect } from "vitest";
import { courseTool, parse as body } from "./tool-fixtures.js";
import { registerGetDropboxFolders } from "../../src/tools/get-dropbox-folders.js";
import { ApiError } from "../../src/api/errors.js";

const COURSE_ID = 101;

const notFound = (): never => { throw new ApiError(404, "/dropbox/folders/", "Not Found"); };
const forbidden = (): never => { throw new ApiError(403, "/dropbox/folders/", "Forbidden"); };

function folders(respond: (path: string) => unknown, args: object = {}) {
  return courseTool(registerGetDropboxFolders, respond).call({ courseId: COURSE_ID, ...args });
}

const folder = (overrides: Record<string, unknown> = {}) => ({
  Id: 55,
  CategoryId: null,
  Name: "HW 1",
  StartDate: null,
  EndDate: null,
  DueDate: "2026-09-10T00:00:00.000Z",
  IsHidden: false,
  GroupTypeId: null,
  SubmissionType: 0,
  Assessment: { ScoreDenominator: 100, Rubrics: [{ RubricId: 9, Name: "Lab rubric" }] },
  ...overrides,
});

describe("get_dropbox_folders", () => {
  it("maps a bare-array response", async () => {
    const result = await folders(() => [folder()]);

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.folders).toHaveLength(1);
    expect(parsed.folders[0]).toMatchObject({
      folderId: 55,
      name: "HW 1",
      hasRubrics: true,
      submissionType: "file",
      maxScore: 100,
    });
  });

  it("maps an {Objects: []} wrapped response identically", async () => {
    const parsed = body(await folders(() => ({ Objects: [folder()] })));
    expect(parsed.folders).toHaveLength(1);
    expect(parsed.folders[0].folderId).toBe(55);
  });

  it("calls a folder with no GroupTypeId an individual folder (#240)", async () => {
    const individual = folder();
    delete (individual as Record<string, unknown>).GroupTypeId;
    const parsed = body(await folders(() => [individual, folder({ Id: 56, GroupTypeId: 7 })]));
    expect(parsed.folders.map((f: any) => [f.folderId, f.isGroup])).toEqual([
      [55, false],
      [56, true],
    ]);
  });

  // Students can read the folder list, so a 403 must not blame a missing staff role (#437).
  it("explains a 403 as enrolment or a hidden Assignments tool, not a staff-only read", async () => {
    const result = await folders(forbidden);

    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).not.toContain("Instructor or TA");
    expect(text).toContain("refused to list this course's assignment folders");
    expect(text).toContain("not enrolled");
    expect(text).toContain("get_my_courses");
  });

  it("distinguishes an unreadable folder listing from a known empty list", async () => {
    const empty = await folders(() => ({ Objects: [] }));
    expect(empty.isError).toBeUndefined();
    expect(body(empty)).toEqual({
      courseId: COURSE_ID, folders: [], note: "No dropbox folders found for this course.",
    });

    const outcomes: string[] = [];
    for (const raw of [{}, { Objects: null }, { Objects: 1 }, null]) {
      const { call, requested } = courseTool(registerGetDropboxFolders, () => raw);
      const result = await call({ courseId: COURSE_ID });
      expect(requested).toEqual([`/d2l/api/le/1.0/${COURSE_ID}/dropbox/folders/`]);
      outcomes.push(result.isError === true ? result.content[0].text : body(result).note);
    }

    expect(outcomes).toEqual(Array(4).fill(
      "Brightspace returned an unreadable assignment folder list. Do not treat this as no folders " +
      "or as a missing assignment. Check the course in Brightspace."
    ));
  });

  it("returns an empty list with a note on 404, not a failure", async () => {
    const result = await folders(notFound);

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.folders).toEqual([]);
    expect(parsed.note).toBeTruthy();
  });

  it("returns an empty list with a note when the course genuinely has none", async () => {
    const result = await folders(() => []);

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.folders).toEqual([]);
    expect(parsed.note).toBe("No dropbox folders found for this course.");
  });
});
