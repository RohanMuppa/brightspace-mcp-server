import { describe, it, expect } from "vitest";
import { captureTool, courseTool, le, parse } from "./tool-fixtures.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { ApiError } from "../../src/api/errors.js";
import { registerGetRoster } from "../../src/tools/get-roster.js";
import { registerGetClasslistEmails } from "../../src/tools/get-classlist-emails.js";

/**
 * The roster reads the same paged classlist endpoint, so it dropped users past
 * the first page too. A full class can easily outrun one page.
 *
 * It also capped the result at 100 users and said so only in a log line the
 * model never sees, so a 340 person lecture looked like a 100 person one. The
 * cap is still there, because an enormous roster would swamp the response, but
 * it is now reported in the payload and the caller can raise it.
 */

const COURSE_ID = 101;

const user = (name: string) => ({
  Identifier: name.length, DisplayName: name, Email: `${name}@example.edu`, FirstName: name,
  LastName: null, RoleId: null, ClasslistRoleDisplayName: "Student", IsOnline: false, LastAccessed: null,
});

const page = (...Objects: unknown[]) => ({ Objects, Next: null });

async function roster(respond: (path: string) => unknown, args: object = {}) {
  const { call, requested } = courseTool(registerGetRoster, respond);
  const result = await call({ courseId: COURSE_ID, ...args });
  return { result, requested };
}

async function students(count: number, args: object = {}) {
  const users = Array.from({ length: count }, (_, i) => user(`student${i}`));
  const { result } = await roster(() => page(...users), { includeStudents: true, ...args });
  return parse(result);
}

describe("get_roster pagination", () => {
  it("returns students across both pages", async () => {
    const { result, requested } = await roster(path =>
      path.includes("bookmark=b1") ? page(user("grace")) : { Objects: [user("ada")], Next: "b1" },
      { includeStudents: true }
    );
    const payload = parse(result);

    expect(payload.users.map((r: { name: string }) => r.name)).toEqual(["ada", "grace"]);
    expect(requested).toHaveLength(2);
  });
});

describe("get_roster unread list coverage", () => {
  const path = "/d2l/api/le/1.0/101/classlist/paged/";
  const instructor = { ...user("fixtureInstructor"), ClasslistRoleDisplayName: "Instructor" };
  const notice = /total counts only confirmed users/;

  function wire(respond: (path: string) => unknown, register = registerGetRoster) {
    const trace: unknown[] = [];
    const { call } = captureTool(server => register(server, {
      le,
      get: async (route: string, options: unknown) => {
        trace.push([route, options]);
        return respond(route);
      },
    } as any));
    return {
      call: (args: object = {}) => call({ courseId: COURSE_ID, ...args }),
      expectTrace: (...paths: string[]) => expect(trace).toEqual(paths.map(p => [p, { ttl: 3_600_000 }])),
    };
  }

  it.each([
    ["omitted Objects", { Next: null }],
    ["null Objects", { Objects: null, Next: null }],
    ["absent page", null],
    ["string instead of a list", { Objects: "x", Next: null }],
  ])("reports %s as unread, not as a measured empty roster", async (_, listing) => {
    const tool = wire(() => listing);
    const response = await tool.call({ includeStudents: true });
    tool.expectTrace(path);
    expect(parse(response)).toEqual({
      courseId: COURSE_ID, users: [], total: 0, returned: 0, truncated: false,
      unreadRoster: true, notice: expect.stringMatching(notice),
    });
  });

  it.each([
    ["paged", { Objects: [], Next: null }],
    ["flat", []],
  ])("preserves the exact confirmed-empty %s response", async (_, listing) => {
    const tool = wire(() => listing);
    const response = await tool.call({ includeStudents: true });
    tool.expectTrace(path);
    expect(response.content[0].text).toBe(JSON.stringify({
      courseId: COURSE_ID, total: 0, returned: 0, truncated: false, users: [],
    }));
  });

  it("keeps readable rows on each side of a missing page and follows the same Next chain", async () => {
    const first = path + "?searchTerm=fixture+query";
    const second = first + "&bookmark=two";
    const third = first + "&bookmark=three";
    const tool = wire(p => p === first ? { Objects: [user("fixtureA")], Next: "two" }
      : p === second ? { Objects: null, Next: "three" } : page(user("fixtureB")));
    const response = await tool.call({ includeStudents: true, searchTerm: "fixture query" });
    tool.expectTrace(first, second, third);
    expect(parse(response)).toMatchObject({
      users: [{ name: "fixtureA" }, { name: "fixtureB" }],
      total: 2, returned: 2, truncated: false, unreadRoster: true, notice: expect.stringMatching(notice),
    });
  });

  it("keeps a readable instructor and marks only the malformed TA route unavailable", async () => {
    const tool = wire(p => p.endsWith("roleId=109") ? page(instructor) : { Objects: null });
    const response = await tool.call();
    tool.expectTrace(path + "?roleId=109", path + "?roleId=135");
    expect(parse(response)).toMatchObject({
      users: [{ name: "fixtureInstructor" }], total: 1, returned: 1,
      unavailable: ["TAs"], unreadRoster: true, notice: expect.stringMatching(notice),
    });
  });

  it("keeps an incomplete fallback qualified and still excludes students", async () => {
    const tool = wire(p => p.endsWith("roleId=109") ? { Next: null }
      : p.endsWith("roleId=135") ? page() : p.endsWith("bookmark=two") ? { Objects: null }
      : { Objects: [instructor, user("fixtureLearner")], Next: "two" });
    const response = await tool.call();
    tool.expectTrace(path + "?roleId=109", path + "?roleId=135", path, path + "?bookmark=two");
    expect(parse(response)).toMatchObject({
      users: [{ name: "fixtureInstructor" }], total: 1, returned: 1,
      unavailable: ["instructors"], unreadRoster: true, notice: expect.stringMatching(notice),
      roleFilter: expect.stringMatching(/role lists were incomplete/),
    });
  });

  it("does not clear earlier unread evidence when fallback pagination repeats Next", async () => {
    const tool = wire(p => p.endsWith("roleId=109") ? { Next: null }
      : p.endsWith("roleId=135") ? page() : p.endsWith("bookmark=again") ? { Objects: [], Next: "again" }
      : { Objects: [instructor, user("fixtureLearner")], Next: "again" });
    const response = await tool.call();
    tool.expectTrace(path + "?roleId=109", path + "?roleId=135", path, path + "?bookmark=again");
    expect(parse(response)).toMatchObject({
      users: [{ name: "fixtureInstructor" }], total: 1, returned: 1,
      unavailable: ["instructors"], unreadRoster: true, notice: expect.stringMatching(notice),
    });
  });

  it.each([
    ["paged", page(instructor, user("fixtureLearner"))],
    ["flat", [instructor, user("fixtureLearner")]],
  ])("does not leave the roster incomplete after a fully readable %s fallback", async (_, fallback) => {
    const tool = wire(p => p.endsWith("roleId=109") ? { Next: null }
      : p.endsWith("roleId=135") ? page() : fallback);
    const response = await tool.call();
    tool.expectTrace(path + "?roleId=109", path + "?roleId=135", path);
    const payload = parse(response);
    expect(payload.users.map((row: { name: string }) => row.name)).toEqual(["fixtureInstructor"]);
    expect(payload.total).toBe(1);
    expect(payload.roleFilter).toMatch(/role lists were incomplete/);
    expect(payload.unreadRoster).toBeUndefined();
    expect(payload.unavailable).toBeUndefined();
    expect(payload.notice).toBeUndefined();
  });

  it("preserves the exact known-flat fallback result after known-empty role lists", async () => {
    const tool = wire(p => p.includes("roleId=") ? page() : [instructor, user("fixtureLearner")]);
    const response = await tool.call();
    tool.expectTrace(path + "?roleId=109", path + "?roleId=135", path);
    expect(response.content[0].text).toBe(JSON.stringify({
      courseId: COURSE_ID, total: 1, returned: 1, truncated: false,
      roleFilter: "No users matched the default instructor/TA role IDs, so staff were found by matching role display names (instructor, professor, lecturer, teaching assistant, coordinator, grader, TA) instead.",
      users: [{ name: "fixtureInstructor", email: "fixtureInstructor@example.edu", role: "Instructor" }],
    }));
  });

  it("does not manufacture identities or launch a new fallback for a nonempty string page", async () => {
    const tool = wire(p => p.endsWith("roleId=109") ? page() : { Objects: "invalid", Next: null });
    const response = await tool.call();
    tool.expectTrace(path + "?roleId=109", path + "?roleId=135");
    expect(parse(response)).toMatchObject({
      users: [], total: 0, returned: 0, unavailable: ["TAs"], unreadRoster: true,
      notice: expect.stringMatching(notice),
    });
  });

  it("preserves a non-iterable list rejection without following its advertised Next", async () => {
    const tool = wire(p => p === path ? { Objects: {}, Next: "not-followed" } : page(instructor));
    const response = await tool.call({ includeStudents: true });
    tool.expectTrace(path);
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toBe("An unexpected error occurred. Please try again.");
  });

  it("leaves the other classlist caller's requests and read-only output unchanged", async () => {
    const tool = wire(p => p === path ? { Next: "two" } : page(instructor), registerGetClasslistEmails);
    const response = await tool.call();
    tool.expectTrace(path, path + "?bookmark=two");
    expect(response.content).toEqual([{ type: "text", text: JSON.stringify([
      { name: "fixtureInstructor", email: "fixtureInstructor@example.edu", role: "Instructor" },
    ]) }]);
  });
});

describe("get_roster truncation", () => {
  it("reports the total and the truncation rather than hiding it", async () => {
    const payload = await students(340);

    expect(payload.total).toBe(340);
    expect(payload.returned).toBe(100);
    expect(payload.truncated).toBe(true);
    expect(payload.users).toHaveLength(100);
    expect(payload.note).toMatch(/limit/i);
  });

  it("is not truncated when the class fits", async () => {
    const payload = await students(12);

    expect(payload.total).toBe(12);
    expect(payload.returned).toBe(12);
    expect(payload.truncated).toBe(false);
    expect(payload.note).toBeUndefined();
  });

  it("honors an explicit limit", async () => {
    const payload = await students(340, { limit: 250 });

    expect(payload.returned).toBe(250);
    expect(payload.truncated).toBe(true);
  });
});

/**
 * A sign-in that has not finished is not an empty roster. AGENTS.md forbids
 * turning a previously successful `{users: []}` response into an error, so
 * the tool keeps the success envelope and adds an explicit authPending/notice
 * pair a caller can check instead.
 */


function failedRole(role: number, failure: (path: string) => Error, other = "prof") {
  return roster(path => {
    if (path.includes(`roleId=${role}`)) throw failure(path);
    return page(user(other));
  });
}

const forbidden = () => Object.assign(new Error("Forbidden"), { status: 403 });

describe("get_roster while sign-in is pending", () => {
  it("reports authPending instead of an empty list read as success (includeStudents)", async () => {
    const { result } = await roster(() => {
      throw new AuthProcessError("mfaPending", "MFA approval pending");
    }, { includeStudents: true });

    expect(result.isError).toBeUndefined();
    const parsed = parse(result);
    expect(parsed).toMatchObject({ courseId: COURSE_ID, users: [], authPending: true });
    expect(parsed.notice).toContain("Approve the sign-in request");
  });

  it("reports authPending when only the TA route is rejected with 401, keeping the instructor that did answer", async () => {
    const { result } = await failedRole(135, path => new ApiError(401, path, "expired"));

    expect(result.isError).toBeUndefined();
    const parsed = parse(result);
    expect(parsed).toMatchObject({ courseId: COURSE_ID, authPending: true });
    expect(parsed.users.map((u: any) => u.name)).toEqual(["prof"]);
    expect(parsed.notice).toContain("Authentication expired");
  });

  it("still returns instructors when the TA route fails for a non-auth reason", async () => {
    const { result } = await failedRole(135, forbidden);

    expect(result.isError).toBeUndefined();
    const parsed = parse(result);
    expect(parsed.authPending).toBeUndefined();
    expect(parsed.users.map((u: any) => u.name)).toEqual(["prof"]);
  });
});

/**
 * The default staff view (includeStudents=false) found instructors and TAs by
 * Purdue's own role IDs (109/135). On any other tenant those IDs mean nothing
 * or belong to different roles, so the fast path quietly returned an empty
 * staff list. The role-ID path is still tried first — it stays exact and
 * cheap when it works — but when it comes back with zero users, one extra
 * unfiltered classlist fetch is made and matched against
 * ClasslistRoleDisplayName instead.
 */
describe("get_roster role name fallback", () => {
  const staffUser = (name: string, RoleId: number, ClasslistRoleDisplayName: string) => ({
    ...user(name), RoleId, ClasslistRoleDisplayName,
  });

  async function fallback(...users: unknown[]) {
    const { result, requested } = await roster(path => path.includes("roleId=") ? page() : page(...users));
    return { payload: parse(result), requested };
  }

  it("still uses the role-ID fast path when it returns rows", async () => {
    const { result, requested } = await roster(path => {
      if (path.includes("roleId=109")) return page(staffUser("prof", 109, "Instructor"));
      if (path.includes("roleId=135")) return page(staffUser("ta", 135, "Teaching Assistant"));
      throw new Error(`unexpected unfiltered fetch: ${path}`);
    });
    const payload = parse(result);

    expect(payload.users.map((r: { name: string }) => r.name)).toEqual(["prof", "ta"]);
    expect(payload.roleFilter).toBeUndefined();
    expect(requested).toHaveLength(2);
    expect(requested.every((p) => p.includes("roleId="))).toBe(true);
  });

  it("falls back to role display names when the role-ID path returns nothing, excluding students", async () => {
    const { payload, requested } = await fallback(
      staffUser("prof", 501, "Instructor"),
      staffUser("assistant", 502, "Teaching Assistant"),
      staffUser("learner", 110, "Student"),
    );

    expect(payload.users.map((r: { name: string }) => r.name)).toEqual(["prof", "assistant"]);
    expect(payload.roleFilter).toMatch(/display name/i);
    expect(requested.some((p) => !p.includes("roleId="))).toBe(true);
  });

  it("excludes a user with a null role display name from the fallback", async () => {
    const { payload } = await fallback(
      staffUser("prof", 501, "Instructor"),
      { ...user("mystery"), ClasslistRoleDisplayName: null },
    );

    expect(payload.users.map((r: { name: string }) => r.name)).toEqual(["prof"]);
  });

  it("reports a classlist error instead of returning an empty staff list", async () => {
    const { result } = await roster(() => {
      throw new Error("classlist unavailable");
    });

    expect(result.isError).toBe(true);
  });

  it("matches Course Coordinator and Grader via the fallback", async () => {
    const { payload } = await fallback(
      staffUser("coord", 601, "Course Coordinator"),
      staffUser("grader", 602, "Grader"),
      staffUser("learner", 110, "Student"),
    );

    expect(payload.users.map((r: { name: string }) => r.name)).toEqual(["coord", "grader"]);
  });
});

/**
 * A role route that failed for any reason but a pending sign-in or a 403 was
 * only logged, so a 500 on the TA route returned the instructors alone and
 * read as "this course has no TAs". The payload now names the roles that
 * could not be read.
 */
describe("get_roster when a role route fails", () => {
  const serverError = () => Object.assign(new Error("Internal Server Error"), { status: 500 });

  it("marks TAs unavailable when the TA route fails with a 5xx", async () => {
    const { result } = await failedRole(135, serverError);

    expect(result.isError).toBeUndefined();
    const parsed = parse(result);
    expect(parsed.users.map((u: any) => u.name)).toEqual(["prof"]);
    expect(parsed.unavailable).toEqual(["TAs"]);
    expect(parsed.notice).toMatch(/TAs .*could not be read/);
    expect(parsed.authPending).toBeUndefined();
  });

  it("marks instructors unavailable when the instructor route fails with a 5xx", async () => {
    const parsed = parse((await failedRole(109, serverError, "ta")).result);

    expect(parsed.users.map((u: any) => u.name)).toEqual(["ta"]);
    expect(parsed.unavailable).toEqual(["instructors"]);
  });

  async function coveredByFallback(taResponse: (path: string) => unknown) {
    const { result } = await roster(path => {
      if (path.includes("roleId=109")) throw serverError();
      if (path.includes("roleId=135")) return taResponse(path);
      return page({ ...user("prof"), ClasslistRoleDisplayName: "Instructor" });
    });
    return parse(result);
  }

  it("keeps both notices when one route is auth-pending and the other failed", async () => {
    const parsed = await coveredByFallback(path => {
      throw new ApiError(401, path, "expired");
    });

    // Both role routes failed, so the unfiltered fallback ran and covered
    // every role: nothing is reported unavailable.
    expect(parsed.users.map((u: any) => u.name)).toEqual(["prof"]);
    expect(parsed.unavailable).toBeUndefined();
    expect(parsed.authPending).toBe(true);
    expect(parsed.notice).toContain("Authentication expired");
  });

  it("does not mark a role unavailable when the fallback covered it", async () => {
    const parsed = await coveredByFallback(() => page());

    expect(parsed.users.map((u: any) => u.name)).toEqual(["prof"]);
    expect(parsed.unavailable).toBeUndefined();
    expect(parsed.notice).toBeUndefined();
  });

  it("stays quiet on a 403, which means the role list is restricted", async () => {
    const parsed = parse((await failedRole(135, forbidden)).result);

    expect(parsed.unavailable).toBeUndefined();
    expect(parsed.notice).toBeUndefined();
  });
});
