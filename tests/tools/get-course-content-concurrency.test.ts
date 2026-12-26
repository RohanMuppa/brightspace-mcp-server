import { describe, it, expect, vi } from "vitest";
import { moduleFields, moduleTree } from "./content-fixtures.js";
import { reverseReplies } from "./tool-fixtures.js";
import { ApiError } from "../../src/api/index.js";
import { registerGetCourseContent } from "../../src/tools/get-course-content.js";

/**
 * A course's modules used to be read one after another: about 25 round trips,
 * 1.8 s to 2.5 s on two real courses (2026-12-07). The reads are independent,
 * so they go out together, and the tree still comes back in listing order.
 */

const COURSE_ID = 1632232;
const mod = (id: number) => ({ ...moduleFields, Id: id, Title: `Module ${id}`, Type: 0 });
const topic = (id: number) => ({ ...moduleFields, Id: id, Title: `Topic ${id}`, Type: 1, TopicType: 1 });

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
  const raw = () => handler!({ courseId: COURSE_ID });
  return { raw, call: async () => JSON.parse((await raw()).content[0].text) };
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
    const { raw } = setup(roots.promise, read, Promise.reject(failure));
    const reply = raw();
    await new Promise<void>(resolve => setImmediate(resolve));
    roots.resolve([mod(1)]);
    expect((await reply).isError).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(read).not.toHaveBeenCalled();
  });

  it("has every module's structure request in flight before any answers, and keeps listing order", async () => {
    const ids = [1, 2, 3, 4, 5];
    const replies = reverseReplies(ids);
    const { read } = moduleTree(COURSE_ID, ids.map(mod), async (moduleId) => {
      await replies.wait(moduleId);
      return [topic(moduleId * 100)];
    });

    const result = await read();

    expect(replies.started).toHaveLength(ids.length);
    expect(replies.answered).toEqual([5, 4, 3, 2, 1]);
    const list = result.contentTree;
    expect(list.map((m: any) => m.id)).toEqual(ids);
    expect(list.map((m: any) => m.children[0].id)).toEqual(ids.map((id) => id * 100));
  }, 2000);

  it("keeps a module whose structure could not be read next to modules that were", async () => {
    const { read } = moduleTree(COURSE_ID, [mod(1), mod(2), mod(3)], async (moduleId) => {
      if (moduleId === 2) throw new ApiError(403, "/x", "Forbidden");
      return [topic(moduleId * 100)];
    });

    const result = await read();
    const list = result.contentTree;
    expect(list.map((m: any) => m.id)).toEqual([1, 2, 3]);
    expect(list[1].children).toBeNull();
    expect(list[1].childrenUnavailable.status).toBe(403);
    expect(list[0].children).toHaveLength(1);
    expect(list[2].children).toHaveLength(1);
  });
});

