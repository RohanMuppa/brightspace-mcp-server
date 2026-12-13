import { describe, expect, it } from "vitest";
import { registerGetCourseContent } from "../../src/tools/get-course-content.js";

const mod = (Id: number, Structure?: unknown[]) => ({
  Id, Title: `Module ${Id}`, Type: 0, Structure, LastModifiedDate: "2025-01-01T00:00:00Z",
});
const file = (Id: number) => ({ Id, Title: `File ${Id}`, Type: 1, TopicType: 1 });

async function read(roots: unknown[], structures: Record<number, unknown[] | Error>, args = {}) {
  const reads: number[] = [];
  const client = {
    le: (_course: number, path: string) => path,
    async get(path: string) {
      if (path === "/content/userprogress/") return [];
      if (path === "/content/root/") return roots;
      const id = Number(path.match(/modules\/(\d+)\/structure/)![1]);
      reads.push(id);
      const result = structures[id];
      if (result instanceof Error) throw result;
      return result;
    },
  };
  let handler: (args: unknown) => Promise<any>;
  const server = {
    registerTool(_name: string, _metadata: unknown, fn: typeof handler) { handler = fn; },
  };
  registerGetCourseContent(server as any, client as any);
  const reply = await handler!({ courseId: 101, ...args });
  return { ...JSON.parse(reply.content[0].text), reads };
}

describe("get_course_content depth limits (#542)", () => {
  const files = Array.from({ length: 22 }, (_, i) => file(200 + i));
  const course = {
    1: [mod(2), ...Array.from({ length: 111 }, (_, i) => file(10 + i))],
    2: [mod(3, files)],
    3: files,
  };

  it("marks the omitted subtree and partial counts without reading beyond maxDepth", async () => {
    const result = await read([mod(1)], course, { maxDepth: 2 });
    expect(result.reads).toEqual([1, 2]);
    expect(result).toMatchObject({ topicCount: 111, moduleCount: 3 });
    const root = result.contentTree[0];
    expect(root).not.toHaveProperty("truncated");
    expect(root.children[0].children[0]).toMatchObject({ id: 3, children: [], truncated: true });
    expect(result.truncated).toBe(true);
    expect(result.notice).toMatch(/topicCount.*moduleCount/);
    expect(result.notice).toMatch(/without maxDepth/);
  });

  it.each([undefined, 3])("returns all 133 topics when the tree fits (maxDepth %s)", async maxDepth => {
    const result = await read([mod(1)], course, { maxDepth });
    expect(result.reads).toEqual([1, 2, 3]);
    expect(result).toMatchObject({ topicCount: 133, moduleCount: 3 });
    expect(result.contentTree[0].children[0].children[0].children).toHaveLength(22);
    expect(JSON.stringify(result)).not.toContain("truncated");
    expect(result).not.toHaveProperty("notice");
  });

  it("distinguishes skipped modules, empty lists and failed reads in a shallow outline", async () => {
    const result = await read([mod(1), mod(2), mod(3)], {
      1: [mod(4), mod(5, [file(6)]), mod(7, [])],
      2: [],
      3: Object.assign(new Error("Forbidden"), { status: 403 }),
    }, { maxDepth: 1 });
    const [root, empty, failed] = result.contentTree;
    expect(root.children.slice(0, 2)).toMatchObject([
      { id: 4, children: [], truncated: true },
      { id: 5, children: [], truncated: true },
    ]);
    expect(root.children[2]).toMatchObject({ id: 7, truncated: true });
    expect(empty.children).toEqual([]);
    expect(empty).not.toHaveProperty("truncated");
    expect(failed).toMatchObject({ children: null, childrenUnavailable: { status: 403 } });
    expect(failed).not.toHaveProperty("truncated");
    expect(result.notice).toContain("childrenUnavailable");
    expect(result.notice).toContain("maxDepth");
  });

  it("does not trust an empty embedded outline when the module itself was skipped", async () => {
    const structures = { 1: [mod(2, [])], 2: [file(10)] };
    const outline = await read([mod(1)], structures, { maxDepth: 1 });
    expect(outline.contentTree[0].children[0].truncated).toBe(true);
    const full = await read([mod(1)], structures);
    expect(full.topicCount).toBe(1);
    expect(full).not.toHaveProperty("truncated");
  });

  it("reports a failed expansion even if the outline embedded an empty list", async () => {
    const result = await read([mod(1)], {
      1: [mod(2, [])], 2: Object.assign(new Error("Offline"), { status: 503 }),
    }, { typeFilter: "file" });
    expect(result.contentTree[0].children[0]).toMatchObject({
      children: null, childrenUnavailable: { status: 503 },
    });
    expect(result.notice).toMatch(/couldn't be read/);
  });

  it("keeps a cutoff under title, type and date filters", async () => {
    const result = await read([mod(1)], course, {
      maxDepth: 1, moduleTitle: "Module 2", typeFilter: "file", modifiedSince: "2026-01-01T00:00:00Z",
    });
    expect(result.contentTree).toMatchObject([{ path: "Module 1 > Module 2", truncated: true }]);
    expect(result).toMatchObject({ topicCount: 0, moduleCount: 1, filteredOut: 0, truncated: true });
  });

  it("warns when a deeper title match may be outside the returned tree", async () => {
    const result = await read([mod(1)], course, { maxDepth: 1, moduleTitle: "Module 3" });
    expect(result.contentTree).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(result.notice).toMatch(/without maxDepth/);
  });

  it("marks the safety ceiling even without a requested maxDepth", async () => {
    const result = await read([mod(1)], { 1: [mod(1)] });
    let node = result.contentTree[0];
    while (node.children.length) node = node.children[0];
    expect(node.truncated).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.notice).not.toMatch(/without maxDepth/);
  });
});
