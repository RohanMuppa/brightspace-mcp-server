import { describe, it, expect, vi } from "vitest";
import { toolHandler, parse } from "./tool-fixtures.js";
import { registerGetMyGroups, memberNamesFromPage } from "../../src/tools/get-my-groups.js";
import { ApiError } from "../../src/api/errors.js";

const COURSE_ID = 202;
const MY_ID = 42;

const LP_PREFIX = "/d2l/api/lp/1.50";
const LE_PREFIX = "/d2l/api/le/1.90";

const WHOAMI_PATH = `${LP_PREFIX}/users/whoami`;
const CATEGORIES_PATH = `${LP_PREFIX}/${COURSE_ID}/groupcategories/`;
const CLASSLIST_PATH = `${LE_PREFIX}/${COURSE_ID}/classlist/paged/`;
const groupsPath = (categoryId: number) =>
  `${LP_PREFIX}/${COURSE_ID}/groupcategories/${categoryId}/groups/`;

const memberPagePath = (groupId: number) =>
  `/d2l/lms/group/group_member_list.d2l?ou=${COURSE_ID}&groupId=${groupId}`;

/** The member table as the "View Members" page renders it: a sortable header row, then one name per row. */
const memberPage = (names: string[]) =>
  `<html><body><table id="z_a" class="d2l-table d2l-grid d_gl" type="list">` +
  `<tr class="d_gh" header><th scope="col" class="d_hch "><d2l-table-col-sort-button>Learner</d2l-table-col-sort-button></th></tr>` +
  names.map((name) => `<tr><td>${name}</td></tr>`).join("") +
  `</table></body></html>`;

const classlistUser = (Identifier: number | string, name: string) => ({
  Identifier, DisplayName: name, Email: `${name}@example.edu`, FirstName: name, LastName: null,
  RoleId: null, ClasslistRoleDisplayName: "Student", IsOnline: false, LastAccessed: null,
});

const project = () => ({ GroupCategoryId: 1, Name: "Project Groups" });
const labs = () => ({ GroupCategoryId: 2, Name: "Lab Sections" });
const groupA = (...Enrollments: number[]) => ({ GroupId: 10, Name: "Group A", Enrollments });
const forbidden = () => new ApiError(403, CLASSLIST_PATH, "Forbidden");

interface Routes {
  categories?: unknown[] | Error;
  groups?: Record<number, unknown[] | Error>;
  classlist?: object;
  /** Member page HTML by group id; null models a session with no stored cookie. */
  pages?: Record<number, string | null>;
}

async function membership(routes: Routes, args: object = { courseId: COURSE_ID }) {
  const requested: string[] = [];
  const answers = new Map<string, unknown>([
    [WHOAMI_PATH, { Identifier: MY_ID, DisplayName: "Me" }],
    [CATEGORIES_PATH, routes.categories ?? []],
    [CLASSLIST_PATH, routes.classlist ?? { Objects: [], Next: null }],
  ]);
  for (const [id, groups] of Object.entries(routes.groups ?? {})) answers.set(groupsPath(Number(id)), groups);
  const pages = new Map(Object.entries(routes.pages ?? {}).map(([id, html]) => [memberPagePath(Number(id)), html]));
  const apiClient = {
    lp: (p: string) => `${LP_PREFIX}${p}`,
    le: (orgUnitId: number, p: string) => `${LE_PREFIX}/${orgUnitId}${p}`,
    get: vi.fn(async (path: string) => {
      requested.push(path);
      if (!answers.has(path)) throw new Error(`Unexpected path requested: ${path}`);
      const answer = answers.get(path);
      if (answer instanceof Error) throw answer;
      return answer;
    }),
    getPage: vi.fn(async (path: string) => {
      requested.push(path);
      if (!pages.has(path)) throw new Error(`Unexpected page requested: ${path}`);
      return pages.get(path);
    }),
  };
  const result = await toolHandler(registerGetMyGroups, apiClient)(args);
  return { result, requested };
}

async function groups(routes: Routes) {
  const { result, requested } = await membership(routes);
  return { payload: parse(result), requested };
}

describe("get_my_groups happy path", () => {
  it("returns only the groups the current user belongs to, across categories", async () => {
    const { payload } = await groups({
      categories: [project(), labs()],
      groups: {
        1: [
          { GroupId: 10, Name: "Group A", Code: "GA", Enrollments: [MY_ID, 7] },
          { GroupId: 11, Name: "Group B", Code: "GB", Enrollments: [8, 9] },
        ],
        2: [{ GroupId: 20, Name: "Lab 1", Enrollments: [MY_ID] }],
      },
      classlist: {
        Objects: [classlistUser(MY_ID, "Ada Lovelace"), classlistUser(7, "Grace Hopper")],
        Next: null,
      },
    });

    expect(payload.courseId).toBe(COURSE_ID);
    expect(payload.note).toBeUndefined();
    expect(payload.groups).toHaveLength(2);

    const [groupA, lab1] = payload.groups;
    expect(groupA).toEqual({
      categoryId: 1,
      categoryName: "Project Groups",
      groupId: 10,
      groupName: "Group A",
      groupCode: "GA",
      members: [
        { userId: MY_ID, name: "Ada Lovelace" },
        { userId: 7, name: "Grace Hopper" },
      ],
    });
    expect(lab1.groupCode).toBeUndefined();
    expect(lab1.members).toEqual([{ userId: MY_ID, name: "Ada Lovelace" }]);

    // "Group B" never contained the current user and must not appear.
    expect(payload.groups.some((g: any) => g.groupId === 11)).toBe(false);
  });

  it("keeps the last matching name, exact member IDs, and missing names in a larger roster", async () => {
    const { payload } = await groups({
      categories: [project()],
      groups: { 1: [{ ...groupA(), Enrollments: [MY_ID, 7, 7, 99, "8"] }] },
      classlist: {
        Objects: [
          classlistUser("42", "Me"),
          classlistUser("7", "Earlier Name"),
          classlistUser(8, "Other Key Type"),
          classlistUser(10, "Outside Group A"),
          classlistUser(11, "Outside Group B"),
          classlistUser(7, "Later Name"),
        ],
        Next: null,
      },
    });

    expect(payload.groups[0].members).toEqual([
      { userId: MY_ID, name: "Me" },
      { userId: 7, name: "Later Name" },
      { userId: 7, name: "Later Name" },
      { userId: 99, name: null },
      { userId: "8", name: null },
    ]);
  });

  it("resolves member names when D2L returns Identifier as a string", async () => {
    const { payload } = await groups({
      categories: [project()],
      groups: { 1: [groupA(MY_ID, 7)] },
      classlist: {
        // Real tenants send Identifier as a numeric-looking string, not a number.
        Objects: [classlistUser(String(MY_ID), "Ada Lovelace"), classlistUser(String(7), "Grace Hopper")],
        Next: null,
      },
    });

    expect(payload.groups[0].members).toEqual([
      { userId: MY_ID, name: "Ada Lovelace" },
      { userId: 7, name: "Grace Hopper" },
    ]);
  });
});

describe("get_my_groups classlist access", () => {
  it("returns member ids with null names when the classlist is forbidden", async () => {
    const { payload } = await groups({
      categories: [project()],
      groups: { 1: [groupA(MY_ID, 7)] },
      classlist: forbidden(),
    });

    expect(payload.groups).toHaveLength(1);
    expect(payload.groups[0].members).toEqual([
      { userId: MY_ID, name: null },
      { userId: 7, name: null },
    ]);
    expect(payload.note).toMatch(/member names are null/i);
  });

  it("lists member names from each group's member page when the classlist is forbidden", async () => {
    const { payload, requested } = await groups({
      categories: [project()],
      groups: { 1: [groupA(MY_ID, 7)] },
      classlist: forbidden(),
      pages: { 10: memberPage(["Grace Hopper", "Ada Lovelace"]) },
    });

    expect(requested).toContain(memberPagePath(10));
    expect(payload.groups[0].members).toEqual([
      { userId: MY_ID, name: null },
      { userId: 7, name: null },
    ]);
    expect(payload.groups[0].memberNames).toEqual(["Grace Hopper", "Ada Lovelace"]);
    expect(payload.note).toMatch(/memberNames lists each group's members/);
  });

  it("leaves memberNames out when the member page can't be read", async () => {
    const { payload } = await groups({
      categories: [project()],
      groups: { 1: [
        groupA(MY_ID, 7),
        { GroupId: 11, Name: "Group B", Enrollments: [MY_ID] },
      ] },
      classlist: forbidden(),
      pages: { 10: null, 11: "<html><body>Not the member list</body></html>" },
    });

    expect(payload.groups.map((g: any) => g.memberNames)).toEqual([undefined, undefined]);
    expect(payload.note).toMatch(/only user ids are listed\.$/);
  });

  it("never reads member pages when the classlist names everyone", async () => {
    const { payload, requested } = await groups({
      categories: [project()],
      groups: { 1: [groupA(MY_ID)] },
      classlist: { Objects: [classlistUser(MY_ID, "Ada Lovelace")], Next: null },
    });

    expect(payload.groups[0].members).toEqual([{ userId: MY_ID, name: "Ada Lovelace" }]);
    expect(payload.groups[0].memberNames).toBeUndefined();
    expect(requested).not.toContain(memberPagePath(10));
  });

  it("notes both an unread category and an unreadable classlist", async () => {
    const { payload } = await groups({
      categories: [project(), labs()],
      groups: { 1: [groupA(MY_ID, 7)], 2: new ApiError(403, groupsPath(2), "Forbidden") },
      classlist: forbidden(),
    });

    expect(payload.groups).toHaveLength(1);
    expect(payload.note).toContain('"Lab Sections"');
    expect(payload.note).toMatch(/member names are null/i);
  });
});

describe("get_my_groups missing group data", () => {
  it("returns an empty list with a note when group categories 404", async () => {
    const { payload, requested } = await groups({ categories: new ApiError(404, CATEGORIES_PATH, "Not Found") });

    expect(payload.courseId).toBe(COURSE_ID);
    expect(payload.groups).toEqual([]);
    expect(payload.groupsUnavailable).toEqual({ status: 404 });
    expect(payload.note).toMatch(/no groups/i);
    expect(payload.note).toMatch(/unknown/i);
    // Never falls through to the classlist once categories are known absent.
    expect(requested).not.toContain(CLASSLIST_PATH);
  });

  it("marks membership unknown, not absent, when group categories are forbidden", async () => {
    const { payload } = await groups({ categories: new ApiError(403, CATEGORIES_PATH, "Forbidden") });

    expect(payload.groups).toEqual([]);
    expect(payload.groupsUnavailable).toEqual({ status: 403 });
    expect(payload.note).toMatch(/403/);
    expect(payload.note).toMatch(/unknown/i);
    expect(payload.note).not.toMatch(/no groups are visible/i);
  });
});

describe("get_my_groups user in no group", () => {
  it("notes the user isn't a member of any group, distinct from no groups being visible, and never fetches the classlist", async () => {
    const { payload, requested } = await groups({
      categories: [project()],
      groups: { 1: [groupA(7, 8)] },
    });

    expect(payload.courseId).toBe(COURSE_ID);
    expect(payload.groups).toEqual([]);
    expect(payload.note).toMatch(/not a member/i);
    expect(payload.note).not.toMatch(/no groups are visible/i);
    expect(payload.groupsUnavailable).toBeUndefined();
    expect(payload.unreadCategories).toBeUndefined();
    // No match was found, so the classlist (needed only for member names)
    // must never be fetched.
    expect(requested).not.toContain(CLASSLIST_PATH);
  });
});

describe("get_my_groups unreadable group category", () => {
  it("names a category it couldn't read instead of saying the user is in no group", async () => {
    const { payload, requested } = await groups({
      categories: [project(), labs()],
      groups: { 1: [groupA(7, 8)], 2: new ApiError(403, groupsPath(2), "Forbidden") },
    });

    expect(payload.groups).toEqual([]);
    expect(payload.unreadCategories).toEqual(["Lab Sections"]);
    expect(payload.note).toContain('"Lab Sections"');
    expect(payload.note).not.toMatch(/not a member/i);
    expect(requested).not.toContain(CLASSLIST_PATH);
  });

  it("returns the groups it found and notes the category it couldn't read", async () => {
    const { payload } = await groups({
      categories: [project(), labs()],
      groups: { 1: [groupA(MY_ID)], 2: new ApiError(404, groupsPath(2), "Not Found") },
      classlist: { Objects: [classlistUser(MY_ID, "Ada Lovelace")], Next: null },
    });

    expect(payload.groups.map((g: any) => g.groupId)).toEqual([10]);
    expect(payload.unreadCategories).toEqual(["Lab Sections"]);
    expect(payload.note).toContain('"Lab Sections"');
    expect(payload.note).not.toContain("Project Groups");
  });

  it("still fails on a groups error other than 403 or 404", async () => {
    const { result } = await membership({
      categories: [project()],
      groups: { 1: new ApiError(500, groupsPath(1), "Server Error") },
    });

    expect(result.isError).toBe(true);
  });
});

describe("get_my_groups schema validation", () => {
  it("rejects a missing courseId", async () => {
    const { result, requested } = await membership({}, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/courseId/);
    expect(requested).toEqual([]);
  });
});

describe("memberNamesFromPage", () => {
  it("reads one name per row, skipping the header and decoding entities", () => {
    expect(memberNamesFromPage(memberPage(["Jos&#233; de Vries", "Ana &amp; Bo"]))).toEqual(["José de Vries", "Ana & Bo"]);
  });

  it("returns an empty list for a member table with no rows", () => {
    expect(memberNamesFromPage(memberPage([]))).toEqual([]);
  });

  it("returns null for a page without the member table", () => {
    expect(memberNamesFromPage("<html><body><p>Session expired</p></body></html>")).toBeNull();
  });
});
