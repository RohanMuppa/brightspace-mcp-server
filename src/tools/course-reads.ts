import type { EnrollmentItem } from "../api/enrollments.js";
import { log } from "../utils/logger.js";
import { authPendingNotice, isAuthUnavailable, throwIfCredentialRejected } from "./tool-helpers.js";

const subjects = { get_announcements: "announcements", get_assignments: "assignments", get_my_grades: "grades" };
type Tool = keyof typeof subjects;
interface Course { courseId: number; courseName: string }
interface Pending extends Course { authError: unknown }
export interface UnreadCourse extends Course { status: number | null }

/**
 * Start all reads together. Keep enrollment order even when a slow course
 * answers last. A failed read must never look like a course with nothing
 * posted (#447, #456) or no grades (#245).
 */
export async function readCourses<T>(
  tool: Tool,
  items: EnrollmentItem[],
  read: (course: Course, index: number) => Promise<T>,
) {
  const refs = items.map(({ OrgUnit }) => ({ courseId: OrgUnit.Id, courseName: OrgUnit.Name }));
  const results = await Promise.allSettled(refs.map(read));
  const courses: T[] = [];
  const pending: Pending[] = [];
  const unreadCourses: UnreadCourse[] = [];
  const unavailableCourseIds: number[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      courses.push(result.value);
      continue;
    }
    const course = refs[index];
    const label = `${course.courseId} (${course.courseName})`;
    const error = result.reason;
    const status = typeof error?.status === "number" ? error.status : null;
    unavailableCourseIds.push(course.courseId);
    if (status !== 403 && isAuthUnavailable(error)) {
      log("DEBUG", `${tool}: sign-in pending for course ${label}`);
      pending.push({ ...course, authError: error });
      continue;
    }
    unreadCourses.push({ ...course, status });
    if (status === 403 && tool !== "get_assignments") {
      const reason = tool === "get_my_grades" ? "grade API access restricted" : "skipping";
      log("DEBUG", `${tool}: 403 Forbidden for course ${label} - ${reason}`);
    } else if (tool === "get_my_grades") {
      log("DEBUG", `${tool}: grades unavailable for course ${label}`, error);
    } else {
      log("INFO", `${tool}: could not read course ${label}`, error);
    }
  }
  return { courses, pending, unreadCourses, unavailableCourseIds };
}

export function pendingNotice(tool: Tool, pending: Pending[]): string {
  const { authError } = pending[0];
  throwIfCredentialRejected(authError);
  return `Sign-in to Brightspace is still in progress, so ${subjects[tool]} for ` +
    `${pending.length} course(s) (${pending.map((c) => c.courseId).join(", ")}) could not be ` +
    `fetched yet. ${authPendingNotice(authError)} Call ${tool} again once sign-in finishes.`;
}

