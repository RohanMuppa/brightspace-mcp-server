import { expect, it } from "vitest";
import { BASE, COURSE_A, COURSE_B, body, enrollmentPage, withFilter, type courseTool, type Responder } from "./course-tool-fixtures.js";

type Sample = [read: Responder, expected: unknown[]];
interface Cases {
  names: [paged: string, archived: string];
  args?: object;
  values: (payload: any) => unknown[];
  paged: Sample;
  archived: Sample;
  archivedPage: Responder;
  defaultRead?: { name: string; enrollments: Responder; work: Responder };
  lastPage?: () => unknown;
}

// Exercise each registered tool, not just the shared enrollment reader. The rows and
// projections stay tool-specific: a list of deadlines is not a grades response.
export function enrollmentReadCases(setup: ReturnType<typeof courseTool>, cases: Cases) {
  const read = async (enroll: Responder, work: Responder, all = false) => {
    const config = all ? withFilter({ activeOnly: false }) : undefined;
    const { call, requested } = setup(path => path.includes("/enrollments/") ? enroll(path) : work(path), config);
    return { payload: body(await call(cases.args ?? {})), requested };
  };
  it(cases.names[0], async () => {
    const lastPage = cases.lastPage ?? (() => enrollmentPage(COURSE_B, true));
    const page = (path: string) => new URL(path, BASE).searchParams.has("bookmark")
      ? lastPage() : enrollmentPage(COURSE_A, true, "page-2");
    const { payload, requested } = await read(page, cases.paged[0]);
    const bookmarks = requested.filter(path => path.includes("/enrollments/")).map(path => new URL(path, BASE).searchParams.get("bookmark"));
    expect(bookmarks).toEqual([null, "page-2"]);
    expect(cases.values(payload)).toEqual(cases.paged[1]);
  });
  it(cases.names[1], async () => {
    const { payload, requested } = await read(cases.archivedPage, cases.archived[0], true);
    expect(requested[0]).not.toContain("isActive=true");
    expect(cases.values(payload)).toEqual(cases.archived[1]);
  });
  const defaultRead = cases.defaultRead;
  if (defaultRead) it(defaultRead.name, async () => {
    const { requested } = await read(defaultRead.enrollments, defaultRead.work);
    expect(requested[0]).toContain("isActive=true");
  });
}
