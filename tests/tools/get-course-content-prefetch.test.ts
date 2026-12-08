import { describe, it, expect, vi } from "vitest";
import { buildContentTree, type ContentObject } from "../../src/tools/get-course-content.js";

/**
 * The root listing embeds each module's immediate children. The walk reads
 * `/structure/` for every module, so the reads of the child modules are
 * started beside their parents' instead of after them. The tree must still be
 * built from the parents' own structure answers.
 */

const COURSE_ID = 1632232;

const base = {
  ShortTitle: null,
  Description: null,
  ModuleStartDate: null,
  ModuleEndDate: null,
  ModuleDueDate: null,
  IsHidden: false,
  IsLocked: false,
  LastModifiedDate: null,
};
const mod = (id: number, title: string, structure?: ContentObject[]): ContentObject =>
  ({ ...base, Id: id, Title: title, Type: 0, ...(structure ? { Structure: structure } : {}) }) as ContentObject;
const topic = (id: number, title: string): ContentObject =>
  ({ ...base, Id: id, Title: title, Type: 1, TopicType: 1 }) as ContentObject;

function setup(structures: Record<number, ContentObject[]>) {
  const started: number[] = [];
  const release = new Map<number, () => void>();
  // One promise per path, as the client's coalescing gives: a second read joins the first.
  const reads = new Map<number, Promise<ContentObject[]>>();
  const apiClient = {
    origin: "https://example.brightspace.com",
    le: (orgUnitId: number, p: string) => `/d2l/api/le/1.0/${orgUnitId}${p}`,
    get: vi.fn((path: string) => {
      const id = Number(path.match(/\/modules\/(\d+)\/structure\//)![1]);
      if (!reads.has(id)) {
        started.push(id);
        reads.set(id, new Promise<void>((resolve) => release.set(id, resolve)).then(() => structures[id] ?? []));
      }
      return reads.get(id)!;
    }),
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return { apiClient: apiClient as any, started, release, settle };
}

describe("get_course_content reads nested modules beside their parents", () => {
  const homeworks = [mod(21, "HW1"), mod(22, "HW2")];
  const roots = () => [mod(1, "Homeworks", homeworks), mod(2, "Labs", [topic(30, "lab pdf")])];
  const structures = { 1: homeworks, 2: [topic(30, "lab pdf")], 21: [topic(40, "hw1.pdf")], 22: [topic(41, "hw2.pdf")] };

  it("starts the child modules' reads while the parents' reads are still waiting", async () => {
    const { apiClient, started, release, settle } = setup(structures);

    const tree = buildContentTree(apiClient, COURSE_ID, roots(), new Map(), "all");
    await settle();

    expect(started.slice(0, 2)).toEqual([1, 2]);
    expect(started.sort()).toEqual([1, 2, 21, 22]);

    for (const done of release.values()) done();
    const built = await tree;
    expect(built[0].children.map((c: any) => [c.id, c.children.map((t: any) => t.id)])).toEqual([[21, [40]], [22, [41]]]);
  });

  it("builds the tree from each parent's own answer, not from the embedded copy", async () => {
    const { apiClient, release, settle } = setup({ ...structures, 1: [mod(21, "HW1"), mod(23, "HW3")], 23: [topic(42, "hw3.pdf")] });

    const tree = buildContentTree(apiClient, COURSE_ID, roots(), new Map(), "all");
    await settle();
    for (let round = 0; round < 3; round++) {
      for (const done of release.values()) done();
      await settle();
    }
    const built = await tree;

    expect(built[0].children.map((c: any) => c.id)).toEqual([21, 23]);
    expect(built[0].children[1].children.map((t: any) => t.id)).toEqual([42]);
  });

  it("sends no read the walk would not make: none under maxDepth 1, none for topics", async () => {
    const { apiClient, started, release, settle } = setup(structures);

    const tree = buildContentTree(apiClient, COURSE_ID, roots(), new Map(), "all", 1);
    await settle();
    expect(started.sort()).toEqual([1, 2]);

    for (const done of release.values()) done();
    await tree;
    expect(started.sort()).toEqual([1, 2]);
  });

  it("drops a failed read of a nested module and leaves the walk to report it", async () => {
    const calls: number[] = [];
    const apiClient = {
      origin: "https://example.brightspace.com",
      le: (orgUnitId: number, p: string) => `/d2l/api/le/1.0/${orgUnitId}${p}`,
      get: vi.fn(async (path: string) => {
        const id = Number(path.match(/\/modules\/(\d+)\/structure\//)![1]);
        calls.push(id);
        if (id === 21) throw Object.assign(new Error("locked"), { status: 403 });
        return structures[id as keyof typeof structures] ?? [];
      }),
    } as any;

    const built = await buildContentTree(apiClient, COURSE_ID, roots(), new Map(), "all");

    const hw1 = built[0].children.find((c: any) => c.id === 21);
    expect(hw1.children).toBeNull();
    expect(hw1.childrenUnavailable.status).toBe(403);
  });
});
