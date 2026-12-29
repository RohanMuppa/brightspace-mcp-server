import { describe, expect, it } from "vitest";
import { createMcpServer } from "../../src/server.js";
import { connectRaw } from "./raw-client.js";
import { runtime } from "./fixtures.js";

describe("discussion topic post visibility over MCP", () => {
  it.each([
    { restricted: true, moderated: false, posts: [], view: "topic" },
    { restricted: true, moderated: false, posts: [], view: "forum" },
    { restricted: false, moderated: false, posts: [], view: "topic" },
    { restricted: false, moderated: true, posts: [], view: "topic" },
    { restricted: false, moderated: true, posts: [], view: "forum" },
    { restricted: true, moderated: false, posts: [{ PostId: 7, IsDeleted: false }], view: "topic" },
  ])("distinguishes a $view with post-first=$restricted, moderated=$moderated and $posts", async ({ restricted, moderated, posts, view }) => {
    const forum = { ForumId: 11, Name: "Forum" };
    const topic = { ForumId: 11, TopicId: 22, Name: "Topic", MustPostToParticipate: restricted, RequiresApproval: moderated };
    const rt = { ...runtime, apiClient: { ...runtime.apiClient, get: async (url: string) => {
      if (url.endsWith("/topics/22/posts/")) return posts;
      if (url.endsWith("/topics/")) return [topic];
      if (url.endsWith("/forums/11")) return forum;
      throw new Error("Unexpected synthetic route " + url);
    } } };
    const close: Array<() => Promise<void>> = [];
    try {
      const { request } = await connectRaw(createMcpServer(rt as unknown as typeof runtime), "2025-11-25", close);
      const { error, result } = await request("tools/call", { name: "get_discussions", arguments: { courseId: 1, forumId: 11, ...(view === "topic" ? { topicId: 22 } : {}) } });
      expect(error).toBeUndefined();
      expect(result.isError).not.toBe(true);
      const answer = JSON.parse(result.content[0].text);
      const row = view === "topic" ? answer : answer.topics[0];
      expect(row.postCount).toBe(posts.length);
      expect(row.posts).toHaveLength(posts.length);
      if ((restricted || moderated) && !posts.length) {
        expect.soft(row.confirmedNone).not.toBe(true);
        expect(row.notice).toMatch(restricted ? /until you start a thread/i : /approval/i);
      } else if (!posts.length) {
        expect(row.confirmedNone).toBe(true);
      } else {
        expect(row.notice).toBeUndefined();
        expect(row.confirmedNone).toBeUndefined();
      }
    } finally {
      await Promise.all(close.map(fn => fn()));
    }
  });
});
