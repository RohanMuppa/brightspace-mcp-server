import { describe, it, expect, vi, beforeEach } from "vitest";
import { toolHandler, lp, parse } from "./tool-fixtures.js";
import { registerGetMyCourses } from "../../src/tools/get-my-courses.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * Regression tests for how get_my_courses resolves activeOnly.
 *
 * The tool argument shapes the myenrollments query string, but the fetched rows
 * are then run through applyCourseFilter. If that filter keeps using the global
 * config value, passing activeOnly:false fetches inactive courses and throws them
 * away again — the argument silently does nothing.
 */

const COURSES = [
  { id: 15853, name: "Sandbox", code: "sandbox", isActive: true },
  { id: 319544, name: "IDSN-532", code: "20263_34066", isActive: false },
];

type Dated = { id: number; name: string; code: string; isActive: boolean; startDate?: string | null; endDate?: string | null };

function makeConfig(activeOnly: boolean, currentOnly = false): AppConfig {
  return {
    baseUrl: "https://brightspace.example.edu",
    sessionDir: "/tmp/nope",
    tokenTtl: 3600,
    headless: true,
    courseFilter: { activeOnly, currentOnly },
  } as AppConfig;
}

/** Captures the registered handler and the paths it requests. */
function setup(config: AppConfig, courses: Dated[] = COURSES) {
  const requested: string[] = [];
  const apiClient = {
    lp,
    get: vi.fn(async (path: string) => {
      requested.push(path);
      const activeOnlyQuery = path.includes("isActive=true");
      const items = courses.filter((c) => !activeOnlyQuery || c.isActive);
      return {
        Items: items.map((c) => ({
          OrgUnit: { Id: c.id, Name: c.name, Code: c.code },
          Access: {
            ClasslistRoleName: "Instructor",
            IsActive: c.isActive,
            StartDate: c.startDate ?? null,
            EndDate: c.endDate ?? null,
            LastAccessed: null,
          },
        })),
      };
    }),
  };

  return { call: toolHandler(registerGetMyCourses, apiClient, config), requested };
}

const idsOf = (result: any): number[] =>
  parse(result).map((c: { id: number }) => c.id);

describe("get_my_courses activeOnly resolution", () => {
  let config: AppConfig;

  beforeEach(() => {
    config = makeConfig(true);
  });

  it("returns inactive courses when the caller passes activeOnly:false", async () => {
    const { call, requested } = setup(config);

    const result = await call({ activeOnly: false });

    expect(requested[0]).not.toContain("isActive=true");
    expect(idsOf(result)).toEqual([15853, 319544]);
  });

  it("filters to active courses when the caller passes activeOnly:true", async () => {
    const { call, requested } = setup(config);

    const result = await call({ activeOnly: true });

    expect(requested[0]).toContain("isActive=true");
    expect(idsOf(result)).toEqual([15853]);
  });

  it.each([
    ["falls back to the configured policy when the argument is omitted", false, [15853, 319544]],
    ["honours a configured activeOnly:true when the argument is omitted", true, [15853]],
  ] as const)("%s", async (_name, activeOnly, expected) => {
    const { call } = setup(makeConfig(activeOnly));
    expect(idsOf(await call({}))).toEqual(expected);
  });
});

/**
 * Enrollments arrive one page at a time. Reading only the first page used to
 * drop every course after it and log a warning in place of the data.
 */
describe("get_my_courses pagination", () => {
  it("returns courses from every page of enrollments", async () => {
    const requested: string[] = [];
    const page = (id: number, bookmark?: string) => ({
      Items: [{
        OrgUnit: { Id: id, Name: `Course ${id}`, Code: `c${id}` },
        Access: { ClasslistRoleName: "Student", IsActive: true, LastAccessed: null },
      }],
      PagingInfo: { HasMoreItems: bookmark !== undefined, Bookmark: bookmark ?? "" },
    });

    const apiClient = {
      lp,
      get: vi.fn(async (path: string) => {
        requested.push(path);
        return path.includes("bookmark=b1") ? page(2) : page(1, "b1");
      }),
    };

    const handler = toolHandler(registerGetMyCourses, apiClient, makeConfig(true));

    const result = await handler({});

    expect(idsOf(result)).toEqual([1, 2]);
    expect(requested).toHaveLength(2);
    expect(requested[1]).toContain("bookmark=b1");
  });
});

/**
 * currentOnly (D2L_CURRENT_ONLY) is opt-in and defaults to false. A course
 * whose enrollment window has already ended must disappear from the result
 * only when currentOnly is explicitly turned on -- never by default.
 */
// The tool filters against the real clock. Keep the semesters relative to it.
function dated(id: number, name: string, code: string, start: number, end: number): Dated {
  const now = Date.now();
  const date = (days: number) => new Date(now + days * 86_400_000).toISOString();
  return { id, name, code, isActive: true, startDate: date(start), endDate: date(end) };
}

describe("get_my_courses currentOnly filter", () => {
  const DATED_COURSES = [
    dated(1, "Current Semester", "current", -30, 60),
    dated(2, "Past Semester", "past", -2 * 365, -365),
  ];

  it("keeps the dated-out course when currentOnly is off (the default)", async () => {
    const { call } = setup(makeConfig(false, false), DATED_COURSES);

    const result = await call({});

    expect(idsOf(result).sort()).toEqual([1, 2]);
  });

  it("drops the dated-out course only when currentOnly is on", async () => {
    const { call } = setup(makeConfig(false, true), DATED_COURSES);

    const result = await call({});

    expect(idsOf(result)).toEqual([1]);
  });
});

/**
 * The agent never sees the server's course settings, so a course they hide
 * must not read as one the student is not enrolled in (#484).
 */
describe("get_my_courses notice for courses hidden by settings", () => {
  const DATED: Dated[] = [
    dated(1, "Current", "cur", -30, 60),
    dated(2, "Past", "past", -400, -300),
    { id: 3, name: "Inactive", code: "off", isActive: false },
  ];

  function configWith(filter: Partial<AppConfig["courseFilter"]>): AppConfig {
    const config = makeConfig(true);
    config.courseFilter = { ...config.courseFilter, ...filter };
    return config;
  }

  it("names the courses D2L_CURRENT_ONLY hid, keeping the bare array first", async () => {
    const { call } = setup(configWith({ currentOnly: true }), DATED);

    const result = await call({});

    expect(idsOf(result)).toEqual([1]);
    expect(result.content).toHaveLength(2);
    const notice = result.content[1].text;
    expect(notice).toContain("1 enrolled course is hidden");
    expect(notice).toContain("D2L_CURRENT_ONLY");
    expect(notice).toContain(": 2.");
    expect(notice).toContain("courseId");
  });

  it("names D2L_EXCLUDE_COURSES and D2L_INCLUDE_COURSES when they hide courses", async () => {
    const excluded = await setup(configWith({ excludeCourseIds: [1] }), DATED).call({});
    expect(idsOf(excluded)).toEqual([2]);
    expect(excluded.content[1].text).toContain("D2L_EXCLUDE_COURSES");
    expect(excluded.content[1].text).toContain(": 1.");

    const included = await setup(configWith({ includeCourseIds: [2] }), DATED).call({});
    expect(idsOf(included)).toEqual([2]);
    expect(included.content[1].text).toContain("D2L_INCLUDE_COURSES");
  });

  it("does not count a course that activeOnly removed", async () => {
    const { call } = setup(configWith({ excludeCourseIds: [2] }), DATED);

    const result = await call({ activeOnly: false });

    expect(idsOf(result)).toEqual([1, 3]);
    expect(result.content[1].text).toContain("1 enrolled course is hidden");
    expect(result.content[1].text).toContain("not listed: 2.");

    const activeOnly = await setup(configWith({ currentOnly: false }), DATED).call({});
    expect(idsOf(activeOnly)).toEqual([1, 2]);
    expect(activeOnly.content).toHaveLength(1);
  });

  it("adds no notice when a setting is on but hides nothing", async () => {
    const { call } = setup(configWith({ excludeCourseIds: [999] }), DATED);

    const result = await call({});

    expect(idsOf(result)).toEqual([1, 2]);
    expect(result.content).toHaveLength(1);
  });
});

describe("get_my_courses exact enrollment row repeats", () => {
  const COURSE_A = {
    OrgUnit: { Id: 101, Name: "Synthetic course A", Code: "SYN-A" },
    Access: {
      ClasslistRoleName: "Student", IsActive: true, CanAccess: true,
      StartDate: "2026-01-01T00:00:00Z", EndDate: null, LastAccessed: "2026-02-01T00:00:00Z",
    },
  };
  const COURSE_B = {
    OrgUnit: { Id: 202, Name: "Synthetic course B", Code: "SYN-B" },
    Access: { ...COURSE_A.Access, LastAccessed: null },
  };
  const HIDDEN = {
    OrgUnit: { Id: 303, Name: "Synthetic hidden course", Code: "SYN-H" },
    Access: { ...COURSE_A.Access },
  };

  const projectedA = {
    id: 101, name: "Synthetic course A", code: "SYN-A", role: "Student",
    isActive: true, canAccess: true, startDate: "2026-01-01T00:00:00Z", endDate: null,
    lastAccessed: "2026-02-01T00:00:00Z",
  };
  const projectedB = {
    ...projectedA, id: 202, name: "Synthetic course B", code: "SYN-B", lastAccessed: null,
  };
  const hiddenNotice = "1 enrolled course is hidden by this server's course settings (D2L_EXCLUDE_COURSES), so not listed: 303. Do not tell the user they are not enrolled in a course missing from this list. Other tools still read a hidden course when given its courseId.";

  function pages(first: unknown[], second: unknown[], config: AppConfig) {
    const requestedFirst = "/d2l/api/lp/1.0/enrollments/myenrollments/?orgUnitTypeId=3"
      + (config.courseFilter.activeOnly ? "&isActive=true" : "");
    const requestedSecond = requestedFirst + "&bookmark=next%2Bpage%2F2";
    const get = vi.fn(async (path: string, _options: { ttl: number }) => {
      if (path === requestedFirst) {
        return { Items: first, PagingInfo: { HasMoreItems: true, Bookmark: "next+page/2" } };
      }
      if (path === requestedSecond) {
        return { Items: second, PagingInfo: { HasMoreItems: false, Bookmark: "" } };
      }
      throw new Error("Unexpected synthetic enrollment request");
    });
    return {
      call: toolHandler(registerGetMyCourses, { lp, get }, config),
      get,
      expectedReads: [[requestedFirst, { ttl: 3_600_000 }], [requestedSecond, { ttl: 3_600_000 }]],
    };
  }

  function excludingHidden() {
    const config = makeConfig(true);
    config.courseFilter.excludeCourseIds = [303];
    return config;
  }

  it("lists identical course details once when a complete final page repeats them", async () => {
    const { call, get, expectedReads } = pages(
      [COURSE_A, COURSE_B, HIDDEN], [COURSE_A, HIDDEN], excludingHidden(),
    );
    const result = await call({});
    expect(get.mock.calls).toEqual(expectedReads);
    expect(result.content).toHaveLength(2);
    expect(result.content[1]).toEqual({ type: "text", text: hiddenNotice });
    expect(result.content[0].type).toBe("text");
    expect(result.content[0].text).toBe(JSON.stringify([projectedA, projectedB]));
  });

  it("preserves conflicting same-ID role, access, dates and other course details", async () => {
    const otherRole = { ...COURSE_A, Access: { ...COURSE_A.Access, ClasslistRoleName: "Instructor" } };
    const otherAccess = { ...COURSE_A, Access: { ...COURSE_A.Access, CanAccess: false } };
    const omittedAccess = {
      ...COURSE_A, Access: {
        ClasslistRoleName: "Student", IsActive: true, StartDate: COURSE_A.Access.StartDate,
        EndDate: COURSE_A.Access.EndDate, LastAccessed: COURSE_A.Access.LastAccessed,
      },
    };
    const otherActive = { ...COURSE_A, Access: { ...COURSE_A.Access, IsActive: false } };
    const otherStart = { ...COURSE_A, Access: { ...COURSE_A.Access, StartDate: null } };
    const otherEnd = { ...COURSE_A, Access: { ...COURSE_A.Access, EndDate: "2026-12-31T00:00:00Z" } };
    const otherLastAccess = { ...COURSE_A, Access: { ...COURSE_A.Access, LastAccessed: null } };
    const otherName = { ...COURSE_A, OrgUnit: { ...COURSE_A.OrgUnit, Name: "Synthetic alternate name" } };
    const otherCode = { ...COURSE_A, OrgUnit: { ...COURSE_A.OrgUnit, Code: "SYN-ALT" } };
    const otherId = { ...COURSE_A, OrgUnit: { ...COURSE_A.OrgUnit, Id: 404 } };
    const { call, get, expectedReads } = pages(
      [COURSE_A, otherRole, otherAccess, omittedAccess, otherActive],
      [otherStart, otherEnd, otherLastAccess, otherName, otherCode, otherId, COURSE_B],
      makeConfig(false),
    );
    const result = await call({});
    expect(get.mock.calls).toEqual(expectedReads);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify([
      projectedA,
      { ...projectedA, role: "Instructor" },
      { ...projectedA, canAccess: false },
      { ...projectedA, canAccess: undefined },
      { ...projectedA, isActive: false },
      { ...projectedA, startDate: null },
      { ...projectedA, endDate: "2026-12-31T00:00:00Z" },
      { ...projectedA, lastAccessed: null },
      { ...projectedA, name: "Synthetic alternate name" },
      { ...projectedA, code: "SYN-ALT" },
      { ...projectedA, id: 404 },
      projectedB,
    ]) }]);
  });

  it("keeps the accessible row and the original hidden-course notice after filtering", async () => {
    const inaccessibleRepeat = { ...COURSE_A, Access: { ...COURSE_A.Access, CanAccess: false } };
    const { call, get, expectedReads } = pages(
      [COURSE_A, HIDDEN], [inaccessibleRepeat, COURSE_B], excludingHidden(),
    );
    const result = await call({});
    expect(get.mock.calls).toEqual(expectedReads);
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify([projectedA, projectedB]) },
      { type: "text", text: hiddenNotice },
    ]);
  });
});
