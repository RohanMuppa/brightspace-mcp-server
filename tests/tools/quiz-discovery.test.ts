import { describe, it, expect, vi, afterEach } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { registerGetAssignments } from "../../src/tools/get-assignments.js";
import {
  BASE, COURSE_A, enrollments, forbidden, notFound, body, courseTool,
} from "./course-tool-fixtures.js";

/**
 * Quiz discovery.
 *
 * Two outside reports showed get_assignments omitting quizzes even though every
 * request succeeded: a quiz visible in get_course_content (with its access
 * window) and a quiz in the gradebook were both missing. The causes covered
 * here, each with D2L-shaped payloads:
 *
 *  - /content/toc hides date-restricted modules and topics (a quiz whose access
 *    window has closed or not opened) unless ignoreDateRestrictions=true.
 *  - a quiz row that omits IsActive was treated as inactive.
 *  - a quiz topic whose ToolItemId is null was dropped, though its Url or its
 *    title still identifies it.
 *  - a topic marked IsExempt (exempt from grading) was dropped, though the quiz
 *    can still be taken.
 *  - a gradebook column linked to a quiz the list omits was only a bare row.
 */

const LE = `/d2l/api/le/1.0/${COURSE_A.Id}`;
const badRequest = () => Object.assign(new Error("Bad Request"), { status: 400 });
const serverError = () => Object.assign(new Error("Server Error"), { status: 500 });

const TOC_ALL_DATES = `${LE}/content/toc?ignoreDateRestrictions=true&ignoreModuleDateRestrictions=true`;
const GRADES = `${LE}/grades/`;
const QUIZ_2 = `${LE}/quizzes/1408550`;
const QUIZ_3 = `${LE}/quizzes/1408600`;
const TOC_PLAIN = `${LE}/content/toc`;

/** Exact-path responses; a value that is a function is called, and may throw. */
type Routes = Record<string, unknown>;
const setup = courseTool(registerGetAssignments);
const typesOf = (result: any) => result.assignments.map((a: any) => [a.type, a.name]);

function setupTool(overrides: Routes = {}) {
  const routes: Routes = {
    [`${LE}/dropbox/folders/`]: [],
    [`${LE}/quizzes/`]: { Objects: [] },
    [GRADES]: [],
    [TOC_ALL_DATES]: tocOf(),
    ...overrides,
  };
  const { call, requested } = setup((path) => {
    if (path.includes("/enrollments/")) {
      return { ...enrollments(COURSE_A), PagingInfo: { HasMoreItems: false } };
    }
    if (!(path in routes)) throw notFound();
    const route = routes[path];
    return typeof route === "function" ? route() : route;
  });
  return { call: (args: object = { courseId: COURSE_A.Id }) => call(args).then(body), requested };
}

async function discover(routes?: Routes) {
  const { call, requested } = setupTool(routes);
  const result = await call();
  const quizzes = result.assignments.filter((a: any) => a.type === "quiz");
  return { result, quizzes, requested };
}

/** A quiz topic as /content/toc sends it (ContentTableOfContents Topic). */
const quizTopic = (over: Record<string, unknown> = {}) => ({
  TopicId: 5001,
  Identifier: "5001",
  TypeIdentifier: "Quiz",
  Title: "Quiz 3",
  Url: `/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${COURSE_A.Id}&type=quiz&rcode=ABC-1408600`,
  ActivityId: null,
  ToolId: 2000,
  ToolItemId: 1408600,
  ActivityType: 4,
  IsHidden: false,
  IsLocked: false,
  IsBroken: false,
  IsExempt: false,
  StartDateTime: "2026-09-01T04:00:00.000Z",
  EndDateTime: "2026-09-08T03:59:00.000Z",
  ...over,
});

const tocOf = (...topics: unknown[]) => ({
  Modules: [{ ModuleId: 1, Title: "Unit 1", Modules: [], Topics: topics }],
});

const quiz7 = () => ({ QuizId: 7, Name: "Quiz 7", IsActive: true });
const quiz2 = () => ({ QuizId: 1408550, Name: "Quiz 2", IsActive: true, GradeItemId: 900 });
const quiz3 = () => ({ QuizId: 1408600, Name: "Quiz 3", IsActive: true });
const quizList = (...Objects: unknown[]) => ({ [`${LE}/quizzes/`]: { Objects } });
const contentQuiz = (topic: Record<string, unknown> = {}, details: object = {}) => ({
  [TOC_ALL_DATES]: tocOf(quizTopic(topic)), [QUIZ_3]: { ...quiz3(), ...details },
});
const gradebookQuiz = () => ({ [GRADES]: [gcol()], [QUIZ_2]: quiz2() });

const plainUrl = `/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${COURSE_A.Id}&rcode=ABC`;

/** A topic that names no quiz id anywhere (D2L sometimes sends it so). */
const idlessTopic = (over: Record<string, unknown> = {}) =>
  quizTopic({ ToolId: null, ToolItemId: null, ...over });

/**
 * A gradebook column as D2L documents it: GradeType is a string and there is no
 * GradeObjectTypeId (GradeObject block, grade.html).
 */
const gcol = (over: Record<string, unknown> = {}) => ({
  Id: 900,
  Name: "Quiz 2",
  GradeType: "Numeric",
  AssociatedTool: { ToolId: 2000, ToolItemId: 1408550 },
  ...over,
});

describe("get_assignments quiz discovery: date-restricted content", () => {
  it("asks the table of contents to include date-restricted items", async () => {
    const { requested } = await discover();
    expect(requested).toContain(TOC_ALL_DATES);
  });

  it("lists a quiz whose access window closed, which the default table of contents hides", async () => {
    const { result, quizzes } = await discover({
      ...quizList({ QuizId: 1, Name: "Quiz 1", IsActive: true }),
      [TOC_PLAIN]: tocOf(),
      [TOC_ALL_DATES]: tocOf(quizTopic()),
      [QUIZ_3]: {
        ...quiz3(),
        StartDate: "2026-09-01T04:00:00.000Z",
        EndDate: "2026-09-08T03:59:00.000Z",
        DueDate: "2026-09-08T03:59:00.000Z",
      },
    });
    expect(quizzes.map((q: any) => q.name)).toEqual(["Quiz 1", "Quiz 3"]);
    expect(result.quizCoverage).toBe("complete");
  });

  it("recovers a quiz from a module nested inside another module", async () => {
    const { quizzes } = await discover({
      [TOC_ALL_DATES]: {
        Modules: [{
          ModuleId: 1,
          Title: "Unit 1",
          Topics: [],
          Modules: [{ ModuleId: 2, Title: "Week 2", Topics: [], Modules: [{ ModuleId: 3, Title: "Exams", Topics: [quizTopic()] }] }],
        }],
      },
      [QUIZ_3]: quiz3(),
    });
    expect(quizzes.map((q: any) => q.id)).toEqual([1408600]);
  });

  it("falls back to the default table of contents and says date-hidden quizzes may be missing", async () => {
    const { result, quizzes } = await discover({
      [TOC_ALL_DATES]: () => { throw badRequest(); },
      [TOC_PLAIN]: tocOf(quizTopic()),
      [QUIZ_3]: quiz3(),
    });
    expect(quizzes.map((q: any) => q.name)).toEqual(["Quiz 3"]);
    expect(result.quizCoverage).toBe("incomplete");
    expect(result.quizCoverageNote).toMatch(/date/i);
  });

  it("marks a quiz found only in date-restricted content with its source and window", async () => {
    const { quizzes } = await discover({
      [TOC_ALL_DATES]: tocOf(quizTopic()),
      [QUIZ_3]: () => { throw forbidden(); },
      [`${LE}/content/topics/5001`]: quizTopic(),
    });
    const [quiz] = quizzes;

    expect(quiz).toMatchObject({
      id: 1408600, name: "Quiz 3", source: "courseContent",
      startDate: "2026-09-01T04:00:00.000Z",
      endDate: "2026-09-08T03:59:00.000Z",
      attemptStatus: "unknown",
    });
  });
});

describe("get_assignments quiz discovery: the quiz list", () => {
  it("keeps a listed quiz whose row omits IsActive", async () => {
    const { quizzes } = await discover(quizList({ QuizId: 7, Name: "Quiz 7" }));
    expect(quizzes.map((q: any) => q.name)).toEqual(["Quiz 7"]);
  });

  it("still skips a quiz the instructor marked inactive", async () => {
    const { quizzes } = await discover(quizList({ QuizId: 7, Name: "Quiz 7", IsActive: false }));
    expect(quizzes).toEqual([]);
  });

  it("does not drop a quiz because its window has closed", async () => {
    const { quizzes } = await discover(quizList({
      QuizId: 8, Name: "Quiz 8", IsActive: true,
      StartDate: "2020-01-01T00:00:00.000Z", EndDate: "2020-01-08T00:00:00.000Z",
    }));
    expect(quizzes.map((q: any) => q.name)).toEqual(["Quiz 8"]);
  });

  it("labels a listed quiz with its source", async () => {
    const { quizzes } = await discover(quizList(quiz7()));
    expect(quizzes[0].source).toBe("quizList");
  });
});

describe("get_assignments quiz discovery: content topic shapes", () => {
  it("reads the quiz id from the topic's quiz_summary Url when ToolItemId is null", async () => {
    const { quizzes, requested } = await discover({
      [TOC_ALL_DATES]: tocOf(quizTopic({
        ToolId: null,
        ToolItemId: null,
        TypeIdentifier: "Link",
        ActivityType: 2,
        Url: `/d2l/lms/quizzing/user/quiz_summary.d2l?qi=1408700&ou=${COURSE_A.Id}`,
      })),
      [`${LE}/quizzes/1408700`]: { QuizId: 1408700, Name: "Quiz 4", IsActive: true },
    });
    expect(quizzes.map((q: any) => q.id)).toEqual([1408700]);
    expect(requested).toContain(`${LE}/quizzes/1408700`);
  });

  it("lists a quiz topic with no resolvable id as a content entry instead of dropping it", async () => {
    const { quizzes } = await discover({ [TOC_ALL_DATES]: tocOf(idlessTopic()) });
    expect(quizzes).toHaveLength(1);
    expect(quizzes[0]).toMatchObject({
      type: "quiz",
      id: null,
      topicId: 5001,
      name: "Quiz 3",
      source: "courseContent",
      endDate: "2026-09-08T03:59:00.000Z",
      attemptStatus: "unknown",
      url: `${BASE}/d2l/le/content/${COURSE_A.Id}/viewContent/5001/View`,
    });
  });

  it("does not repeat a listed quiz when its content topic has no id but the same title", async () => {
    const { quizzes } = await discover({
      ...quizList({ QuizId: 9, Name: "Quiz 3", IsActive: true }),
      [TOC_ALL_DATES]: tocOf(idlessTopic({ Title: "  quiz   3 " })),
    });
    expect(quizzes.map((q: any) => q.id)).toEqual([9]);
  });

  it("lists a quiz topic exempt from grading, which can still be taken", async () => {
    const { quizzes } = await discover(contentQuiz({ IsExempt: true }, { Name: "Practice Quiz" }));
    expect(quizzes.map((q: any) => q.name)).toEqual(["Practice Quiz"]);
  });

  it("still skips a hidden quiz topic and a broken one", async () => {
    const { quizzes } = await discover({
      [TOC_ALL_DATES]: tocOf(quizTopic({ IsHidden: true }), quizTopic({ TopicId: 5002, ToolItemId: 1408601, IsBroken: true })),
    });
    expect(quizzes).toEqual([]);
  });
});

describe("get_assignments quiz discovery: gradebook columns", () => {
  const column = (over: Record<string, unknown> = {}) => ({
    Id: 900,
    Name: "Quiz 2",
    GradeObjectTypeId: 1,
    AssociatedTool: { ToolId: 2000, ToolItemId: 1408550 },
    ...over,
  });

  it("turns a gradebook column linked to an unlisted quiz into a full quiz entry", async () => {
    const { result, quizzes } = await discover({
      [GRADES]: [column()],
      [QUIZ_2]: {
        ...quiz2(),
        EndDate: "2026-09-20T03:59:00.000Z",
      },
    });
    expect(typesOf(result)).toEqual([["quiz", "Quiz 2"]]);
    expect(quizzes[0]).toMatchObject({
      id: 1408550,
      source: "gradebook",
      endDate: "2026-09-20T03:59:00.000Z",
      url: `${BASE}/d2l/lms/quizzing/user/quiz_summary.d2l?qi=1408550&ou=${COURSE_A.Id}`,
    });
  });

  it.each([
    ["does not attach a readable quiz that belongs to a different grade item",
      { QuizId: 1408550, Name: "Unrelated", IsActive: true, GradeItemId: 12345 }],
    ["keeps the bare gradebook row when the quiz cannot be read", () => { throw forbidden(); }],
  ])("%s", async (_title, response) => {
    const { result } = await discover({ [GRADES]: [column()], [QUIZ_2]: response });
    expect(typesOf(result)).toEqual([["gradeOnly", "Quiz 2"]]);
  });

  const homework = (Id: number, Name: string, ToolItemId: number) =>
    column({ Id, Name, AssociatedTool: { ToolId: 1000, ToolItemId } });
  const hw1 = homework(901, "HW 1", 55);
  it.each([
    ["does not probe quiz routes for a column linked to a dropbox folder", [hw1], 55],
    ["does not probe columns whose tool is one already seen on a dropbox folder", [hw1, homework(902, "HW 2", 56)], 56],
  ])("%s", async (_title, columns, id) => {
    const { requested } = await discover({
      [`${LE}/dropbox/folders/`]: [{ Id: 55, Name: "HW 1", DueDate: null, IsHidden: false, GroupTypeId: null }],
      [GRADES]: columns,
    });
    expect(requested.filter((p) => p.includes(`/quizzes/${id}`))).toEqual([]);
  });

  it("does not turn calculated columns into quizzes", async () => {
    const { result, requested } = await discover({ [GRADES]: [column({ GradeObjectTypeId: 5 })] });
    expect(result.assignments).toEqual([]);
    expect(requested.filter((p) => p.includes("/quizzes/1408550"))).toEqual([]);
  });

  it("uses a non-blank GradeType before a contradictory numeric fallback", async () => {
    const linked = { ToolId: 2000, ToolItemId: 7777 };
    const { result, requested } = await discover({
      [GRADES]: [
        { Id: 901, Name: "Calculated", GradeType: "Calculated", GradeObjectTypeId: 1, AssociatedTool: linked },
        { Id: 902, Name: "Formula", GradeType: "Formula", GradeObjectTypeId: 2, AssociatedTool: null },
        { Id: 903, Name: "Category", GradeType: "Category", GradeObjectTypeId: 3, AssociatedTool: null },
        { Id: 904, Name: "Future type", GradeType: "Unrecognised", GradeObjectTypeId: 4, AssociatedTool: null },
        { Id: 905, Name: "Explicit numeric", GradeType: "nUmErIc", GradeObjectTypeId: 9, AssociatedTool: null },
        { Id: 906, Name: "Legacy fallback", GradeObjectTypeId: 2, AssociatedTool: null },
        { Id: 907, Name: "Blank fallback", GradeType: " ", GradeObjectTypeId: 3, AssociatedTool: null },
      ],
    });
    expect(result.assignments.map((item: any) => item.id).join(",")).toBe("905,906,907");
    expect(result.assignments.every((item: any) => item.type === "gradeOnly")).toBe(true);
    expect(requested).toEqual([`${LE}/dropbox/folders/`, `${LE}/quizzes/`, GRADES, TOC_ALL_DATES]);
    expect(result.quizCoverage).toBe("complete");
  });

  it("does not repeat a gradebook-linked quiz the content already recovered", async () => {
    const { result } = await discover({
      [GRADES]: [column({ AssociatedTool: { ToolId: 2000, ToolItemId: 1408600 } })],
      [TOC_ALL_DATES]: tocOf(quizTopic()),
      [QUIZ_3]: { QuizId: 1408600, Name: "Quiz 3", IsActive: true, GradeItemId: 900 },
    });
    expect(result.assignments.map((a: any) => [a.type, a.id])).toEqual([["quiz", 1408600]]);
  });
});

describe("get_assignments quiz discovery: how quiz topics are recognized", () => {
  it.each([
    ["TypeIdentifier alone", { TypeIdentifier: "Quiz", ActivityType: 0, Url: plainUrl }],
    ["ActivityType 4 alone", { TypeIdentifier: "Link", ActivityType: 4, Url: plainUrl }],
    ["quickLink type=quiz alone", { TypeIdentifier: "Link", ActivityType: 2, Url: `${plainUrl}&type=quiz` }],
    [
      "entity-encoded &amp;type=quiz alone",
      { TypeIdentifier: "Link", ActivityType: 2, Url: `/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${COURSE_A.Id}&amp;type=quiz&amp;rcode=ABC` },
    ],
    [
      "quiz_* Url alone (ToolItemId set)",
      { TypeIdentifier: "Link", ActivityType: 2, Url: `/d2l/lms/quizzing/user/quiz_summary.d2l?qi=1408600&ou=${COURSE_A.Id}` },
    ],
  ])("recognizes a quiz topic by %s", async (_label, over) => {
    const { quizzes } = await discover(contentQuiz(over));
    expect(quizzes.map((q: any) => q.id)).toEqual([1408600]);
  });

  it("does not take an ordinary link topic for a quiz", async () => {
    const { quizzes } = await discover(contentQuiz({ TypeIdentifier: "Link", ActivityType: 2, Url: plainUrl }));
    expect(quizzes).toEqual([]);
  });

  it("reads the quiz id from ActivityId when ToolItemId and the Url carry none", async () => {
    const { quizzes } = await discover(contentQuiz({ ToolItemId: null, ActivityId: "1408600", Url: `${plainUrl}&type=quiz` }));
    expect(quizzes.map((q: any) => q.id)).toEqual([1408600]);
  });

  it("labels a content quiz fetched by id with source courseContent", async () => {
    const { quizzes } = await discover(contentQuiz());
    expect(quizzes[0].source).toBe("courseContent");
  });

  it("lists a quiz once when two modules link to it", async () => {
    const { quizzes } = await discover({
      [TOC_ALL_DATES]: { Modules: [
        { ModuleId: 1, Title: "A", Modules: [], Topics: [quizTopic()] },
        { ModuleId: 2, Title: "B", Modules: [], Topics: [quizTopic({ TopicId: 5099 })] },
      ] },
      [QUIZ_3]: quiz3(),
    });
    expect(quizzes.map((q: any) => q.id)).toEqual([1408600]);
  });

  it("returns only the documented keys per course when listing every course", async () => {
    const { call } = setupTool();

    const { courses } = await call({});

    expect(Object.keys(courses[0]).sort()).toEqual(["assignments", "courseId", "courseName", "quizCoverage"]);
  });
});

describe("get_assignments quiz discovery: id-less content quizzes", () => {
  it("lists two different id-less quiz topics separately", async () => {
    const { quizzes } = await discover({
      [TOC_ALL_DATES]: tocOf(
        idlessTopic({ TopicId: 5001, Title: "Quiz A", Url: `${plainUrl}&type=quiz&a=1` }),
        idlessTopic({ TopicId: 5002, Title: "Quiz B", Url: `${plainUrl}&type=quiz&a=2` })
      ),
    });
    expect(quizzes.map((q: any) => [q.topicId, q.name]))
      .toEqual([[5001, "Quiz A"], [5002, "Quiz B"]]);
  });

  it("lists an id-less quiz linked from two modules once", async () => {
    const link = `${plainUrl}&type=quiz&rcode=SHARED`;
    const { quizzes } = await discover({
      [TOC_ALL_DATES]: { Modules: [
        { ModuleId: 1, Title: "Unit 1", Modules: [], Topics: [idlessTopic({ TopicId: 5001, Title: "Quiz 3", Url: link })] },
        { ModuleId: 2, Title: "Review", Modules: [], Topics: [idlessTopic({ TopicId: 5099, Title: " QUIZ  3 ", Url: link })] },
      ] },
    });
    expect(quizzes).toHaveLength(1);
  });

  it("keeps two id-less topics apart when only their titles match", async () => {
    const { quizzes } = await discover({
      [TOC_ALL_DATES]: tocOf(
        idlessTopic({ TopicId: 5001, Title: "Quiz", Url: `${plainUrl}&type=quiz&rcode=ONE` }),
        idlessTopic({ TopicId: 5002, Title: "Quiz", Url: `${plainUrl}&type=quiz&rcode=TWO` })
      ),
    });
    expect(quizzes.map((q: any) => q.topicId)).toEqual([5001, 5002]);
  });

  const adopted = () => ({ [GRADES]: [gcol()], [TOC_ALL_DATES]: tocOf(idlessTopic({ GradeItemId: 900 })) });

  it("adopts the quiz id of the gradebook column a topic's GradeItemId names, and lists the quiz once", async () => {
    const { result, requested } = await discover({
      ...adopted(),
      [QUIZ_2]: { QuizId: 1408550, Name: "Quiz 3", IsActive: true, GradeItemId: 900 },
    });
    expect(result.assignments.map((a: any) => [a.type, a.id, a.source])).toEqual([["quiz", 1408550, "courseContent"]]);
    expect(requested.filter((p) => p.endsWith("/quizzes/1408550"))).toHaveLength(1);
  });

  it("lists one row, not a duplicate gradeOnly row, when the adopted quiz cannot be read", async () => {
    const { result } = await discover({
      ...adopted(),
      [QUIZ_2]: () => { throw forbidden(); },
    });
    expect(result.assignments.map((a: any) => [a.type, a.id, a.name])).toEqual([["quiz", 1408550, "Quiz 3"]]);
    expect(result.assignments[0].detailsStatus).toBe("unavailable");
  });

  it("adds nothing when the adopted quiz id is already in the quiz list", async () => {
    const { result } = await discover({
      ...quizList({ QuizId: 1408550, Name: "Quiz 3", IsActive: true }),
      ...adopted(),
    });
    expect(result.assignments.map((a: any) => [a.type, a.id, a.source])).toEqual([["quiz", 1408550, "quizList"]]);
  });

  it("does not adopt a column that belongs to a different tool than the topic", async () => {
    const { quizzes } = await discover({
      [GRADES]: [gcol({ AssociatedTool: { ToolId: 3000, ToolItemId: 77 } })],
      [TOC_ALL_DATES]: tocOf(idlessTopic({ ToolId: 2000, GradeItemId: 900 })),
    });
    const [quiz] = quizzes;

    expect(quiz.id).toBeNull();
  });

  it("does not list a second row for a gradebook column named like an id-less content quiz", async () => {
    const { result, requested } = await discover({
      [GRADES]: [gcol({ Name: "  quiz   3" })],
      [TOC_ALL_DATES]: tocOf(idlessTopic()),
      [QUIZ_2]: { QuizId: 1408550, Name: "Quiz 3", IsActive: true, GradeItemId: 900 },
    });
    expect(result.assignments.map((a: any) => [a.type, a.id])).toEqual([["quiz", null]]);
    expect(requested.filter((p) => p.endsWith("/quizzes/1408550"))).toEqual([]);
  });

  it("still lists a gradebook column whose name matches no id-less content quiz", async () => {
    const { result } = await discover({
      [GRADES]: [gcol({ Name: "Midterm" })],
      [TOC_ALL_DATES]: tocOf(idlessTopic()),
    });
    expect(typesOf(result)).toEqual([["quiz", "Quiz 3"], ["gradeOnly", "Midterm"]]);
  });
});

describe("get_assignments quiz discovery: gradebook column types", () => {
  it("recognizes a student-scored column by the documented GradeType, with no GradeObjectTypeId", async () => {
    const { result } = await discover(gradebookQuiz());
    expect(result.assignments.map((a: any) => [a.type, a.id, a.source])).toEqual([["quiz", 1408550, "gradebook"]]);
  });

  it.each(["Numeric", "PassFail", "SelectBox", "Text"])(
    "lists a %s column as a gradeOnly row when nothing else covers it",
    async (GradeType) => {
      const { result } = await discover({
        [GRADES]: [gcol({ GradeType, AssociatedTool: null, Name: "Midterm" })],
      });
      expect(typesOf(result)).toEqual([["gradeOnly", "Midterm"]]);
    }
  );

  it.each(["Calculated", "Formula", "Category", "FinalCalculated"])(
    "ignores a %s column even when it carries a tool link",
    async (GradeType) => {
      const { result, requested } = await discover({ [GRADES]: [gcol({ GradeType })] });
      expect(result.assignments).toEqual([]);
      expect(requested.filter((p) => p.endsWith("/quizzes/1408550"))).toEqual([]);
    }
  );

  it("ignores a column that carries neither GradeType nor a student-scored GradeObjectTypeId", async () => {
    const { result } = await discover({ [GRADES]: [{ Id: 900, Name: "Mystery", AssociatedTool: null }] });
    expect(result.assignments).toEqual([]);
  });

  it("still accepts a column that carries only the numeric GradeObjectTypeId", async () => {
    const { result } = await discover({
      [GRADES]: [{ Id: 900, Name: "Midterm", GradeObjectTypeId: 1, AssociatedTool: null }],
    });
    expect(typesOf(result)).toEqual([["gradeOnly", "Midterm"]]);
  });
});

describe("get_assignments quiz discovery: gradebook probe volume", () => {
  const listedQuizOnTool2000 = quizList({ QuizId: 66, Name: "Quiz 1", IsActive: true });
  const known = gcol({ Id: 899, Name: "Quiz 1", AssociatedTool: { ToolId: 2000, ToolItemId: 66 } });
  const many = (count: number, tool: number) =>
    Array.from({ length: count }, (_, i) => gcol({ Id: 800 + i, Name: `Q${i}`, AssociatedTool: { ToolId: tool, ToolItemId: 3000 + i } }));
  const probesOf = (requested: string[]) => requested.filter((p) => /\/quizzes\/30\d\d$/.test(p));

  it("probes at most 20 columns when the quiz tool is known", async () => {
    const { requested } = await discover({
      ...listedQuizOnTool2000,
      [GRADES]: [known, ...many(25, 2000)],
    });
    expect(probesOf(requested)).toHaveLength(20);
  });

  it("probes at most 5 columns when no quiz tool is known", async () => {
    const { requested } = await discover({ [GRADES]: many(25, 2000) });
    expect(probesOf(requested)).toHaveLength(5);
  });

  it.each([
    ["probes a column of the quiz tool but not a column of a different tool once a quiz tool is known",
      listedQuizOnTool2000, [known]],
    ["learns the quiz tool from a content quiz topic's ToolId", contentQuiz(), []],
    ["learns the quiz tool from a content quiz topic even when the quiz list already has that quiz",
      { ...quizList(quiz3()), [TOC_ALL_DATES]: tocOf(quizTopic()) }, []],
  ] as const)("%s", async (_title, routes, columns) => {
    const { requested } = await discover({
      ...routes,
      [GRADES]: [
        ...columns,
        gcol({ Id: 901, Name: "Quiz 2", AssociatedTool: { ToolId: 2000, ToolItemId: 88 } }),
        gcol({ Id: 902, Name: "Discussion", AssociatedTool: { ToolId: 3000, ToolItemId: 77 } }),
      ],
    });
    expect(requested).toContain(`${LE}/quizzes/88`);
    expect(requested.filter((p) => p.endsWith("/quizzes/77"))).toEqual([]);
  });

  it("rejects a probed quiz whose own id differs from the column's tool item", async () => {
    const { result } = await discover({
      [GRADES]: [gcol()],
      [QUIZ_2]: { QuizId: 999, Name: "Other", IsActive: true, GradeItemId: 900 },
    });
    expect(result.assignments.map((a: any) => a.type)).toEqual(["gradeOnly"]);
  });

  it("still finds a gradebook-only quiz when content already recovered another quiz", async () => {
    const { quizzes } = await discover({
      ...contentQuiz(),
      ...gradebookQuiz(),
    });
    expect(quizzes.map((q: any) => q.source)).toEqual(["courseContent", "gradebook"]);
  });

  describe("negative cache", () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    const probesOf1408550 = (requested: string[]) => requested.filter((p) => p.endsWith("/quizzes/1408550"));
    const refusing = (error: () => Error) => ({
      [GRADES]: [gcol()],
      [QUIZ_2]: () => { throw error(); },
    });

    it.each([["404", notFound], ["403", forbidden]])(
      "does not probe a quiz again within ten minutes of a %s",
      async (_status, error) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const { call, requested } = setupTool(refusing(error));

        await call();
        vi.setSystemTime(Date.now() + 9 * 60_000);
        const second = await call();

        expect(probesOf1408550(requested)).toHaveLength(1);
        expect(second.assignments.map((a: any) => a.type)).toEqual(["gradeOnly"]);
      }
    );

    it("probes again once the ten minutes have passed", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { call, requested } = setupTool(refusing(forbidden));

      await call();
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await call();

      expect(probesOf1408550(requested)).toHaveLength(2);
    });

    it("does not remember a server error", async () => {
      const { call, requested } = setupTool(refusing(serverError));

      await call();
      await call();

      expect(probesOf1408550(requested)).toHaveLength(2);
    });

    it("does not remember a refusal across separate clients", async () => {
      const first = setupTool(refusing(forbidden));
      await first.call();
      const { quizzes } = await discover({
        [GRADES]: [gcol()],
        [QUIZ_2]: quiz2(),
      });

      expect(quizzes).toHaveLength(1);
    });
  });
});

describe("get_assignments quiz discovery: the content table of contents fallback", () => {
  const withDatedTocFailing = (error: () => Error) => ({
    [TOC_ALL_DATES]: () => { throw error(); },
    [TOC_PLAIN]: tocOf(quizTopic()),
    [QUIZ_3]: quiz3(),
  });

  it.each([["400", badRequest], ["403", forbidden], ["404", notFound]])(
    "falls back to the plain table of contents on a %s and marks coverage incomplete",
    async (_status, error) => {
      const { result, quizzes, requested } = await discover(withDatedTocFailing(error));
      expect(requested).toContain(TOC_PLAIN);
      expect(quizzes.map((q: any) => q.name)).toEqual(["Quiz 3"]);
      expect(result.quizCoverage).toBe("incomplete");
    }
  );

  it.each([
    ["429", () => Object.assign(new Error("Too Many Requests"), { status: 429 })],
    ["500", serverError],
    ["502", () => Object.assign(new Error("Bad Gateway"), { status: 502 })],
    ["a network failure", () => new Error("fetch failed")],
    ["a timeout", () => Object.assign(new Error("timed out"), { name: "TimeoutError" })],
  ])("does not ask for the plain table of contents after %s", async (_what, error) => {
    const { result, requested } = await discover(withDatedTocFailing(error));
    expect(requested).not.toContain(TOC_PLAIN);
    expect(result.quizCoverage).toBe("incomplete");
    expect(result.quizCoverageNote).toMatch(/^Brightspace did not return the course content \(/);
  });

  it("reports sign-in pending, not a plain-TOC fallback, when the date-inclusive TOC says 401", async () => {
    const { result, requested } = await discover({
      [TOC_ALL_DATES]: () => { throw new ApiError(401, TOC_ALL_DATES, "expired"); },
      [TOC_PLAIN]: tocOf(),
    });
    expect(result.authPending).toBe(true);
    expect(requested).not.toContain(TOC_PLAIN);
  });

  it.each([
    ["gradebook probe", { [GRADES]: [gcol()] }, QUIZ_2],
    ["content quiz read", { [TOC_ALL_DATES]: tocOf(quizTopic()) }, QUIZ_3],
  ] as const)("reports sign-in pending when a %s says 401", async (_source, routes, path) => {
    const { result } = await discover({ ...routes, [path]: () => { throw new ApiError(401, "x", "expired"); } });
    expect(result.authPending).toBe(true);
  });
});

describe("get_assignments quiz discovery: what a row says about itself", () => {
  const NOW = new Date("2026-10-13T12:00:00.000Z");
  afterEach(() => {
    vi.useRealTimers();
  });

  async function listed(over: Record<string, unknown>) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { quizzes } = await discover(quizList({ QuizId: 7, Name: "Quiz 7", IsActive: true, ...over }));
    return quizzes[0];
  }

  const oct = (day: string) => `2026-10-${day}T00:00:00.000Z`;
  it.each([
    { label: "whose start date is ahead", dates: { StartDate: oct("20"), EndDate: oct("27") }, expected: "notYetOpen" },
    { label: "inside its window", dates: { StartDate: oct("10"), EndDate: oct("20") }, expected: "open" },
    { label: "past its end date", dates: { StartDate: oct("01"), EndDate: oct("05") }, expected: "closed" },
    { label: "with only an end date in the past", dates: { EndDate: oct("05") }, expected: "closed" },
    { label: "with only a start date in the past", dates: { StartDate: oct("05") }, expected: "open" },
  ])("marks a quiz $label as $expected", async ({ dates, expected }) => {
    expect((await listed(dates)).availability).toBe(expected);
  });

  it.each([
    ["the quiz has no start or end date", { DueDate: oct("05") }],
    ["the dates cannot be parsed", { StartDate: "soon", EndDate: "later" }],
  ] as const)("omits availability when %s", async (_reason, dates) => {
    expect(await listed(dates)).not.toHaveProperty("availability");
  });

  it("marks a quiz built from content metadata only as details unavailable, with a note", async () => {
    const { quizzes } = await discover({
      [TOC_ALL_DATES]: tocOf(quizTopic()),
      [QUIZ_3]: () => { throw forbidden(); },
    });
    const [quiz] = quizzes;

    expect(quiz.detailsStatus).toBe("unavailable");
    expect(quiz.detailsStatusNote).toMatch(/^Brightspace showed this quiz in the course content but would not return its details to you;/);
    expect(quiz.detailsStatusNote).toMatch(/Open the link to check\.$/);
  });

  it("marks an id-less content quiz as details unavailable", async () => {
    const { quizzes } = await discover({ [TOC_ALL_DATES]: tocOf(idlessTopic()) });
    expect(quizzes[0].detailsStatus).toBe("unavailable");
  });

  it("does not emit detailsStatus on a listed quiz or a content quiz that was read", async () => {
    const { quizzes } = await discover({ ...quizList(quiz7()), ...contentQuiz() });
    expect(quizzes).toHaveLength(2);
    for (const quiz of quizzes) {
      expect(quiz).not.toHaveProperty("detailsStatus");
      expect(quiz).not.toHaveProperty("detailsStatusNote");
    }
  });

  it("flags a quiz topic exempt from the activity as exempt, and still lists it", async () => {
    const { quizzes } = await discover(contentQuiz({ IsExempt: true }, { Name: "Practice Quiz" }));
    expect(quizzes[0]).toMatchObject({ name: "Practice Quiz", exempt: true });
  });

  it("flags an exempt topic that fell back to content metadata", async () => {
    const { quizzes } = await discover({ [TOC_ALL_DATES]: tocOf(idlessTopic({ IsExempt: true })) });
    expect(quizzes[0].exempt).toBe(true);
  });

  it("does not emit exempt on an ordinary quiz", async () => {
    const { quizzes } = await discover(contentQuiz());
    expect(quizzes[0]).not.toHaveProperty("exempt");
  });
});

describe("get_assignments quiz discovery: attempts for quizzes the list did not return", () => {
  it("reads a 404 from a listed quiz's attempts as zero attempts", async () => {
    const { quizzes } = await discover(quizList(quiz7()));
    expect(quizzes[0]).toMatchObject({ attemptStatus: "known", attemptsUsed: 0 });
  });

  it("reads a 404 from a content-found quiz's attempts as unknown", async () => {
    const { quizzes } = await discover(contentQuiz());
    expect(quizzes[0]).toMatchObject({
      attemptStatus: "unknown",
      attemptsUsed: null,
      attemptsAvailable: false,
    });
  });

  it("reads a 404 from a gradebook-found quiz's attempts as unknown", async () => {
    const { quizzes } = await discover(gradebookQuiz());
    expect(quizzes[0].attemptStatus).toBe("unknown");
  });

  it("keeps real attempts for a content-found quiz when the attempts route answers", async () => {
    const { quizzes } = await discover({
      ...contentQuiz(),
      [`${LE}/quizzes/1408600/attempts/`]: [{ AttemptId: 1, AttemptNumber: 1, Score: 8, IsCompleted: true, CompletedDate: null }],
    });
    expect(quizzes[0]).toMatchObject({
      attemptStatus: "known",
      attemptsUsed: 1,
      bestScore: 8,
    });
  });
});

describe("get_assignments quiz discovery: items that are deliberately not shown", () => {

  it("lists no gradeOnly row for the column of a listed quiz the instructor marked inactive", async () => {
    const { result, requested } = await discover({
      ...quizList({ QuizId: 66, Name: "Retired Quiz", IsActive: false }),
      [GRADES]: [gcol({ Id: 899, Name: "Retired Quiz", AssociatedTool: { ToolId: 2000, ToolItemId: 66 } })],
    });
    expect(result.assignments).toEqual([]);
    expect(requested.filter((p) => p.includes("/quizzes/66"))).toEqual([]);
  });

  it("lists no gradeOnly row for an inactive quiz that content recovery found", async () => {
    const { result } = await discover({
      [TOC_ALL_DATES]: tocOf(quizTopic()),
      [QUIZ_3]: { QuizId: 1408600, Name: "Quiz 3", IsActive: false, GradeItemId: 900 },
      [GRADES]: [gcol({ Id: 900, Name: "Quiz 3", AssociatedTool: { ToolId: 2000, ToolItemId: 1408600 } })],
    });
    expect(result.assignments).toEqual([]);
  });

  it("lists no gradeOnly row for an inactive quiz that a gradebook probe found", async () => {
    const { result, requested } = await discover({
      [GRADES]: [gcol()],
      [QUIZ_2]: { QuizId: 1408550, Name: "Quiz 2", IsActive: false, GradeItemId: 900 },
    });
    expect(requested).toContain(`${LE}/quizzes/1408550`);
    expect(result.assignments).toEqual([]);
  });

  it("lists no gradeOnly row for the column of a hidden dropbox folder, and does not probe it", async () => {
    const { result, requested } = await discover({
      [`${LE}/dropbox/folders/`]: [{ Id: 55, Name: "Hidden HW", DueDate: null, IsHidden: true, GroupTypeId: null }],
      [GRADES]: [gcol({ Id: 901, Name: "Hidden HW", AssociatedTool: { ToolId: 1000, ToolItemId: 55 } })],
    });
    expect(result.assignments).toEqual([]);
    expect(requested.filter((p) => p.endsWith("/quizzes/55"))).toEqual([]);
  });

  it("ignores a hidden grade column in both gradebook paths and keeps its visible sibling", async () => {
    const { result, requested } = await discover({
      [GRADES]: [
        gcol({ Id: 900, Name: "Secret Exam", IsHidden: true, AssociatedTool: null }),
        gcol({ Id: 901, Name: "Secret Quiz", IsHidden: true, AssociatedTool: { ToolId: 2000, ToolItemId: 1408551 } }),
        gcol({ Id: 902, Name: "Midterm", IsHidden: false, AssociatedTool: null }),
      ],
    });
    expect(typesOf(result)).toEqual([["gradeOnly", "Midterm"]]);
    expect(requested.filter((p) => p.endsWith("/quizzes/1408551"))).toEqual([]);
  });
});

describe("get_assignments quiz discovery: content recovery volume", () => {
  const topics = (count: number) => Array.from({ length: count }, (_, i) => quizTopic({
    TopicId: 6000 + i,
    Title: `Quiz ${i}`,
    Url: `/d2l/common/dialogs/quickLink/quickLink.d2l?ou=${COURSE_A.Id}&type=quiz&rcode=ABC-${7000 + i}`,
    ToolItemId: 7000 + i,
  }));
  const quizRoutes = (count: number): Routes => Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `${LE}/quizzes/${7000 + i}`,
      { QuizId: 7000 + i, Name: `Quiz ${i}`, IsActive: true },
    ])
  );
  const readsOf = (requested: string[]) => requested.filter((p) => /\/quizzes\/7\d{3}$/.test(p));

  it("reads exactly 30 content quizzes, lists the rest from the table of contents, and says so", async () => {
    const { result, quizzes, requested } = await discover({ [TOC_ALL_DATES]: tocOf(...topics(35)), ...quizRoutes(35) });
    expect(readsOf(requested)).toHaveLength(30);
    expect(quizzes).toHaveLength(35);
    expect(quizzes.filter((q: any) => q.detailsStatus === "unavailable")).toHaveLength(5);
    expect(result.quizCoverage).toBe("incomplete");
    expect(result.quizCoverageNote).toMatch(/^Brightspace read the details of only the first 30 of 35 quizzes found in the course content/);
  });

  it("reads all 30 and stays complete when the course has exactly 30 content quizzes", async () => {
    const { result, quizzes, requested } = await discover({ [TOC_ALL_DATES]: tocOf(...topics(30)), ...quizRoutes(30) });
    expect(readsOf(requested)).toHaveLength(30);
    expect(quizzes).toHaveLength(30);
    expect(result.quizCoverage).toBe("complete");
  });

  it("caps the topic-detail reads of unreadable content quizzes at 30 as well", async () => {
    const idless = topics(35).map(t => ({ ...t, ToolItemId: null, Url: "" }));
    const { result, quizzes, requested } = await discover({ [TOC_ALL_DATES]: tocOf(...idless) });
    expect(requested.filter((p) => /\/content\/topics\/\d+$/.test(p))).toHaveLength(30);
    expect(quizzes).toHaveLength(35);
    expect(result.quizCoverage).toBe("incomplete");
  });
});
