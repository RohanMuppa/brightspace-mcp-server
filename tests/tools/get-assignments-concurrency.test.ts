import { describe, it, expect } from "vitest";
import { fetchCourseAssignments } from "../../src/tools/get-assignments.js";
import { deferred, le, lp, reverseReplies } from "./tool-fixtures.js";

/**
 * A course's folders used to be read one after another, and only once the
 * slowest of the course's other routes (the table of contents) had answered.
 * All 13 of one student's courses took 17.5 s that way (2026-12-07). The reads
 * are independent, so each folder's goes out as soon as the folder list lands,
 * and the answer keeps the order D2L listed the folders in.
 */

const folder = (id: number, extra: Record<string, unknown> = {}) =>
  ({ Id: id, Name: `Folder ${id}`, IsHidden: false, GroupTypeId: null, ...extra });

function client(folders: ReturnType<typeof folder>[], opts: { toc?: Promise<void>; grades?: unknown[] } = {}) {
  const replies = reverseReplies(folders.filter(f => !f.IsHidden).map(f => f.Id));
  return {
    replies,
    api: {
      le, lp,
      get: async (path: string) => {
        if (path.endsWith("/dropbox/folders/")) return folders;
        if (path.endsWith("/grades/")) return opts.grades ?? [];
        if (path.includes("/content/toc")) {
          if (opts.toc) await opts.toc;
          return { Modules: [] };
        }
        const submissions = path.match(/\/dropbox\/folders\/(\d+)\/submissions\/mysubmissions\//);
        if (submissions) await replies.wait(Number(submissions[1]));
        if (path.includes("/feedback/myFeedback/")) return null;
        return [];
      },
    },
  };
}

describe("get_assignments reads a course's folders together", () => {
  it("has every folder's submission read in flight before any answers, and keeps listing order", async () => {
    const { api, replies } = client([folder(1), folder(2), folder(3), folder(4)]);

    const result = await fetchCourseAssignments(api as any, 7);

    expect(replies.started.sort()).toEqual([1, 2, 3, 4]);
    expect(replies.answered).toEqual([4, 3, 2, 1]);
    expect(result.filter((a: any) => a.type === "assignment").map((a: any) => a.id)).toEqual([1, 2, 3, 4]);
  }, 2000);

  it("does not wait for the table of contents before reading folders", async () => {
    const toc = deferred<void>();
    const { api, replies } = client([folder(1), folder(2)], { toc: toc.promise });

    const pending = fetchCourseAssignments(api as any, 7);
    await replies.finished;
    expect(replies.answered).toEqual([2, 1]);
    toc.resolve();

    expect((await pending).map((a: any) => a.id)).toEqual([1, 2]);
  }, 2000);

  it("leaves a hidden folder out and keeps it from resurfacing as a gradebook row", async () => {
    const { api } = client([folder(1), folder(2, { IsHidden: true }), folder(3)], {
      grades: [{ Id: 902, Name: "Folder 2", GradeType: "Numeric", AssociatedTool: { ToolId: 1, ToolItemId: 2 } }],
    });

    const result = await fetchCourseAssignments(api as any, 7);

    expect(result.map((a: any) => a.id)).toEqual([1, 3]);
  }, 2000);
});

