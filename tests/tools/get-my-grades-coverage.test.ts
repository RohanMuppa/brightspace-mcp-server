import { describe, expect, it, vi } from "vitest";
import { registerGetMyGrades } from "../../src/tools/get-my-grades.js";

const baseUrl = "https://school.example.edu";
const gradeUrl = (id: number) => `${baseUrl}/d2l/lms/grades/my_grades/main.d2l?ou=${id}`;
const zero = {
  GradeObjectIdentifier: "10", GradeObjectName: "Attendance", DisplayedGrade: "0 / 10",
  PointsNumerator: 0, PointsDenominator: 10, WeightedNumerator: 0, WeightedDenominator: 5,
};

async function readGrades(args: { courseId?: number }) {
  const registerTool = vi.fn();
  const get = vi.fn(async (path: string) => {
    if (path.includes("/enrollments/")) {
      return { Items: [101, 202].map((Id) => ({
        OrgUnit: { Id, Name: `Course ${Id}`, Code: `C${Id}` },
        Access: { IsActive: true, ClasslistRoleName: "Student" },
      })) };
    }
    if (path.endsWith("/quizzes/")) {
      if (path.startsWith("/202/")) throw new Error("Quiz list unavailable");
      return [{ QuizId: 5, GradeItemId: 11 }];
    }
    if (path === "/101/grades/values/myGradeValues/") return [
      zero,
      { ...zero, GradeObjectIdentifier: "11", GradeObjectName: "Quiz", DisplayedGrade: "-",
        PointsNumerator: null, WeightedNumerator: null },
    ];
    if (path === "/202/grades/values/myGradeValues/") return [];
    if (path === "/303/grades/values/myGradeValues/") return [{ ...zero, GradeObjectName: "Exam total" }];
    throw new Error(`Unexpected request for ${path}`);
  });
  const api = { get, lp: (path: string) => path, le: (id: number, path: string) => `/${id}${path}` };
  const config = { baseUrl, courseFilter: { activeOnly: true } };
  const mocks = [{ registerTool }, api, config] as unknown as Parameters<typeof registerGetMyGrades>;
  registerGetMyGrades(...mocks);
  const [, , handle] = registerTool.mock.calls[0];
  const result = await handle(args);
  expect(get).toHaveBeenCalledTimes(args.courseId ? 2 : 5);
  return JSON.parse(result.content[0].text);
}

function expectCoverage(result: { gradeCoverage: string; gradeCoverageNote: string }) {
  expect(result.gradeCoverage).toBe("apiOnly");
  expect(result.gradeCoverageNote).toMatch(/zero/i);
  expect(result.gradeCoverageNote).toMatch(/gradeUrl.*browser/i);
  expect(result.gradeCoverageNote).toMatch(/missed submission/i);
}

describe("get_my_grades and browser-only rows (#543)", () => {
  it("keeps returned zeros and nulls distinct without inventing missing rows", async () => {
    const result = await readGrades({ courseId: 101 });
    expect(result.grades).toMatchObject([
      { name: "Attendance", displayGrade: "0 / 10", pointsNumerator: 0, weightedNumerator: 0,
        feedbackUrl: gradeUrl(101) },
      { name: "Quiz", pointsNumerator: null, weightedNumerator: null,
        feedbackUrl: expect.stringContaining("qi=5&ou=101") },
    ]);
    expectCoverage(result);
    expect(result.gradeUrl).toBe(gradeUrl(101));
  });

  it("warns even for an empty API list and keeps the quiz notice", async () => {
    const result = await readGrades({ courseId: 202 });
    expect(result.grades).toEqual([]);
    expect(result.notice).toMatch(/quiz list/i);
    expectCoverage(result);
    expect(result.gradeUrl).toBe(gradeUrl(202));
  });

  it("does not treat a category total as a complete list of exams", async () => {
    const result = await readGrades({ courseId: 303 });
    expect(result.grades).toMatchObject([{ name: "Exam total", pointsNumerator: 0 }]);
    expectCoverage(result);
    expect(result.gradeUrl).toBe(gradeUrl(303));
  });

  it("links each course in an all-course audit, including the empty one", async () => {
    const result = await readGrades({});
    expect(result.notice).toMatch(/quiz list.*202/i);
    expectCoverage(result);
    expect(result.courses).toMatchObject([
      { courseId: 101, gradeUrl: gradeUrl(101), grades: [{ pointsNumerator: 0 }, { pointsNumerator: null }] },
      { courseId: 202, gradeUrl: gradeUrl(202), grades: [], quizzesUnavailable: true },
    ]);
  });
});
