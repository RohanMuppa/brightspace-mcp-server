import { describe, it, expect, vi } from "vitest";
import { readCourse } from "./assignment-fixtures.js";
import { ApiError } from "../../src/api/errors.js";
import { fetchCourseAssignments, registerGetAssignments } from "../../src/tools/get-assignments.js";
import {
  BASE, COURSE_A, COURSE_B, useCourseClock, enrollmentItem, enrollments, bookmarkedEnrollments,
  filteredEnrollments, withFilter, mfaPending, forbidden, notFound, body, le, courseTool,
} from "./course-tool-fixtures.js";

/**
 * fetchCourseAssignments takes baseUrl as an optional trailing argument so the
 * dropbox and quiz results can carry a deep link back into Brightspace.
 */

const COURSE_ID = COURSE_A.Id;

const folder = (extra: object = {}) =>
  ({ Id: 55, Name: "HW 1", DueDate: null, IsHidden: false, GroupTypeId: null, ...extra });

const exampleCourse = (baseUrl?: string) => readCourse({
  "/dropbox/folders/": [folder()],
  "/quizzes/": { Objects: [{ QuizId: 66, Name: "Quiz 1", IsActive: true }] },
}, baseUrl);

describe("fetchCourseAssignments", () => {
  it("adds deep-link urls when baseUrl is supplied", async () => {
    const { assignments } = await exampleCourse(BASE);

    expect(assignments.map((a) => a.url)).toEqual([
      `${BASE}/d2l/lms/dropbox/user/folder_submit_files.d2l?db=55&grpid=0&ou=101`,
      `${BASE}/d2l/lms/quizzing/user/quiz_summary.d2l?qi=66&ou=101`,
    ]);
  });

  it("leaves url null when baseUrl is omitted", async () => {
    const { assignments } = await exampleCourse();

    expect(assignments).toHaveLength(2);
    expect(assignments.every((a) => a.url === null)).toBe(true);
  });

  it("emits instructions as a plain markdown string, not {markdown, html}", async () => {
    const { assignments } = await exampleCourse();
    const [dropbox, quiz] = assignments;

    // Neither fixture supplies HTML instructions, so both fall back to "".
    expect(dropbox.instructions).toBe("");
    expect(quiz.instructions).toBe("");
  });
});

/**
 * The live Purdue tenant sends quiz rich text one level deeper than the flat
 * { Text, Html } this code assumed, calls the time limit SubmissionTimeLimit,
 * and answers /quizzes/{id}/attempts/ with 403 for every student. The mapping
 * has to read the shapes D2L actually sends and stop reporting an unmeasured
 * attempt count as if it were measured.
 */

const activeQuiz = (QuizId: number, extra: object = {}) =>
  ({ QuizId, Name: `Quiz ${QuizId}`, IsActive: true, ...extra });
const limited = (id: number) =>
  activeQuiz(id, { AttemptsAllowed: { IsUnlimited: false, NumberOfAttemptsAllowed: 2 } });
const unlimited = () =>
  activeQuiz(1, { AttemptsAllowed: { IsUnlimited: true, NumberOfAttemptsAllowed: null } });
const completed = (AttemptId: number, AttemptNumber: number, Score: number | null) =>
  ({ AttemptId, AttemptNumber, Score, IsCompleted: true, CompletedDate: null });

async function readQuizzes(routes: Record<string, unknown>, baseUrl?: string) {
  const { assignments, requested } = await readCourse(routes, baseUrl);
  return { quizzes: assignments.filter(a => a.type === "quiz"), requested };
}

const listed = (rows: ReturnType<typeof activeQuiz>[], attempts: unknown = []) => readQuizzes({
  "/quizzes/": { Objects: rows },
  ...Object.fromEntries(rows.map(({ QuizId }) => [`/quizzes/${QuizId}/attempts/`, attempts])),
});

describe("fetchCourseAssignments quiz mapping", () => {
  const topic = { TopicId: 21916707, Title: "VNOS #1", ActivityType: 4, ToolItemId: 1408513 };
  const linked = { QuizId: 1408513, Name: "VNOS #1", IsActive: true };
  const dueDate = "2026-09-14T03:59:00.000Z";

  it("recovers a visible quiz omitted from the quiz listing via the content table of contents", async () => {
    const { quizzes, requested } = await readQuizzes({
      "/dropbox/folders/": [],
      "/quizzes/": forbidden(),
      "/grades/": [],
      "/content/toc": { Modules: [{
        ModuleId: 10, Title: "Week 1", Modules: [],
        Topics: [{ ...topic, IsHidden: false, IsBroken: false, IsExempt: false }],
      }] },
      "/quizzes/1408513": { ...linked, DueDate: dueDate },
      "/quizzes/1408513/attempts/": forbidden(),
    }, BASE);

    expect(quizzes).toHaveLength(1);
    expect(quizzes[0]).toMatchObject({
      id: 1408513,
      name: "VNOS #1",
      dueDate: "2026-09-14T03:59:00.000Z",
    });
    expect(requested).toContain(`/d2l/api/le/1.0/${COURSE_ID}/quizzes/1408513`);
  });

  it("does not refetch a content-linked quiz already present in the quiz listing", async () => {
    const { quizzes, requested } = await readQuizzes({
      "/quizzes/": { Objects: [linked] },
      "/content/toc": { Modules: [{ Topics: [topic] }] },
      "/attempts/": forbidden(),
    });

    expect(quizzes).toHaveLength(1);
    expect(requested).not.toContain(`/d2l/api/le/1.0/${COURSE_ID}/quizzes/1408513`);
  });

  it("uses visible content metadata when the individual quiz route is unavailable", async () => {
    const { quizzes: [quiz] } = await readQuizzes({
      "/dropbox/folders/": [],
      "/quizzes/": { Objects: [] },
      "/grades/": [],
      "/content/toc": { Modules: [{ Topics: [topic] }] },
      "/quizzes/1408513": forbidden(),
      "/content/topics/21916707": { TopicId: 21916707, Title: "VNOS #1", DueDate: dueDate },
    });

    expect(quiz).toMatchObject({
      id: 1408513,
      name: "VNOS #1",
      dueDate: "2026-09-14T03:59:00.000Z",
      attemptsAvailable: false,
    });
  });

  const chapter = { Text: "Read chapter 3", Html: "<p>Read <b>chapter 3</b></p>" };
  it.each([
    ["reads instructions from the nested Description the tenant sends", { Text: chapter, IsDisplayed: true }],
    ["still reads instructions from a flat Description", chapter],
  ])("%s", async (_title, Description) => {
    const { quizzes: [quiz] } = await listed([activeQuiz(1, { Description })], notFound());
    expect(quiz.instructions).toContain("**chapter 3**");
  });

  it("maps SubmissionTimeLimit onto timeLimit", async () => {
    const { quizzes: [timed, untimed] } = await listed([
      activeQuiz(1, {
        Name: "Timed", SubmissionGracePeriod: 5, Password: "letmein",
        SubmissionTimeLimit: { IsEnforced: true, ShowClock: true, TimeLimitValue: 45 },
      }),
      activeQuiz(2, {
        Name: "Untimed",
        SubmissionTimeLimit: { IsEnforced: false, ShowClock: false, TimeLimitValue: 120 },
      }),
    ]);

    expect(timed.timeLimit).toBe(45);
    expect(timed.gracePeriodMinutes).toBe(5);
    expect(timed.hasPassword).toBe(true);
    expect(untimed.timeLimit).toBeNull();
    expect(untimed.gracePeriodMinutes).toBeNull();
    expect(untimed.hasPassword).toBe(false);
  });

  it("stops requesting attempts for a course after the first 403", async () => {
    const { quizzes, requested } = await listed([limited(1), limited(2)], forbidden());
    const attemptCalls = requested.filter((p) => p.includes("/attempts/"));
    expect(attemptCalls).toEqual([`/d2l/api/le/1.0/${COURSE_ID}/quizzes/1/attempts/`]);
    for (const quiz of quizzes) {
      expect(quiz.attemptsAvailable).toBe(false);
      expect(quiz.attemptsUsed).toBeNull();
      expect(quiz.attemptsRemaining).toBeNull();
      expect(quiz.bestScore).toBeNull();
      expect(quiz.attemptWarning).toBeNull();
    }
    // attemptsAllowed comes off the quiz object, so it survives the 403.
    expect(quizzes[0].attemptsAllowed).toBe(2);
  });

  it("keeps the attempt computation when the endpoint answers", async () => {
    const { quizzes: [quiz] } = await listed([limited(1)], { Objects: [completed(9, 1, 17)] });
    expect(quiz.attemptsAvailable).toBe(true);
    expect(quiz.attemptsUsed).toBe(1);
    expect(quiz.attemptsRemaining).toBe(1);
    expect(quiz.bestScore).toBe(17);
    expect(quiz.attemptWarning).toBe("WARNING: Only 1 attempt remaining");
  });

  it("keeps measured attempts without guessing a missing allowance", async () => {
    const { quizzes, requested } = await listed([
      activeQuiz(1),
      activeQuiz(2, { AttemptsAllowed: null }),
      activeQuiz(3, { AttemptsAllowed: { IsUnlimited: false, NumberOfAttemptsAllowed: null } }),
      activeQuiz(4, { AttemptsAllowed: { IsUnlimited: true, NumberOfAttemptsAllowed: null } }),
      limited(5),
      activeQuiz(6, { AttemptsAllowed: { IsUnlimited: false, NumberOfAttemptsAllowed: 1 } }),
      activeQuiz(7, { AttemptsAllowed: { IsUnlimited: "false", NumberOfAttemptsAllowed: null } }),
      activeQuiz(8, { AttemptsAllowed: { NumberOfAttemptsAllowed: 3 } }),
      activeQuiz(9, { AttemptsAllowed: { IsUnlimited: false, NumberOfAttemptsAllowed: "Unlimited" } }),
    ], { Objects: [completed(9, 1, 17)] });
    expect(requested.filter((p) => p.includes("/attempts/"))).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) => `/d2l/api/le/1.0/${COURSE_ID}/quizzes/${id}/attempts/`)
    );
    expect(quizzes.map((q) => [q.id, q.attemptsAllowed, q.attemptsRemaining, q.attemptWarning])).toEqual([
      [1, null, null, null],
      [2, null, null, null],
      [3, null, null, null],
      [4, "Unlimited", "Unlimited", null],
      [5, 2, 1, "WARNING: Only 1 attempt remaining"],
      [6, 1, 0, "WARNING: No attempts remaining"],
      [7, null, null, null],
      [8, 3, 2, null],
      [9, null, null, null],
    ]);
    for (const quiz of quizzes) {
      expect(quiz).toMatchObject({ attemptsAvailable: true, attemptStatus: "known", attemptsUsed: 1, bestScore: 17 });
      expect(quiz).not.toHaveProperty("attemptStatusNote");
    }
  });

  it("leaves bestScore null when no completed attempt has been scored yet (issue #370)", async () => {
    const { quizzes: [quiz] } = await listed([unlimited()], { Objects: [completed(9, 1, null)] });
    expect(quiz.attemptsUsed).toBe(1);
    expect(quiz.bestScore).toBeNull();
  });

  it("takes bestScore from scored attempts only, ignoring one awaiting grading, even when negative", async () => {
    const { quizzes: [quiz] } = await listed([unlimited()], {
      Objects: [completed(8, 1, -5), completed(9, 2, -2), completed(10, 3, null)],
    });
    expect(quiz.bestScore).toBe(-2);
  });
});

/**
 * The all-courses path reads the enrollment list itself. myenrollments is
 * bookmark-paged and its isActive filter is server-side, so the list has to be
 * followed to its last page and queried according to the configured
 * activeOnly policy — the same two rules get_my_courses already follows.
 */

const setupTool = courseTool(registerGetAssignments);

/** One dropbox folder per course, named after it; everything else is empty. */
const courseWork = (path: string): unknown => {
  const match = path.match(/\/le\/1\.0\/(\d+)\/dropbox\/folders\/$/);
  if (match) {
    return [{ Id: Number(match[1]), Name: `HW ${match[1]}`, DueDate: null, IsHidden: false, GroupTypeId: null }];
  }
  if (path.endsWith("/quizzes/") || path.endsWith("/grades/")) return [];
  if (path.endsWith("/content/toc")) return { Modules: [] };
  throw notFound();
};

describe("get_assignments across all courses", () => {
  it("follows the enrollment bookmark chain instead of stopping at page one", async () => {
    const { call, requested } = setupTool((path) => {
      if (path.includes("/enrollments/")) return bookmarkedEnrollments(path);
      return courseWork(path);
    });

    const { courses } = body(await call({}));
    expect(courses.map((c: any) => c.courseId)).toEqual([COURSE_A.Id, COURSE_B.Id]);
    expect(requested.filter((p) => p.includes("/enrollments/"))).toHaveLength(2);
  });

  it("drops isActive=true from the query when activeOnly is off", async () => {
    const { call, requested } = setupTool((path) => {
      if (path.includes("/enrollments/")) return filteredEnrollments(path);
      return courseWork(path);
    }, withFilter({ activeOnly: false }));

    const { courses } = body(await call({}));
    expect(requested[0]).not.toContain("isActive=true");
    expect(courses.map((c: any) => c.courseId)).toEqual([COURSE_A.Id, COURSE_B.Id]);
  });

  it("still asks only for active enrollments under the default policy", async () => {
    const { call, requested } = setupTool((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      return courseWork(path);
    });

    await call({});
    expect(requested[0]).toContain("isActive=true");
  });

  it("still returns the other courses when one course fails for a non-auth reason", async () => {
    const { call } = setupTool((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      // A malformed folder makes this course's fetch throw a TypeError.
      if (path.endsWith(`/le/1.0/${COURSE_B.Id}/dropbox/folders/`)) return [null];
      return courseWork(path);
    });

    const result = await call({});

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.courses.map((c: any) => c.courseId)).toEqual([COURSE_A.Id]);
    // Dropped from courses, but named: an unread course is not one with nothing due (#447).
    expect(parsed.unreadCourses).toEqual([{ courseId: COURSE_B.Id, courseName: COURSE_B.Name, status: null }]);
    expect(parsed.notice).toContain(`"${COURSE_B.Name}" ${COURSE_B.Id}`);
    expect(parsed.notice).toContain("Do not tell the user those courses have nothing due");
    expect(parsed.authPending).toBeUndefined();
  });

  it.each([
    ["nothing", null],
    ["an object without a list", { Objects: null }],
    ["a web page", "<html>Sign in</html>"],
  ])("says the assignment list was not read when Brightspace answers it with %s", async (_, answer) => {
    const { call } = setupTool((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.endsWith(`/le/1.0/${COURSE_B.Id}/dropbox/folders/`)) return answer;
      return courseWork(path);
    });

    const parsed = body(await call({}));

    // The course keeps what its other lists said, and none of it reads as "no assignments".
    expect(parsed.courses.map((c: any) => c.courseId)).toEqual([COURSE_A.Id, COURSE_B.Id]);
    expect(parsed.courses[0].assignmentListUnavailable).toBeUndefined();
    expect(parsed.courses[1].assignmentListUnavailable).toEqual({ status: null });
    expect(parsed.courses[1].assignmentListNote).toEqual(expect.any(String));
  });

  it("does not call the quizzes complete when a page of the quiz list was not a list", async () => {
    const { call } = setupTool((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.endsWith(`/le/1.0/${COURSE_A.Id}/quizzes/`)) return { Objects: null };
      return courseWork(path);
    });

    const [course] = body(await call({})).courses;
    expect(course.quizCoverage).toBe("incomplete");
    expect(course.quizCoverageNote).toContain("quiz list");
  });

  it("leaves unreadCourses out when every course answered", async () => {
    const { call } = setupTool((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      return courseWork(path);
    });

    const parsed = body(await call({}));
    expect(parsed.unreadCourses).toBeUndefined();
    expect(parsed.notice).toBeUndefined();
  });

  it("says when a course's assignment list was refused, instead of listing only its quizzes", async () => {
    const { call } = setupTool((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      if (path.endsWith("/dropbox/folders/")) throw forbidden();
      return courseWork(path);
    });

    const parsed = body(await call({}));
    const [course] = parsed.courses;
    expect(course.assignments).toEqual([]);
    expect(course.assignmentListUnavailable).toEqual({ status: 403 });
    expect(course.assignmentListNote).toContain("Do not tell the user this course has no assignments due");
  });
});

/**
 * D2L_CURRENT_ONLY, D2L_INCLUDE_COURSES and D2L_EXCLUDE_COURSES remove courses
 * the agent cannot know about. A removed course must be named, not read as a
 * course with nothing due (#488).
 */
describe("get_assignments courses hidden by the course settings", () => {
  const twoCourses = (path: string) =>
    path.includes("/enrollments/")
      ? enrollments(COURSE_A, COURSE_B)
      : courseWork(path);

  it("names an excluded course instead of letting it read as a course with nothing due", async () => {
    const { call, requested } = setupTool(twoCourses, withFilter({ excludeCourseIds: [COURSE_B.Id] }));

    const parsed = body(await call({}));
    expect(parsed.courses.map((c: any) => c.courseId)).toEqual([COURSE_A.Id]);
    expect(parsed.hiddenCourseIds).toEqual([COURSE_B.Id]);
    expect(parsed.notice).toContain("D2L_EXCLUDE_COURSES");
    expect(parsed.notice).toContain(String(COURSE_B.Id));
    expect(parsed.notice).toContain("Do not tell the user those courses have nothing due");
    // The hidden course is still not queried.
    expect(requested.some((p) => p.includes(`/${COURSE_B.Id}/`))).toBe(false);
  });

  it("names the courses an include list left out", async () => {
    const { call } = setupTool(twoCourses, withFilter({ includeCourseIds: [COURSE_A.Id] }));

    const parsed = body(await call({}));
    expect(parsed.hiddenCourseIds).toEqual([COURSE_B.Id]);
    expect(parsed.notice).toContain("D2L_INCLUDE_COURSES");
  });

  it("adds nothing when the settings hide no course", async () => {
    const { call } = setupTool(twoCourses, withFilter({ excludeCourseIds: [999] }));

    const parsed = body(await call({}));
    expect(parsed.hiddenCourseIds).toBeUndefined();
    expect(parsed.notice).toBeUndefined();
  });

  it("does not count a course that only activeOnly removed", async () => {
    const { call } = setupTool((path) => {
      if (path.includes("/enrollments/")) {
        return { Items: [enrollmentItem(COURSE_A), enrollmentItem(COURSE_B, false)] };
      }
      return courseWork(path);
    }, withFilter({ excludeCourseIds: [COURSE_A.Id] }));

    const parsed = body(await call({}));
    expect(parsed.courses).toEqual([]);
    expect(parsed.hiddenCourseIds).toEqual([COURSE_A.Id]);
    expect(parsed.notice).not.toContain(String(COURSE_B.Id));
  });
});

/**
 * The dropbox folder list is one of four routes read side by side. Its failure
 * must not pass for a course with no assignments (#447). A 404 is the
 * exception: like the quiz list, it means the course has no Assignments tool.
 */
describe("get_assignments assignment list coverage", () => {
  async function single(dropbox: unknown) {
    const { call } = setupTool(path => {
      if (!path.endsWith("/dropbox/folders/")) return courseWork(path);
      if (dropbox instanceof Error) throw dropbox;
      return dropbox;
    });
    return body(await call({ courseId: COURSE_A.Id }));
  }

  it.each([
    [403, "refused"],
    [500, "it answered 500"],
  ])("marks the list unavailable on a %i", async (status, wording) => {
    const parsed = await single(Object.assign(new Error("API error"), { status }));
    expect(parsed.assignments).toEqual([]);
    expect(parsed.assignmentListUnavailable).toEqual({ status });
    expect(parsed.assignmentListNote).toContain(wording);
  });

  it("marks the list unavailable with a null status on a network failure", async () => {
    const parsed = await single(new TypeError("fetch failed"));
    expect(parsed.assignmentListUnavailable).toEqual({ status: null });
  });

  it("treats a 404 as a course without the Assignments tool", async () => {
    const parsed = await single(notFound());
    expect(parsed.assignments).toEqual([]);
    expect(parsed.assignmentListUnavailable).toBeUndefined();
    expect(parsed.assignmentListNote).toBeUndefined();
  });

  it("adds nothing when the list answered", async () => {
    const parsed = await single([]);
    expect(parsed.assignmentListUnavailable).toBeUndefined();
  });
});

/**
 * A sign-in that has not finished is not an empty course. Every route below
 * get_assignments swallows its own failures so one forbidden endpoint cannot
 * hide the rest, but an authentication failure means none of them answered.
 * AGENTS.md forbids turning a previously successful `{assignments: []}`
 * response into an error, so the tool keeps the success envelope and adds an
 * explicit authPending/notice pair a caller can check instead.
 */

describe("get_assignments while sign-in is pending", () => {
  it("reports authPending for a single course instead of an empty list read as success", async () => {
    const { call } = setupTool(() => {
      throw mfaPending();
    });

    const result = await call({ courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed).toMatchObject({ courseId: COURSE_A.Id, assignments: [], authPending: true });
    expect(parsed.notice).toContain("Approve the sign-in request");
  });

  it("reports authPending across all courses when the course routes cannot sign in", async () => {
    // Enrollments answer from cache, the course routes need a live session.
    const { call } = setupTool((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A);
      throw mfaPending();
    });

    const result = await call({});

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.authPending).toBe(true);
    expect(parsed.unavailableCourseIds).toEqual([COURSE_A.Id]);
    expect(parsed.notice).toContain("Approve the sign-in request");
    expect(parsed.courses).toEqual([
      { courseId: COURSE_A.Id, courseName: COURSE_A.Name, assignments: [], authPending: true },
    ]);
  });

  it("reports authPending when only the dropbox route is rejected with 401", async () => {
    const { call } = setupTool((path) => {
      if (path.endsWith("/dropbox/folders/")) throw new ApiError(401, path, "expired");
      return courseWork(path);
    });

    const result = await call({ courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed).toMatchObject({ courseId: COURSE_A.Id, assignments: [], authPending: true });
    expect(parsed.notice).toContain("Authentication expired");
  });

  it("reports authPending rather than reporting an assignment as unsubmitted", async () => {
    const { call } = setupTool((path) => {
      if (path.includes("/mysubmissions/")) throw mfaPending();
      return courseWork(path);
    });

    const result = await call({ courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.authPending).toBe(true);
  });

  it("keeps the courses that answered when only one course's sign-in is pending", async () => {
    const { call } = setupTool((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/le/1.0/${COURSE_B.Id}/`)) throw mfaPending();
      return courseWork(path);
    });

    const result = await call({});

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.authPending).toBe(true);
    expect(parsed.unavailableCourseIds).toEqual([COURSE_B.Id]);

    const answered = parsed.courses.find((c: any) => c.courseId === COURSE_A.Id);
    expect(answered.assignments).toHaveLength(1);
    expect(answered.authPending).toBeUndefined();

    const pending = parsed.courses.find((c: any) => c.courseId === COURSE_B.Id);
    expect(pending).toEqual({ courseId: COURSE_B.Id, courseName: COURSE_B.Name, assignments: [], authPending: true });
  });
});

/**
 * submissionStatus and attemptStatus are additive fields that tell "known to
 * be unsubmitted/unattempted" (a 404, D2L's own way of saying "nothing yet")
 * apart from "the tenant denied the lookup" (any other error), so a denied
 * 403 is never reported to the user as missing work.
 */
function submissionClient(submissions: unknown, GroupTypeId: number | null = null) {
  return {
    le,
    get: vi.fn(async (path: string) => {
      if (path.endsWith("/dropbox/folders/")) return [folder({ GroupTypeId })];
      if (path.includes("/mysubmissions/")) {
        if (submissions instanceof Error) throw submissions;
        return submissions;
      }
      if (path.endsWith("/quizzes/") || path.endsWith("/grades/")) return [];
      if (path.endsWith("/content/toc")) return { Modules: [] };
      throw notFound();
    }),
  };
}

describe("fetchCourseAssignments submissionStatus", () => {
  it("reports submitted when the submissions list has rows", async () => {
    const apiClient = submissionClient([
      {
        Id: 1,
        SubmittedBy: { Identifier: "u1", DisplayName: "Student" },
        SubmissionDate: "2026-09-01T00:00:00Z",
        Comment: null,
        Files: [],
      },
    ]);
    const [assignment] = await fetchCourseAssignments(apiClient as any, COURSE_ID);

    expect(assignment.submissionStatus).toBe("submitted");
    expect(assignment.submissionStatusNote).toBeUndefined();
  });

  it("reports not_submitted on a 404 - D2L's own way of saying nothing was turned in", async () => {
    const apiClient = submissionClient(notFound());
    const [assignment] = await fetchCourseAssignments(apiClient as any, COURSE_ID);

    expect(assignment.submissionStatus).toBe("not_submitted");
    expect(assignment.submission).toBeNull();
    expect(assignment.submissionStatusNote).toBeUndefined();
  });

  it("reports unknown, not not_submitted, when the tenant denies the submission list with 403", async () => {
    const apiClient = submissionClient(forbidden());
    const [assignment] = await fetchCourseAssignments(apiClient as any, COURSE_ID);

    expect(assignment.submissionStatus).toBe("unknown");
    expect(assignment.submission).toBeNull();
    expect(assignment.submissionStatusNote).toMatch(/did not return this assignment's submission list/);
  });
});

/**
 * Some tenants refuse mysubmissions to the student who owns the submissions,
 * while the same student's feedback page in Brightspace still lists them with
 * a submission ID. The page is read with the signed-in session as a fallback;
 * anything short of a listed submission keeps the conservative "unknown".
 */
describe("fetchCourseAssignments submission fallback to the feedback page", () => {
  const FEEDBACK_PAGE = `/d2l/lms/dropbox/user/folder_user_view_feedback.d2l?db=55&grpid=0&ou=${COURSE_ID}`;

  async function readFeedback(page?: string | Error, groupId: number | null = null) {
    const getPage = vi.fn(async (path: string) => {
      if (page instanceof Error) throw page;
      return path === FEEDBACK_PAGE ? page ?? null : null;
    });
    const client = { ...submissionClient(forbidden(), groupId), getPage };
    const [assignment] = await fetchCourseAssignments(client as any, COURSE_ID);
    return assignment;
  }

  // Shaped like Purdue's real folder_user_view_feedback.d2l page (#282), with
  // the IDs, file names and dates replaced: a submitted-files grid whose rows
  // start with the numeric submission ID.
  const submissionRow = (id: number, file: string) =>
    `<tr><td class="d_gn d_gt"><label>${id}</label></td><td class="d_gt"><span class="di_s di_s_icon"><d2l-icon icon="tier1:email-read" role="img" class="di_i" alt="Read by user"></d2l-icon></span>` +
    `<span class="dfl"><a href="/d2l/common/viewFile.d2lfile/Database/fixture/${file}" title="${file}"><img src="/d2l/img/0/Framework.File.ImageGeneric.gif" width="16" height="16" alt="" /><span>${file}</span></a><span>&nbsp;(1.2 MB)</span></span>` +
    `<div class="dco d2l-htmlblock-assignments-comments"><div class="dco_c"><d2l-html-block html="" inline></d2l-html-block></div></div></td>` +
    `<td class="d_gn d_gt"><label>Oct 20, 2026 11:58 PM</label><br/></td></tr>`;
  const submittedGrid = (rows: string) =>
    `<table id="z_t" class="d2l-table d2l-grid d_gl" type="list" summary="Lists the files that were submitted to this submission folder">` +
    `<tr class="d_gh" header><th scope="col" class="d_hch d_gl">Submission ID</th><th scope="col" class="d_hch d_gl">Submission(s)</th>` +
    `<th scope="col" class="d_hch d_gl"><d2l-table-col-sort-button data-fieldname="date" desc>Date Submitted</d2l-table-col-sort-button></th></tr>${rows}</table>`;
  const submittedPage = `<html><head><title>Feedback for HW 1</title></head><body>${submittedGrid(submissionRow(12345678, "photo.jpg"))}</body></html>`;
  const emptyPage = "<html><head><title>Feedback for HW 1</title></head><body><h1>Feedback for HW 1</h1><p>No submissions made for this assignment</p></body></html>";

  const twoRows = submissionRow(12345678, "a.jpg") + submissionRow(12345679, "b.pdf");
  it.each([
    ["finds a submission on the real page layout, where Submission ID is only a column title",
      `<html><body>${submittedGrid(twoRows)}</body></html>`, "submitted"],
    ["does not count the grid's column titles alone as a submission",
      `<html><body>${submittedGrid("")}</body></html>`, "unknown"],
    ["reports submitted when the feedback page lists a submission ID", submittedPage, "submitted"],
    ["stays unknown when the feedback page lists no submission", emptyPage, "unknown"],
    ["stays unknown when no signed-in session can read the page", undefined, "unknown"],
    ["stays unknown when the page read fails", Object.assign(new Error("Server Error"), { status: 500 }), "unknown"],
  ] as const)("%s", async (_title, page, expected) => {
    expect((await readFeedback(page)).submissionStatus).toBe(expected);
  });

  it("says the submitted state came from the feedback page", async () => {
    expect((await readFeedback(submittedPage)).submissionSource).toBe("feedbackPage");
  });

  it("does not read the individual feedback page for a group assignment", async () => {
    expect((await readFeedback(submittedPage, 7)).submissionStatus).toBe("unknown");
  });
});

describe("fetchCourseAssignments attemptStatus", () => {
  it("marks attempts unknown, not zero, when the tenant denies the attempts endpoint with 403", async () => {
    const { quizzes: [quiz] } = await listed([limited(1)], forbidden());
    expect(quiz.attemptStatus).toBe("unknown");
    expect(quiz.attemptsUsed).toBeNull();
    expect(quiz.attemptStatusNote).toMatch(/did not provide this quiz's attempt data/);
  });

  it("marks attempts known once the endpoint answers, even with zero completed attempts", async () => {
    const { quizzes: [quiz] } = await listed([activeQuiz(1)]);
    expect(quiz.attemptStatus).toBe("known");
    expect(quiz.attemptsUsed).toBe(0);
    expect(quiz.attemptStatusNote).toBeUndefined();
  });
});

/**
 * dueIn is additive: a relative-time rendering of dueDate so a caller doesn't
 * have to do its own date math. It rides next to dueDate wherever that field
 * already appears, and is null wherever dueDate is null (gradeOnly rows).
 */
async function courseRow(overrides: Record<string, unknown>, baseUrl?: string) {
  const { assignments } = await readCourse({
    "/dropbox/folders/": [], "/quizzes/": { Objects: [] },
    "/grades/": [], "/content/toc": { Modules: [] }, ...overrides,
  }, baseUrl);
  return assignments[0];
}

describe("fetchCourseAssignments dueIn", () => {
  useCourseClock();

  it("adds a relative dueIn next to a dropbox folder's dueDate, leaving dueDate unchanged", async () => {
    const dueDate = "2026-09-05T12:00:00.000Z"; // 3 days out
    const assignment = await courseRow({ "/dropbox/folders/": [folder({ DueDate: dueDate })] }, BASE);
    expect(assignment.dueDate).toBe(dueDate);
    expect(assignment.dueIn).toBe("in 3 days");
  });

  it("adds a relative dueIn next to a quiz's dueDate, leaving dueDate unchanged", async () => {
    const dueDate = "2026-09-01T12:00:00.000Z"; // 1 day in the past
    const { quizzes: [quiz] } = await listed([activeQuiz(66, { Name: "Quiz 1", DueDate: dueDate })]);
    expect(quiz.dueDate).toBe(dueDate);
    expect(quiz.dueIn).toBe("yesterday");
  });

  it("keeps dueIn null for a gradeOnly row, same as its always-null dueDate", async () => {
    const row = await courseRow({
      "/grades/": [{ Id: 9, Name: "Proctored Exam", GradeObjectTypeId: 1, AssociatedTool: null }],
    }, BASE);
    expect(row.type).toBe("gradeOnly");
    expect(row.dueDate).toBeNull();
    expect(row.dueIn).toBeNull();
  });
});

/**
 * Adapted from LunaParker/brightspace-mcp-server (MIT): a dropbox folder can
 * carry instructor-provided URL links (D2L's `LinkAttachments`) alongside its
 * file attachments. Surfaced as an additive `linkAttachments: [{ name, url }]`
 * array; omitted entirely (not an empty array) when the folder has none, so
 * the existing assignment shape is untouched for every folder that doesn't
 * use this D2L feature.
 */
describe("fetchCourseAssignments link attachments", () => {
  const withLinks = (extra: object) => courseRow({ "/dropbox/folders/": [folder(extra)] });

  it.each([
    ["maps two link attachments to name/url", [
      { LinkId: 1, Title: "Project spec", Href: "https://example.com/spec.pdf" },
      { LinkId: 2, Title: "Starter repo", Href: "https://example.com/repo" },
    ]],
    ["prefers LinkName over Title, D2L's documented field for the link's display text", [
      { LinkId: 1, LinkName: "Project spec", Title: "Ignored title", Href: "https://example.com/spec.pdf" },
      { LinkId: 2, LinkName: "Starter repo", Href: "https://example.com/repo" },
    ]],
  ])("%s", async (_title, LinkAttachments) => {
    const assignment = await withLinks({ LinkAttachments });
    expect(assignment.linkAttachments).toEqual([
      { name: "Project spec", url: "https://example.com/spec.pdf" },
      { name: "Starter repo", url: "https://example.com/repo" },
    ]);
  });

  it("omits linkAttachments entirely for a folder with none", async () => {
    expect(await withLinks({})).not.toHaveProperty("linkAttachments");
  });

  it("drops a link entry with no Href rather than emitting a null url", async () => {
    const assignment = await withLinks({ LinkAttachments: [{ LinkId: 1, Title: "Broken link" }] });
    expect(assignment).not.toHaveProperty("linkAttachments");
  });
});

describe("get_assignments includeHtml (#809)", () => {
  const hwHtml = '<p style="color: #ff575a;">Submit H<sub>2</sub>O report via <a href="https://x.test/sub?d2lSessionVal=SECRET&amp;id=1">portal</a>.</p>';
  const quizHtml = '<p style="background: yellow;">Solve <math><msub><mi>x</mi><mn>0</mn></msub><mo>=</mo><mfrac><mn>1</mn><msup><mn>2</mn><mn>3</mn></msup></mfrac></math></p>';
  const fbHtml = '<p style="color: green;">Great work on x<sup>2</sup>! <a href="https://x.test/rubric?d2lSecureSessionVal=SECRET2">Rubric</a></p>';

  const makeAssignments = courseTool(registerGetAssignments);
  function setup() {
    return makeAssignments((path) => {
      if (path.includes("/enrollments/myenrollments/")) return enrollments(COURSE_A);
      if (path.endsWith("/dropbox/folders/")) {
        return [
          folder({ Id: 55, Name: "HW 1", CustomInstructions: { Text: "Submit", Html: hwHtml } }),
          folder({ Id: 56, Name: "HW 2", CustomInstructions: null }),
        ];
      }
      if (path.endsWith("/dropbox/folders/55/submissions/mysubmissions/")) return [];
      if (path.endsWith("/dropbox/folders/56/submissions/mysubmissions/")) return [];
      if (path.endsWith("/dropbox/folders/55/feedback/myFeedback/")) {
        return { Score: 10, Feedback: { Text: "Great work", Html: fbHtml }, RubricAssessments: [], IsGraded: true };
      }
      if (path.endsWith("/dropbox/folders/56/feedback/myFeedback/")) return null;
      if (path.endsWith("/quizzes/")) {
        return {
          Objects: [
            activeQuiz(66, { Description: { Text: { Text: "Solve", Html: quizHtml } } }),
            activeQuiz(67, { Description: null }),
          ],
        };
      }
      if (path.includes("/attempts/")) return [];
      if (path.endsWith("/grades/")) return [];
      if (path.includes("/content/toc")) return { Modules: [] };
      return [];
    });
  }

  it("omits instructionsHtml and feedbackHtml by default", async () => {
    const { call } = setup();
    const res = body(await call({ courseId: COURSE_ID }));
    const hw = res.assignments.find((a: any) => a.id === 55);
    const quiz = res.assignments.find((a: any) => a.id === 66);

    expect(hw).not.toHaveProperty("instructionsHtml");
    expect(hw.feedback).not.toHaveProperty("feedbackHtml");
    expect(quiz).not.toHaveProperty("instructionsHtml");
    expect(hw.instructions).toContain("H<sub>2</sub>O");
    expect(quiz.instructions).toContain("<math><msub><mi>x</mi><mn>0</mn></msub>");
  });

  it("adds session-cleaned instructionsHtml and feedbackHtml when includeHtml is true", async () => {
    const { call } = setup();
    const res = body(await call({ courseId: COURSE_ID, includeHtml: true }));
    const hw = res.assignments.find((a: any) => a.id === 55);
    const hwEmpty = res.assignments.find((a: any) => a.id === 56);
    const quiz = res.assignments.find((a: any) => a.id === 66);
    const quizEmpty = res.assignments.find((a: any) => a.id === 67);

    expect(hw.instructionsHtml).toBe(
      '<p style="color: #ff575a;">Submit H<sub>2</sub>O report via <a href="https://x.test/sub?id=1">portal</a>.</p>'
    );
    expect(hw.instructionsHtml).not.toContain("SECRET");
    expect(hw.feedback.feedbackHtml).toBe(
      '<p style="color: green;">Great work on x<sup>2</sup>! <a href="https://x.test/rubric">Rubric</a></p>'
    );
    expect(hw.feedback.feedbackHtml).not.toContain("SECRET2");
    expect(quiz.instructionsHtml).toBe(quizHtml);
    expect(hwEmpty).not.toHaveProperty("instructionsHtml");
    expect(quizEmpty).not.toHaveProperty("instructionsHtml");

    // All-courses call forwards includeHtml too
    const allRes = body(await call({ includeHtml: true }));
    const allHw = allRes.courses[0].assignments.find((a: any) => a.id === 55);
    expect(allHw.instructionsHtml).toBe(hw.instructionsHtml);
  });
});
