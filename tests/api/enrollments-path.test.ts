/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CACHE_TTLS } from "../../src/api/types.js";
import { courseNewsPath, enrollmentsToPrefetch, myEnrollmentsPath } from "../../src/api/enrollments.js";
import { registerGetMyCourses } from "../../src/tools/get-my-courses.js";
import { registerGetMyGrades } from "../../src/tools/get-my-grades.js";
import { registerGetAnnouncements } from "../../src/tools/get-announcements.js";
import { registerGetAssignments } from "../../src/tools/get-assignments.js";
import { resolveCoursesWithHidden } from "../../src/tools/resolve-courses.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * Warm-up fills the response cache under one key. A tool that spelled its
 * course-list request differently would miss that entry and send its own, so
 * the first call would be no faster. These tests pin the key to what every
 * course-wide tool really asks for.
 */

const fakeClient = { lp: (p: string) => `/d2l/api/lp/1.0${p}`, le: (id: number, p: string) => `/d2l/api/le/1.0/${id}${p}` };

const config = (activeOnly: boolean) =>
  ({
    baseUrl: "https://brightspace.example.edu",
    sessionDir: "/tmp/nope",
    tokenTtl: 3600,
    headless: true,
    courseFilter: { activeOnly, currentOnly: false },
  }) as AppConfig;

/** The path and TTL of the first get() a tool makes against a course list with no courses. */
async function firstRead(register: (server: any, client: any, config: AppConfig) => void, activeOnly: boolean) {
  const reads: Array<{ path: string; ttl?: number }> = [];
  const client = {
    ...fakeClient,
    le: (id: number, p: string) => `/d2l/api/le/1.0/${id}${p}`,
    get: vi.fn(async (path: string, options?: { ttl?: number }) => {
      reads.push({ path, ttl: options?.ttl });
      return { Items: [], PagingInfo: { HasMoreItems: false } };
    }),
  };
  let handler!: (args: unknown) => Promise<unknown>;
  register({ registerTool: (_n: string, _m: unknown, fn: typeof handler) => { handler = fn; } }, client, config(activeOnly));
  await handler({});
  return reads[0];
}

describe("the course list that warm-up reads ahead of the first call", () => {
  it("is the active-only query unless the settings ask for past courses too", () => {
    expect(myEnrollmentsPath(fakeClient, true)).toBe("/d2l/api/lp/1.0/enrollments/myenrollments/?orgUnitTypeId=3&isActive=true");
    expect(myEnrollmentsPath(fakeClient, false)).toBe("/d2l/api/lp/1.0/enrollments/myenrollments/?orgUnitTypeId=3");
  });

  it("carries the enrollments TTL, not a longer one", () => {
    expect(enrollmentsToPrefetch(fakeClient, { activeOnly: true }).map(({ path, ttl }) => ({ path, ttl }))).toEqual([
      { path: "/d2l/api/lp/1.0/enrollments/myenrollments/?orgUnitTypeId=3&isActive=true", ttl: DEFAULT_CACHE_TTLS.enrollments },
    ]);
  });

  for (const activeOnly of [true, false]) {
    const { path, ttl } = enrollmentsToPrefetch(fakeClient, { activeOnly })[0];
    const expected = { path, ttl };

    it(`is exactly what get_my_courses, get_my_grades, get_announcements and get_assignments ask for first (activeOnly ${activeOnly})`, async () => {
      for (const register of [registerGetMyCourses, registerGetMyGrades, registerGetAnnouncements, registerGetAssignments]) {
        expect(await firstRead(register as any, activeOnly), register.name).toEqual(expected);
      }
    });

    it(`is exactly what the due-date and calendar tools ask for first (activeOnly ${activeOnly})`, async () => {
      const reads: Array<{ path: string; ttl?: number }> = [];
      const client = {
        ...fakeClient,
        get: vi.fn(async (path: string, options?: { ttl?: number }) => {
          reads.push({ path, ttl: options?.ttl });
          return { Items: [], PagingInfo: { HasMoreItems: false } };
        }),
      };

      await resolveCoursesWithHidden(client as any, config(activeOnly));

      expect(reads[0]).toEqual(expected);
    });
  }
});

describe("the grade reads that warm-up makes once the course list is in", () => {
  const page = {
    Items: [101, 202, 303].map((id) => ({
      OrgUnit: { Id: id, Name: `Course ${id}`, Code: `c${id}` },
      Access: { ClasslistRoleName: "Student", IsActive: id !== 303, LastAccessed: null, StartDate: null, EndDate: null },
    })),
    PagingInfo: { HasMoreItems: false },
  };

  it("are exactly the reads get_my_grades makes for each course, same path and TTL", async () => {
    const asked: Array<{ path: string; ttl?: number }> = [];
    const client = {
      ...fakeClient,
      get: vi.fn(async (path: string, options?: { ttl?: number }) => {
        if (path.includes("/enrollments/")) return page;
        if (path.includes("/quizzes/")) return { Objects: [], Next: null };
        asked.push({ path, ttl: options?.ttl });
        return [];
      }),
    };
    let handler!: (args: unknown) => Promise<unknown>;
    registerGetMyGrades({ registerTool: (_n: string, _m: unknown, fn: typeof handler) => { handler = fn; } } as any, client as any, config(false));
    await handler({});

    const planned = enrollmentsToPrefetch(fakeClient, { activeOnly: false })[0].then!(page);

    const grades = planned.filter((read) => read.path.includes("/grades/"));
    expect(grades.map(({ path, ttl }) => ({ path, ttl }))).toEqual(asked);
    expect(grades).toHaveLength(3);
  });

  it("are followed by the announcement reads get_announcements makes for each course, same path and TTL", async () => {
    const asked: Array<{ path: string; ttl?: number }> = [];
    const client = {
      ...fakeClient,
      get: vi.fn(async (path: string, options?: { ttl?: number }) => {
        if (path.includes("/enrollments/")) return page;
        asked.push({ path, ttl: options?.ttl });
        return [];
      }),
    };
    let handler!: (args: unknown) => Promise<unknown>;
    registerGetAnnouncements({ registerTool: (_n: string, _m: unknown, fn: typeof handler) => { handler = fn; } } as any, client as any, config(false));
    await handler({});

    const planned = enrollmentsToPrefetch(fakeClient, { activeOnly: false })[0].then!(page);

    expect(planned.slice(3).map(({ path, ttl }) => ({ path, ttl }))).toEqual(asked);
    expect(planned.slice(0, 3).every((read) => read.path.includes("/grades/"))).toBe(true);
    expect(asked[0].path).toBe(courseNewsPath(fakeClient, 101));
    expect(asked[0].ttl).toBe(DEFAULT_CACHE_TTLS.announcements);
  });

  it("skip a course the course filter hides, and one the enrollment list does not carry", () => {
    const planned = (filter: { activeOnly: boolean; excludeCourseIds?: number[] }) =>
      enrollmentsToPrefetch(fakeClient, filter)[0].then!(page).map((read) => read.path);

    expect(planned({ activeOnly: true })).toEqual([
      "/d2l/api/le/1.0/101/grades/values/myGradeValues/",
      "/d2l/api/le/1.0/202/grades/values/myGradeValues/",
      "/d2l/api/le/1.0/101/news/",
      "/d2l/api/le/1.0/202/news/",
    ]);
    expect(planned({ activeOnly: true, excludeCourseIds: [202] })).toEqual([
      "/d2l/api/le/1.0/101/grades/values/myGradeValues/",
      "/d2l/api/le/1.0/101/news/",
    ]);
    expect(enrollmentsToPrefetch(fakeClient, { activeOnly: true })[0].then!({})).toEqual([]);
    expect(enrollmentsToPrefetch(fakeClient, { activeOnly: true })[0].then!(null)).toEqual([]);
  });
});
