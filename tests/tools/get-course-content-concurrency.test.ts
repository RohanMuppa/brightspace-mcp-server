import { describe, it, expect } from "vitest";
import { moduleFields, moduleTree } from "./content-fixtures.js";
import { ApiError } from "../../src/api/index.js";

/**
 * A course's modules used to be read one after another: about 25 round trips,
 * 1.8 s to 2.5 s on two real courses (2026-12-07). The reads are independent,
 * so they go out together, and the tree still comes back in listing order.
 */

const COURSE_ID = 1632232;
const mod = (id: number) => ({ ...moduleFields, Id: id, Title: `Module ${id}`, Type: 0 });
const topic = (id: number) => ({ ...moduleFields, Id: id, Title: `Topic ${id}`, Type: 1, TopicType: 1 });

describe("get_course_content reads sibling modules together", () => {
  it("has every module's structure request in flight before any answers, and keeps listing order", async () => {
    const ids = [1, 2, 3, 4, 5];
    let started = 0;
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => { release = resolve; });
    const { read } = moduleTree(COURSE_ID, ids.map(mod), async (moduleId) => {
      if (++started === ids.length) release();
      await allStarted;
      // Later modules answer first.
      await new Promise((resolve) => setTimeout(resolve, (ids.length - moduleId) * 5));
      return [topic(moduleId * 100)];
    });

    const result = await read();

    expect(started).toBe(ids.length);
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
