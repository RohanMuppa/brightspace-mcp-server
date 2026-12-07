import { describe, it, expect } from "vitest";
import { fetchCourseAssignments } from "../../src/tools/get-assignments.js";

/**
 * A course's folders used to be read one after another, and only once the
 * slowest of the course's other routes (the table of contents) had answered.
 * All 13 of one student's courses took 17.5 s that way (2026-12-07). The reads
 * are independent, so each folder's goes out as soon as the folder list lands,
 * and the answer keeps the order D2L listed the folders in.
 */

const folder = (id: number, extra: Record<string, unknown> = {}) =>
  ({ Id: id, Name: `Folder ${id}`, IsHidden: false, GroupTypeId: null, ...extra });

function client(folders: unknown[], opts: { toc?: () => Promise<unknown> } = {}) {
  const startedSubmissions: number[] = [];
  const submissionAnswered: number[] = [];
  let release!: () => void;
  const everyFolderAsked = new Promise<void>((resolve) => { release = resolve; });
  const expected = (folders as Array<{ IsHidden: boolean }>).filter((f) => !f.IsHidden).length;
  return {
    startedSubmissions,
    submissionAnswered,
    api: {
      le: (course: number, path: string) => `/d2l/api/le/1.0/${course}${path}`,
      lp: (path: string) => `/d2l/api/lp/1.0${path}`,
      get: async (path: string) => {
        if (path.endsWith("/dropbox/folders/")) return folders;
        if (path.includes("/content/toc")) return opts.toc ? opts.toc() : { Modules: [] };
        const submissions = path.match(/\/dropbox\/folders\/(\d+)\/submissions\/mysubmissions\//);
        if (submissions) {
          const id = Number(submissions[1]);
          startedSubmissions.push(id);
          if (startedSubmissions.length === expected) release();
          await everyFolderAsked;
          // Later folders answer first.
          await new Promise((resolve) => setTimeout(resolve, (10 - id) * 3));
          submissionAnswered.push(id);
          return [];
        }
        if (path.includes("/feedback/myFeedback/")) return null;
        return [];
      },
    },
  };
}

describe("get_assignments reads a course's folders together", () => {
  it("has every folder's submission read in flight before any answers, and keeps listing order", async () => {
    const { api, startedSubmissions, submissionAnswered } = client([folder(1), folder(2), folder(3), folder(4)]);

    const result = await fetchCourseAssignments(api as any, 7);

    expect(startedSubmissions.sort()).toEqual([1, 2, 3, 4]);
    expect(submissionAnswered).toEqual([4, 3, 2, 1]);
    expect(result.filter((a: any) => a.type === "assignment").map((a: any) => a.id)).toEqual([1, 2, 3, 4]);
  }, 2000);

  it("does not wait for the table of contents before reading folders", async () => {
    let releaseToc!: () => void;
    const tocGate = new Promise<void>((resolve) => { releaseToc = resolve; });
    const { api, submissionAnswered } = client([folder(1), folder(2)], {
      toc: async () => { await tocGate; return { Modules: [] }; },
    });

    const pending = fetchCourseAssignments(api as any, 7);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(submissionAnswered).toEqual([2, 1]);
    releaseToc();

    expect((await pending).map((a: any) => a.id)).toEqual([1, 2]);
  }, 2000);

  it("leaves a hidden folder out and keeps it from resurfacing as a gradebook row", async () => {
    const { api } = client([folder(1), folder(2, { IsHidden: true }), folder(3)]);
    const base = api.get;
    api.get = async (path: string) => {
      if (path.endsWith("/grades/")) {
        return [{ Id: 902, Name: "Folder 2", GradeType: "Numeric", AssociatedTool: { ToolId: 1, ToolItemId: 2 } }];
      }
      return base(path);
    };

    const result = await fetchCourseAssignments(api as any, 7);

    expect(result.map((a: any) => a.id)).toEqual([1, 3]);
  }, 2000);
});
