import { expect, it } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { createMcpServer } from "../../src/server.js";
import { runtime } from "./fixtures.js";
import { connectRaw } from "./raw-client.js";

const deletedPage = Array.from({ length: 1_000 }, (_, i) => ({ PostId: i + 1, IsDeleted: true }));
const older = { PostId: 1001, IsDeleted: false, Subject: "Visible thread" };
type Page = typeof deletedPage | 403 | 500;

async function read(pages: Page[], view: "forum" | "topic" = "topic", postFirst = false) {
  const seen: number[] = [];
  const rt = { ...runtime, apiClient: { ...runtime.apiClient, get: async (path: string) => {
    const url = new URL(path, "https://school.example");
    if (url.pathname.endsWith("/forums/11")) return { ForumId: 11, Name: "Forum" };
    if (url.pathname.endsWith("/topics/")) return [{ ForumId: 11, TopicId: 22, Name: "Topic", MustPostToParticipate: postFirst }];
    if (!url.pathname.endsWith("/topics/22/posts/")) throw new Error("Unexpected mock route " + path);
    const page = Number(url.searchParams.get("pageNumber") ?? 1);
    seen.push(page);
    const rows = pages[page - 1];
    if (!rows || typeof rows === "number") throw new ApiError(rows ?? 404, path, "Synthetic read failure");
    return rows;
  } } };
  const close: Array<() => Promise<void>> = [];
  try {
    const { request } = await connectRaw(createMcpServer(rt as unknown as typeof runtime), "2025-11-25", close);
    const { result, error } = await request("tools/call", { name: "get_discussions", arguments: { courseId: 1, forumId: 11, ...(view === "topic" ? { topicId: 22 } : {}) } });
    expect(error).toBeUndefined();
    if (result.isError) return { row: undefined, seen, error: true };
    const body = JSON.parse(result.content[0].text);
    return { row: view === "forum" ? body.topics[0] : body, seen, error: false };
  } finally { await Promise.all(close.map(f => f())); }
}

it.each(["topic", "forum"] as const)("finds an older visible post after two full deleted pages in the %s view", async view => {
  const { row, seen } = await read([deletedPage, deletedPage, [older]], view);
  expect(seen).toEqual([1, 2, 3]);
  expect(row).toMatchObject({ postCount: 1, posts: [{ postId: 1001 }] });
  expect(row.confirmedNone).toBeUndefined();
  expect(row.postsIncomplete).toBeUndefined();
});

it.each(["topic", "forum"] as const)("stops after three full deleted pages without declaring the %s empty", async view => {
  const { row, seen } = await read([deletedPage, deletedPage, deletedPage, [older]], view);
  expect(seen).toEqual([1, 2, 3]);
  expect(row).toMatchObject({ postCount: 0, posts: [], postsIncomplete: true });
  expect(row.confirmedNone).toBeUndefined();
  expect(row.notice).toMatch(/older posts were not checked/i);
});

it("keeps a normal first page to one read, and only confirms emptiness after a short page", async () => {
  const visible = await read([[...deletedPage.slice(1), older]]);
  expect(visible.seen).toEqual([1]);
  expect(visible.row.posts).toMatchObject([{ postId: 1001 }]);
  for (const pages of [[[]], [deletedPage.slice(1)], [deletedPage, []]]) {
    const { row, seen } = await read(pages);
    expect(seen).toHaveLength(pages.length);
    expect(row).toMatchObject({ confirmedNone: true, posts: [], postCount: 0 });
  }
  const restricted = await read([deletedPage, []], "topic", true);
  expect(restricted.row.confirmedNone).toBeUndefined();
  expect(restricted.row.notice).toMatch(/start a thread/);
});

it.each(["forum", "topic"] as const)("preserves a forbidden follow-up as unread in the %s view", async view => {
  const { row, seen } = await read([deletedPage, 403], view);
  expect(seen).toEqual([1, 2]);
  expect(row).toMatchObject({ posts: null, postCount: null, postsUnavailable: { status: 403 } });
  expect(row.confirmedNone).toBeUndefined();
});

it("does not turn a follow-up server error into an empty topic", async () => {
  const result = await read([deletedPage, 500]);
  expect(result).toMatchObject({ error: true, seen: [1, 2] });
});
