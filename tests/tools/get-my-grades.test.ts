import { describe, it, expect, vi } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { registerGetMyGrades } from "../../src/tools/get-my-grades.js";
import {
  COURSE_A, COURSE_B, enrollments, enrollmentPage, withFilter, mfaPending, forbidden, body,
  courseTool,
} from "./course-tool-fixtures.js";

/**
 * The all-courses branch of get_my_grades resolves its course list from the
 * same paged myenrollments endpoint get_my_courses reads, and it has to respect
 * the same activeOnly policy. Reading a single page drops the courses after it;
 * pinning isActive=true into the query drops archived courses even when the
 * user configured activeOnly:false to ask for them.
 */

const setup = courseTool(registerGetMyGrades);

const grade = (name: string) => ({
  GradeObjectIdentifier: name,
  GradeObjectName: name,
  DisplayedGrade: "95 %",
  PointsNumerator: 95,
  PointsDenominator: 100,
  WeightedNumerator: null,
  WeightedDenominator: null,
  Comments: null,
  PrivateComments: null,
  LastModified: "2026-09-01T00:00:00.000Z",
  ReleasedDate: null,
});

async function examGrades() {
  const { call } = setup(path => {
    if (path.includes("/enrollments/")) return enrollmentPage(COURSE_A, true);
    if (path.includes(`/${COURSE_A.Id}/grades/`)) return [grade("Exam 1")];
    return [];
  });
  return body(await call({}));
}

describe("get_my_grades all-courses course resolution", () => {
  it("returns grades for courses on every page of enrollments", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) {
        return path.includes("bookmark=b1")
          ? enrollmentPage(COURSE_B, true)
          : enrollmentPage(COURSE_A, true, "b1");
      }
      if (path.includes(`/${COURSE_A.Id}/grades/`)) return [grade("Exam 1")];
      if (path.includes(`/${COURSE_B.Id}/grades/`)) return [grade("Quiz 2")];
      return [];
    });

    const payload = body(await call({}));
    expect(payload.courses.map((c: { courseId: number }) => c.courseId)).toEqual([COURSE_A.Id, COURSE_B.Id]);
  });

  it("honours a configured activeOnly:false instead of forcing isActive=true", async () => {
    // Stand in for the server: isActive=true really does withhold the archived
    // course, so a hardcoded filter loses it before applyCourseFilter is asked.
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) {
        if (path.includes("isActive=true")) return { Items: [] };
        return enrollmentPage(COURSE_B, false);
      }
      if (path.includes(`/${COURSE_B.Id}/grades/`)) return [grade("Final")];
      return [];
    }, withFilter({ activeOnly: false }));

    const payload = body(await call({}));
    expect(requested[0]).not.toContain("isActive=true");
    expect(payload.courses.map((c: { courseId: number }) => c.courseId)).toEqual([COURSE_B.Id]);
  });

  it("keeps asking for isActive=true under the default policy", async () => {
    const { call, requested } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollmentPage(COURSE_A, true);
      return [grade("Exam 1")];
    });

    await call({});
    expect(requested[0]).toContain("isActive=true");
  });

  it("returns a single course's grades without touching enrollments", async () => {
    const { call, requested } = setup(() => [grade("Homework 1")]);

    const payload = body(await call({ courseId: COURSE_A.Id }));
    expect(payload.courseId).toBe(COURSE_A.Id);
    expect(payload.grades).toHaveLength(1);
    expect(requested.some((p) => p.includes("/enrollments/"))).toBe(false);
  });
});

describe("get_my_grades courses hidden by the course settings", () => {
  const twoCourses = (path: string) =>
    path.includes("/enrollments/") ? enrollments(COURSE_A, COURSE_B) : [grade("Exam 1")];

  it("names an excluded course instead of letting it read as a course with no grades", async () => {
    const { call, requested } = setup(twoCourses, withFilter({ excludeCourseIds: [COURSE_B.Id] }));

    const payload = body(await call({}));
    expect(payload.courses.map((c: { courseId: number }) => c.courseId)).toEqual([COURSE_A.Id]);
    expect(payload.hiddenCourseIds).toEqual([COURSE_B.Id]);
    expect(payload.notice).toContain("D2L_EXCLUDE_COURSES");
    expect(payload.notice).toContain(String(COURSE_B.Id));
    expect(payload.notice).toContain("Do not report these courses as having no grades");
    // The hidden course is still not queried.
    expect(requested.some((p) => p.includes(`/${COURSE_B.Id}/grades/`))).toBe(false);
  });

  it("adds nothing when the settings hide no course", async () => {
    const { call } = setup(twoCourses, withFilter({ excludeCourseIds: [999] }));

    const payload = body(await call({}));
    expect(payload.hiddenCourseIds).toBeUndefined();
    expect(payload.notice).toBeUndefined();
  });

  it("does not count a course that only activeOnly removed", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollmentPage(COURSE_B, false);
      return [grade("Final")];
    }, withFilter({ excludeCourseIds: [COURSE_A.Id] }));

    const payload = body(await call({}));
    expect(payload.hiddenCourseIds).toBeUndefined();
  });
});

/**
 * A sign-in that has not finished is not an empty gradebook. AGENTS.md forbids
 * turning a previously successful `{grades: []}` response into an error, so
 * the tool keeps the success envelope and adds an explicit authPending/notice
 * pair a caller can check instead.
 */

describe("get_my_grades while sign-in is pending", () => {
  it.each([
    ["for a single course instead of an empty list read as success", () => { throw mfaPending(); }, "Approve the sign-in request"],
    ["when the grades route is rejected with 401", (path: string) => {
      if (path.includes("/grades/")) throw new ApiError(401, path, "expired");
      return [];
    }, "Authentication expired"],
  ])("reports authPending %s", async (_label, respond, message) => {
    const result = await setup(respond).call({ courseId: COURSE_A.Id });
    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed).toMatchObject({ courseId: COURSE_A.Id, grades: [], authPending: true });
    expect(parsed.notice).toContain(message);
  });

  it("reports pending automatic sign-in on serial grade reads, then returns fresh grades", async () => {
    const { AuthProcessError } = await import("../../src/auth/auth-runner.js");
    let attempts = 0;
    const { call } = setup(path => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes("/" + COURSE_A.Id + "/grades/")) return [grade("Available throughout")];
      if (path.includes("/" + COURSE_B.Id + "/grades/")) {
        attempts += 1;
        // These outcomes come from the fake responder, not a real sign-in or timer.
        if (attempts <= 2) throw new AuthProcessError("automaticPending", "synthetic status", undefined, attempts === 1);
        return [grade("Available after sign-in")];
      }
      return [];
    });

    // #674 coverage: start with the abbreviated batch response, then retry
    // this same tool without batching. This does not reproduce a live wait.
    for (const guidance of [/don't ask the user to approve anything/i, /no phone approval is being requested/i]) {
      const result = await call({});
      expect(result.isError).toBeUndefined();
      const payload = body(result);
      expect(payload).toMatchObject({
        authPending: true, unavailableCourseIds: [COURSE_B.Id], restrictedCourses: [],
        courses: [
          { courseId: COURSE_A.Id, grades: [{ name: "Available throughout" }] },
          { courseId: COURSE_B.Id, grades: [], authPending: true },
        ],
      });
      expect(payload.notice).toMatch(guidance);
      expect(payload.notice).toMatch(/call get_my_grades again/i);
    }

    const result = await call({});
    expect(result.isError).toBeUndefined();
    const recovered = body(result);
    expect(recovered).toMatchObject({
      gradeCoverage: "apiOnly", restrictedCourses: [],
      courses: [
        { courseId: COURSE_A.Id, grades: [{ name: "Available throughout" }] },
        { courseId: COURSE_B.Id, grades: [{ name: "Available after sign-in" }] },
      ],
    });
    expect(recovered).not.toHaveProperty("authPending");
    expect(recovered).not.toHaveProperty("unavailableCourseIds");
    expect(recovered).not.toHaveProperty("notice");
    expect(recovered.courses[1]).not.toHaveProperty("authPending");
    expect(attempts).toBe(3);
  });

  const failB = (failure: (path: string) => Error) => setup(path => {
    if (path.includes("/enrollments/")) {
      return { Items: [COURSE_A, COURSE_B].map(OrgUnit => ({ OrgUnit, Access: { IsActive: true } })) };
    }
    if (path.includes(`/${COURSE_B.Id}/grades/`)) throw failure(path);
    return [grade("Exam 1")];
  }).call({});

  it("still returns the other course when a non-auth failure hits one course", async () => {
    const result = await failB(path => new ApiError(403, path, "Forbidden"));
    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.authPending).toBeUndefined();
    expect(parsed.courses.map((c: any) => c.courseId)).toEqual([COURSE_A.Id]);
  });

  it("keeps the courses that answered when only one course's sign-in is pending", async () => {
    const result = await failB(mfaPending);
    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.authPending).toBe(true);
    expect(parsed.unavailableCourseIds).toEqual([COURSE_B.Id]);

    const answered = parsed.courses.find((c: any) => c.courseId === COURSE_A.Id);
    expect(answered.grades).toHaveLength(1);
    expect(answered.authPending).toBeUndefined();

    const pending = parsed.courses.find((c: any) => c.courseId === COURSE_B.Id);
    expect(pending).toEqual({ courseId: COURSE_B.Id, courseName: COURSE_B.Name, grades: [], authPending: true });
  });
});

/**
 * A 403 on a course's /grades/values/myGradeValues/ means the tenant
 * restricts the grade API for that course (a common institutional policy,
 * not a bug). Dropping the course from `courses` with no trace left a
 * student unable to tell "no grades yet" apart from "the server couldn't see
 * this course at all". A new, purely additive `restrictedCourses` array
 * carries exactly the courses that 403'd, each with a link back into the
 * Brightspace gradebook; `courses` itself is unchanged.
 */

describe("get_my_grades grade-restricted courses", () => {
  it("lists a 403'd course in restrictedCourses and leaves courses otherwise unchanged", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_A.Id}/grades/`)) throw forbidden();
      if (path.includes(`/${COURSE_B.Id}/grades/`)) return [grade("Quiz 2")];
      return [];
    });

    const payload = body(await call({}));

    expect(payload.courses).toMatchObject([
      { courseId: COURSE_B.Id, courseName: COURSE_B.Name, grades: [{
        name: "Quiz 2", displayGrade: "95 %", pointsNumerator: 95, pointsDenominator: 100,
        weightedNumerator: null, weightedDenominator: null, comments: null,
        lastModified: "2026-09-01T00:00:00.000Z",
      }] },
    ]);
    expect(payload.restrictedCourses).toEqual([
      {
        courseId: COURSE_A.Id,
        courseName: COURSE_A.Name,
        gradeUrl: "https://brightspace.example.edu/d2l/lms/grades/my_grades/main.d2l?ou=101",
      },
    ]);
  });

  it("emits an empty restrictedCourses array, not an omitted field, when nothing 403'd", async () => {
    const payload = await examGrades();

    expect(payload).toHaveProperty("restrictedCourses");
    expect(payload.restrictedCourses).toEqual([]);
  });

  it("names the gradebook URL in the single-course 403 error without changing the error shape", async () => {
    const { call } = setup(() => {
      throw forbidden();
    });

    const result = await call({ courseId: COURSE_A.Id });

    // Shape is unchanged: still a plain isError result with one text block.
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    expect(result.content[0].text).toContain(
      "https://brightspace.example.edu/d2l/lms/grades/my_grades/main.d2l?ou=101"
    );
  });
});

/**
 * A failure other than 403 or a pending sign-in (a 404, a 5xx, a dropped
 * connection) used to be rethrown inside the per-course promise and filtered
 * out by allSettled, so the course disappeared with nothing saying so (#245).
 */
describe("get_my_grades courses whose grades fail to load", () => {
  const twoCourses = (failure: Error) =>
    setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/${COURSE_B.Id}/grades/`)) throw failure;
      if (path.includes("/grades/")) return [grade("Exam 1")];
      return [];
    });

  it("lists a course whose grades answer 500 in failedCourses instead of dropping it", async () => {
    const { call } = twoCourses(new ApiError(500, "/grades/", "Internal Server Error"));

    const result = await call({});

    expect(result.isError).toBeUndefined();
    const payload = body(result);
    expect(payload.courses.map((c: any) => c.courseId)).toEqual([COURSE_A.Id]);
    expect(payload.restrictedCourses).toEqual([]);
    expect(payload.failedCourses).toEqual([
      {
        courseId: COURSE_B.Id,
        courseName: COURSE_B.Name,
        gradeUrl: "https://brightspace.example.edu/d2l/lms/grades/my_grades/main.d2l?ou=202",
      },
    ]);
    expect(payload.notice).toContain(String(COURSE_B.Id));
    expect(payload.authPending).toBeUndefined();
  });

  it("keeps a course whose grade request dies on the network", async () => {
    const { call } = twoCourses(new TypeError("fetch failed"));

    const payload = body(await call({}));

    expect(payload.failedCourses.map((c: any) => c.courseId)).toEqual([COURSE_B.Id]);
  });

  it("leaves failedCourses and notice out when every course answered", async () => {
    const payload = await examGrades();

    expect(payload).not.toHaveProperty("failedCourses");
    expect(payload).not.toHaveProperty("notice");
  });

  it("carries both notices when one course is pending sign-in and another failed", async () => {
    const COURSE_C = { Id: 303, Name: "PHYS 172", Code: "phys172" };
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) {
        return enrollments(COURSE_A, COURSE_B, COURSE_C);
      }
      if (path.includes(`/${COURSE_B.Id}/grades/`)) throw mfaPending();
      if (path.includes(`/${COURSE_C.Id}/grades/`)) throw new ApiError(404, path, "Not Found");
      if (path.includes("/grades/")) return [grade("Exam 1")];
      return [];
    });

    const payload = body(await call({}));

    expect(payload.authPending).toBe(true);
    expect(payload.unavailableCourseIds).toEqual([COURSE_B.Id]);
    expect(payload.failedCourses.map((c: any) => c.courseId)).toEqual([COURSE_C.Id]);
    expect(payload.notice).toContain("Sign-in to Brightspace is still in progress");
    expect(payload.notice).toContain("failedCourses");
    expect(payload.courses.map((c: any) => c.courseId)).toEqual([COURSE_A.Id, COURSE_B.Id]);
  });
});

/**
 * A grade row linked to a quiz can carry feedback the gradebook does not: the
 * quiz's own submissions page may hold it, sometimes behind a restricted viewer
 * such as Respondus LockDown Browser. The student API cannot read that
 * feedback, so a null `comments` on such a row must not read as "no feedback".
 * Quiz-linked rows keep their quiz source; other rows use the gradebook source.
 */
describe("get_my_grades quiz feedback source", () => {
  const QUIZ = { QuizId: 77, Name: "Midterm", GradeItemId: 5001, IsActive: true };
  const quizGrade = { ...grade("Midterm"), GradeObjectIdentifier: "5001" };
  const quizUrl = "https://brightspace.example.edu/d2l/lms/quizzing/user/quiz_summary.d2l?qi=77&ou=101";

  const respond = (grades: unknown[], quizzes: unknown = { Objects: [QUIZ] }) => (path: string) => {
    if (path.includes("/enrollments/")) return enrollmentPage(COURSE_A, true);
    if (path.includes("/quizzes/")) {
      if (quizzes instanceof Error) throw quizzes;
      return quizzes;
    }
    return grades;
  };

  const singleGrade = async (row: object) =>
    body(await setup(respond([row])).call({ courseId: COURSE_A.Id })).grades[0];

  it("links a quiz grade to its quiz page", async () => {
    const row = await singleGrade(quizGrade);

    expect(row.feedbackUrl).toBe(quizUrl);
  });

  it("notes that feedback may exist on the quiz when the gradebook has no comment", async () => {
    const row = await singleGrade(quizGrade);

    expect(row.comments).toBeNull();
    expect(row.feedbackNote).toMatch(/LockDown Browser/);
  });

  it("omits the note when the gradebook already carries a comment", async () => {
    const commented = { ...quizGrade, Comments: { Text: "Nice work", Html: "<p>Nice work</p>" } };
    const row = await singleGrade(commented);

    expect(row.feedbackNote).toBeUndefined();
  });

  it("links quiz grades in the all-courses result too", async () => {
    const { call } = setup(respond([quizGrade]));

    const [row] = body(await call({})).courses[0].grades;

    expect(row.feedbackUrl).toBe(quizUrl);
  });

  it("keeps a gradebook source when no quiz is linked", async () => {
    const row = await singleGrade(grade("Homework 1"));

    expect(row.feedbackUrl).toBe("https://brightspace.example.edu/d2l/lms/grades/my_grades/main.d2l?ou=101");
    expect(row.feedbackNote).toBeUndefined();
  });

  it("keeps quiz sources and normalized HTML comments together", async () => {
    const row = await singleGrade({ ...quizGrade, Comments: { Text: "", Html: "<p><strong>Good</strong> evidence</p>" } });
    expect(row).toMatchObject({ comments: "**Good** evidence", feedbackUrl: quizUrl, feedbackStatus: "retrieved", gradeObjectId: "5001" });
    expect(row.feedbackNote).toBeUndefined();
    expect(row.feedbackStatusNote).toBeUndefined();
  });

  it("still returns grades when the quiz list is refused", async () => {
    const { call } = setup((path) => {
      if (path.includes("/quizzes/")) throw forbidden();
      return [quizGrade];
    });

    const payload = body(await call({ courseId: COURSE_A.Id }));

    expect(payload.grades.map((g: { name: string }) => g.name)).toEqual(["Midterm"]);
    expect(payload.quizzesUnavailable).toBe(true);
    expect(payload.notice).toContain(String(COURSE_A.Id));
  });

  it("names the course whose quiz list failed in the all-courses result", async () => {
    const payload = body(await setup(respond([quizGrade], Object.assign(new Error("Bad Gateway"), { status: 502 }))).call({}));

    expect(payload.courses[0]).toMatchObject({ courseId: COURSE_A.Id, quizzesUnavailable: true });
    expect(payload.courses[0].grades.map((g: { name: string }) => g.name)).toEqual(["Midterm"]);
    expect(payload.notice).toContain("quiz list");
    expect(payload.notice).toContain(String(COURSE_A.Id));
  });

  it("flags a failed quiz list even for a course with no grade rows", async () => {
    const payload = body(await setup(respond([], forbidden())).call({}));

    expect(payload.courses[0]).toMatchObject({ courseId: COURSE_A.Id, grades: [], quizzesUnavailable: true });
    expect(payload.notice).toContain(String(COURSE_A.Id));
  });

  it("starts a course's grade rows and quiz list together, not one after the other", async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    // Every read parks until released, so what is in flight at once is visible.
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollmentPage(COURSE_A, true);
      started.push(path.includes("/quizzes/") ? "quizzes" : "grades");
      return new Promise((resolve) => releases.push(() => resolve(path.includes("/quizzes/") ? { Objects: [] } : [])));
    });

    const pending = call({});
    await vi.waitFor(() => expect(started).toHaveLength(2));
    expect(started.sort()).toEqual(["grades", "quizzes"]);
    releases.forEach((release) => release());
    await pending;
  });

  it("adds no quiz notice when the quiz list loads", async () => {
    const { call } = setup(respond([quizGrade]));

    const single = body(await call({ courseId: COURSE_A.Id }));
    const all = body(await call({}));

    expect(single.quizzesUnavailable).toBeUndefined();
    expect(single.notice).toBeUndefined();
    expect(all.courses[0].quizzesUnavailable).toBeUndefined();
    expect(all.notice).toBeUndefined();
  });
});

describe("get_my_grades public instructor feedback", () => {
  it.each([false, true])("preserves HTML comments in single/all courses (all=%s)", async (all) => {
    const { call } = setup((path) => path.includes("/enrollments/")
      ? enrollmentPage(COURSE_A, true)
      : [{ ...grade("Quiz"), Comments: { Text: "", Html: "<p><strong>Good</strong> reasoning.</p>" } }]);
    const result = body(await call(all ? {} : { courseId: COURSE_A.Id }));
    const row = all ? result.courses[0].grades[0] : result.grades[0];
    expect(row).toMatchObject({ comments: "**Good** reasoning.", feedbackStatus: "retrieved", gradeObjectId: "Quiz" });
    expect(row.feedbackUrl).toContain("ou=101");
    expect(row.feedbackStatusNote).toBeUndefined();
  });

  it("keeps each row's own plain text when the same HTML renders blank", async () => {
    const { call } = setup(path => path.includes("/quizzes/") ? [] :
      ["First", "Second", ""].map(Text => ({ ...grade(Text), Comments: { Text, Html: "<p></p>" } })));
    const { grades } = body(await call({ courseId: COURSE_A.Id }));
    expect(grades.map((row: { comments: string | null }) => row.comments)).toEqual(["First", "Second", null]);
  });

  it("does not confuse absent public comments with absent published feedback or expose private comments", async () => {
    const { call } = setup(() => [{ ...grade("Quiz"), PrivateComments: { Text: "private", Html: "<p>private</p>" } }]);
    const result = body(await call({ courseId: COURSE_A.Id }));
    expect(result.grades[0]).toMatchObject({ comments: null, feedbackStatus: "unavailable" });
    expect(result.grades[0].feedbackStatusNote).toContain("do not interpret null as no feedback");
    expect(JSON.stringify(result)).not.toContain("private");
  });
});

describe("get_my_grades request order", () => {
  const COURSES = [COURSE_A, COURSE_B, { Id: 303, Name: "PHYS 172", Code: "phys172" }];
  const page = { ...enrollments(...COURSES), PagingInfo: { HasMoreItems: false } };
  const answer = (path: string) => {
    if (path.includes("/enrollments/")) return page;
    if (path.includes("/quizzes/")) return { Objects: [], Next: null };
    return [grade("Exam 1")];
  };

  it("starts every course's grade read before any quiz list, the slower reads first", async () => {
    const { call, requested } = setup(answer);

    await call({});

    const reads = requested.filter((p) => !p.includes("/enrollments/"));
    expect(reads).toHaveLength(COURSES.length * 2);
    const firstQuiz = reads.findIndex((p) => p.includes("/quizzes/"));
    expect(firstQuiz).toBe(COURSES.length);
    expect(reads.slice(0, firstQuiz).every((p) => p.includes("/grades/values/myGradeValues/"))).toBe(true);
  });

  it("answers in course order", async () => {
    const { call } = setup(answer);

    const payload = body(await call({}));

    expect(payload.courses.map((c: { courseId: number }) => c.courseId)).toEqual(COURSES.map((c) => c.Id));
  });

  it("keeps the other courses when one grade read is refused", async () => {
    const { call } = setup((path) => {
      if (path.includes(`/${COURSE_B.Id}/grades/`)) throw forbidden();
      return answer(path);
    });

    const payload = body(await call({}));

    expect(payload.courses.map((c: { courseId: number }) => c.courseId)).toEqual([COURSE_A.Id, 303]);
    expect(payload.restrictedCourses.map((c: { courseId: number }) => c.courseId)).toEqual([COURSE_B.Id]);
  });
});
