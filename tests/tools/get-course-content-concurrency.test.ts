import { describe, it, expect, vi } from "vitest";
import { registerGetCourseContent } from "../../src/tools/get-course-content.js";
import { ApiError } from "../../src/api/index.js";

/**
 * A course's modules used to be read one after another: about 25 round trips,
 * 1.8 s to 2.5 s on two real courses (2026-12-07). The reads are independent,
 * so they go out together, and the tree still comes back in listing order.
 */

const COURSE_ID = 1632232;
const base = {
  ShortTitle: null, Description: null, ModuleStartDate: null, ModuleEndDate: null,
  ModuleDueDate: null, IsHidden: false, IsLocked: false, LastModifiedDate: null,
};
const mod = (id: number) => ({ ...base, Id: id, Title: `Module ${id}`, Type: 0 });
const topic = (id: number) => ({ ...base, Id: id, Title: `Topic ${id}`, Type: 1, TopicType: 1 });

function setup(roots: unknown[] | Promise<unknown[]>, structureFor: (moduleId: number) => Promise<unknown> | unknown, progress: unknown = []) {
  const apiClient = {
    le: (orgUnitId: number, p: string) => `/d2l/api/le/1.0/${orgUnitId}${p}`,
    get: vi.fn(async (path: string) => {
      if (path.endsWith("/content/userprogress/")) return progress;
      if (path.endsWith("/content/root/")) return roots;
      const m = path.match(/\/content\/modules\/(\d+)\/structure\//);
      if (m) return structureFor(Number(m[1]));
      return [];
    }),
  };
  let handler: (args: unknown) => Promise<any>;
  const server = { registerTool: (_n: string, _m: unknown, fn: (args: unknown) => Promise<any>) => { handler = fn; } };
  registerGetCourseContent(server as any, apiClient as any);
  return { call: async () => JSON.parse((await handler!({ courseId: COURSE_ID })).content[0].text), apiClient };
}

describe("get_course_content reads sibling modules together", () => {
  it("reads modules while completion data is pending and applies it before answering", async () => {
    const progress = Promise.withResolvers<unknown[]>();
    const read = vi.fn(() => [topic(10)]);
    const { call } = setup([mod(1)], read, progress.promise);
    const result = call();
    await new Promise<void>(resolve => setImmediate(resolve));
    const started = read.mock.calls.length;
    progress.resolve([{ ContentObjectId: 10, IsRead: true }]);
    const { contentTree } = await result;
    expect(started).toBe(1);
    expect(contentTree[0].children[0]).toMatchObject({ id: 10, isCompleted: true });
  });

  it("stops scheduling module reads after progress reports that sign-in failed", async () => {
    const roots = Promise.withResolvers<unknown[]>();
    const read = vi.fn(() => [topic(10)]);
    const failure = new ApiError(401, "/content/userprogress/", "Session expired");
    const { apiClient } = setup(roots.promise, read, Promise.reject(failure));
    const registerTool = vi.fn();
    registerGetCourseContent({ registerTool } as never, apiClient as never);
    const reply = registerTool.mock.calls[0][2]({ courseId: COURSE_ID });
    await new Promise<void>(resolve => setImmediate(resolve));
    roots.resolve([mod(1)]);
    expect((await reply).isError).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(read).not.toHaveBeenCalled();
  });

  it("has every module's structure request in flight before any answers, and keeps listing order", async () => {
    const ids = [1, 2, 3, 4, 5];
    let started = 0;
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => { release = resolve; });
    const { call } = setup(ids.map(mod), async (moduleId) => {
      if (++started === ids.length) release();
      await allStarted;
      // Later modules answer first.
      await new Promise((resolve) => setTimeout(resolve, (ids.length - moduleId) * 5));
      return [topic(moduleId * 100)];
    });

    const result = await call();

    expect(started).toBe(ids.length);
    const list = result.contentTree;
    expect(list.map((m: any) => m.id)).toEqual(ids);
    expect(list.map((m: any) => m.children[0].id)).toEqual(ids.map((id) => id * 100));
  }, 2000);

  it("keeps a module whose structure could not be read next to modules that were", async () => {
    const { call } = setup([mod(1), mod(2), mod(3)], async (moduleId) => {
      if (moduleId === 2) throw new ApiError(403, "/x", "Forbidden");
      return [topic(moduleId * 100)];
    });

    const result = await call();
    const list = result.contentTree;
    expect(list.map((m: any) => m.id)).toEqual([1, 2, 3]);
    expect(list[1].children).toBeNull();
    expect(list[1].childrenUnavailable.status).toBe(403);
    expect(list[0].children).toHaveLength(1);
    expect(list[2].children).toHaveLength(1);
  });
});
