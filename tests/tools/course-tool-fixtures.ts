import { beforeEach, afterEach, vi } from "vitest";
import { captureTool, courseClient, le, lp } from "./tool-fixtures.js";
export { captureTool, le, parse as body } from "./tool-fixtures.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import type { AppConfig } from "../../src/types/index.js";
import type { registerGetAssignments } from "../../src/tools/get-assignments.js";

export const BASE = "https://brightspace.example.edu";
export const COURSE_A = { Id: 101, Name: "CS 180", Code: "cs180" };
export const COURSE_B = { Id: 202, Name: "MA 261", Code: "ma261" };
export const NOW = new Date("2026-09-02T12:00:00.000Z");
export const daysFromNow = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();

export function useCourseClock() {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => { vi.useRealTimers(); });
}

export const enrollmentItem = (OrgUnit: typeof COURSE_A, IsActive = true) => ({
  OrgUnit: { ...OrgUnit }, Access: { ClasslistRoleName: "Student", IsActive, LastAccessed: null },
});
export const enrollments = (...courses: Array<typeof COURSE_A>) => ({
  Items: courses.map((course) => enrollmentItem(course)),
});
export const enrollmentPage = (course: typeof COURSE_A, active: boolean, bookmark?: string) => ({
  Items: [enrollmentItem(course, active)],
  PagingInfo: { HasMoreItems: bookmark !== undefined, Bookmark: bookmark ?? "" },
});

export const bookmarkedEnrollments = (path: string) => path.includes("bookmark=")
  ? { ...enrollments(COURSE_B), PagingInfo: { HasMoreItems: false } }
  : enrollmentPage(COURSE_A, true, "page-2");

// D2L filters server-side, so isActive=true really does hide COURSE_B.
export const filteredEnrollments = (path: string) => path.includes("isActive=true")
  ? enrollments(COURSE_A)
  : { Items: [enrollmentItem(COURSE_A), enrollmentItem(COURSE_B, false)] };

export const withFilter = (filter: Partial<AppConfig["courseFilter"]> = {}) => ({
  baseUrl: BASE, sessionDir: "/tmp/nope", tokenTtl: 3600, headless: true,
  courseFilter: { activeOnly: true, ...filter },
} as AppConfig);

export const mfaPending = () => new AuthProcessError("mfaPending", "MFA approval pending");
export const forbidden = () => Object.assign(new Error("Forbidden"), { status: 403 });
export const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });
export const notice = (result: any): string => result.content[1].text;
export type Responder = (path: string) => unknown;

export function courseTool(register: typeof registerGetAssignments, globalCalendar = false) {
  return (respond: Responder, config = withFilter()) => {
    const { requested, get } = courseClient(respond);
    const apiClient = {
      lp, le, get,
      ...(globalCalendar && { leGlobal: (path: string) => `/d2l/api/le/1.0${path}` }),
    };
    const tool = captureTool(server => register(server, apiClient as any, config));
    return { ...tool, requested, apiClient };
  };
}
