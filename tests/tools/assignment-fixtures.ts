import { vi } from "vitest";
import { fetchCourseAssignments } from "../../src/tools/get-assignments.js";
import { COURSE_A, le, notFound } from "./course-tool-fixtures.js";

export function readCourse(routes: Record<string, unknown>, baseUrl?: string) {
  const requested: string[] = [];
  const get = vi.fn(async (path: string) => {
    requested.push(path);
    for (const [suffix, response] of Object.entries(routes)) {
      if (!path.endsWith(suffix)) continue;
      if (response instanceof Error) throw response;
      return response;
    }
    throw notFound();
  });
  return fetchCourseAssignments({ le, get } as any, COURSE_A.Id, baseUrl)
    .then(assignments => ({ assignments, requested }));
}

