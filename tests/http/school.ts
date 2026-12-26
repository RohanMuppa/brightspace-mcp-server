import { vi } from "vitest";
import type { AppConfig } from "../../src/types/index.js";
import { versions } from "../api/fixtures.js";

export const BASE_URL = "https://fake-brightspace.test";

export const school = (sessionDir = "unused-session-dir"): AppConfig => ({
  baseUrl: BASE_URL,
  sessionDir,
  tokenTtl: 3600,
  headless: true,
  courseFilter: { activeOnly: true },
});

export const baseConfig = (sessionDir?: string) => ({ ...school(sessionDir), envAccessToken: "fake-upstream-token" });

const enrollment = (id: number) => ({
  OrgUnit: { Id: id, Name: `Course ${id}`, Code: `C${id}` },
  Access: { ClasslistRoleName: "Student", IsActive: true, CanAccess: true, StartDate: null, EndDate: null, LastAccessed: null },
});

const courseList = (...ids: number[]) =>
  Response.json({ Items: ids.map(enrollment), PagingInfo: { HasMoreItems: false, Bookmark: null } });

export function stubVersions(onPost?: (init: RequestInit) => void) {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = String(input instanceof Request ? input.url : input);
    // A fake sign-in never gets a token, so only discovery reaches Brightspace.
    if (target.startsWith(BASE_URL)) return Response.json(versions("1.56", "1.91"));
    if (init?.method === "POST") onPost?.(init);
    return realFetch(input, init);
  });
}

export function stubSchool() {
  const upstream: string[] = [];
  const enrollments = vi.fn(async () => courseList(1, 2));
  function hold(course: number) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    enrollments.mockImplementation(async () => {
      await gate;
      return courseList(course);
    });
    return release;
  }

  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(BASE_URL)) return realFetch(input, init);
    upstream.push(url);
    if (url === BASE_URL + "/d2l/api/versions/") return Response.json(versions("1.56", "1.91"));
    if (url.includes("/enrollments/myenrollments/")) return enrollments();
    return Response.json({ message: "not found" }, { status: 404 });
  });
  return { upstream, hold, enrollments };
}

