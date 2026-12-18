/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { GetDiscussionsSchema } from "./schemas.js";
import { toolResponse, errorResponse, isAuthUnavailable } from "./tool-helpers.js";
import { convertHtmlToMarkdown } from "../utils/html-converter.js";
import { log } from "../utils/logger.js";
import { discussionUrl } from "../utils/deep-links.js";

// D2L Discussion API response types
export interface D2LForum {
  ForumId: number;
  Name: string;
  Description: { Text: string; Html: string } | null;
  StartDate: string | null;
  EndDate: string | null;
  IsLocked: boolean;
  IsHidden: boolean;
  AllowAnonymous: boolean;
  RequiresApproval: boolean;
}

export interface D2LTopic {
  ForumId: number;
  TopicId: number;
  Name: string;
  Description: { Text: string; Html: string } | null;
  StartDate: string | null;
  EndDate: string | null;
  DueDate: string | null;
  IsLocked: boolean;
  IsHidden: boolean;
  AllowAnonymousPosts: boolean;
  MustPostToParticipate: boolean;
  RequiresApproval: boolean;
  ScoreOutOf: number | null;
}

interface D2LPost {
  ForumId: number;
  TopicId: number;
  PostId: number;
  ThreadId: number;
  ParentPostId: number | null;
  Subject: string;
  Message: { Text: string; Html: string };
  PostingUserId: number | null;
  PostingUserDisplayName: string;
  DatePosted: string;
  IsAnonymous: boolean;
  IsDeleted: boolean;
  LastEditedDate: string | null;
  ReplyPostIds: number[];
  WordCount: number;
  AttachmentCount: number;
  IsRead: boolean;
}

/**
 * A forum or topic description as a reader should see it. D2L's RichText.Text
 * is only "the plaintext form of the text": it has no link targets, and the
 * API does not promise it is present or equal to Html. So Html leads (as
 * markdown, keeping links), and Text is the fallback when Html is missing or
 * converts to nothing. Shared with search_course so it searches the same text.
 *
 * **Why:** #481. Forum descriptions came back without their links, and a
 * description held only in Html came back empty from the course-wide list.
 */
export function richTextDescription(
  description: { Text?: string | null; Html?: string | null } | null | undefined
): string | null {
  if (!description) return null;
  const markdown = description.Html ? convertHtmlToMarkdown(description.Html).markdown.trim() : "";
  return markdown || (description.Text ?? null);
}

/**
 * Fetch a course's discussion forums. Shared with search_course so both
 * tools hit the same endpoint (and cache entry) instead of duplicating it.
 */
export async function fetchForums(
  apiClient: D2LApiClient,
  courseId: number
): Promise<D2LForum[]> {
  const forumsPath = apiClient.le(courseId, "/discussions/forums/");
  return apiClient.get<D2LForum[]>(forumsPath, {
    ttl: DEFAULT_CACHE_TTLS.courseContent,
  });
}

/**
 * Fetch the topics for a single forum. Shared with search_course, same
 * reasoning as fetchForums above.
 */
export async function fetchForumTopics(
  apiClient: D2LApiClient,
  courseId: number,
  forumId: number
): Promise<D2LTopic[]> {
  const topicsPath = apiClient.le(
    courseId,
    `/discussions/forums/${forumId}/topics/`
  );
  return apiClient.get<D2LTopic[]>(topicsPath, {
    ttl: DEFAULT_CACHE_TTLS.courseContent,
  });
}

export function registerGetDiscussions(server: McpServer, apiClient: D2LApiClient, baseUrl?: string): void {
  readTools(server).registerTool("get_discussions", {
    title: "Get Discussions",
    annotations: { readOnlyHint: true },
    inputSchema: GetDiscussionsSchema,
    description:
      "Fetch discussion board content for a course including forums, topics, and posts. Use this when the user asks about discussion boards, forum posts, class discussions, or wants to see what's been posted. Provide just courseId to list all forums and their topics. Add forumId to get topics and posts for a specific forum. Add both forumId and topicId to get recent visible posts in a specific discussion topic. If postsIncomplete is true, older posts were not checked. confirmedNone: true (with a notice) means Brightspace answered and there are none: tell the student there are none. A null topics or posts list with topicsUnavailable or postsUnavailable means it could not be read, never that it is empty.",
  },
  async ({ courseId, forumId, topicId }) => {
    diagnostic()?.begin(topicId !== undefined ? "topic" : forumId !== undefined ? "forum" : "overview", "forums");

    // topicId requires forumId
    if (topicId !== undefined && forumId === undefined) {
      return errorResponse(
        "topicId requires forumId. Provide both forumId and topicId to get posts for a specific topic.", "invalidInput"
      );
    }

    // Specific topic — get posts
    if (forumId !== undefined && topicId !== undefined) {
      return await getTopicPosts(apiClient, courseId, forumId, topicId, baseUrl);
    }

    // Specific forum — get its topics + posts
    if (forumId !== undefined) {
      return await getForumDetail(apiClient, courseId, forumId);
    }

    // All forums overview
    return await getForumsOverview(apiClient, courseId);
  });
}

/**
 * Added only when Brightspace answered and the list is empty, so a student is
 * told there are none instead of an empty list that could also mean a failed read.
 */
const confirmedNone = (what: string) => ({
  confirmedNone: true,
  notice: `Brightspace answered: ${what}. That is a real answer, not a failed read, so tell the student there are none.`,
});

/** An empty visible list need not mean that nobody has posted (see #560). */
function limitedPostsNotice(topic: D2LTopic): { notice: string } | undefined {
  if (topic.MustPostToParticipate) {
    return { notice: "No posts are visible to this account. Other threads may be hidden until you start a thread in this topic." };
  }
  if (topic.RequiresApproval) {
    return { notice: "No posts are visible to this account. Other posts may be waiting for approval." };
  }
}

/** Why one forum's topics or one topic's posts are missing from a multi-item view. */
interface SubListUnavailable {
  operation: "listTopics" | "listPosts";
  status: number | null;
  reason: string;
}

/**
 * Describe a failed per-item read, or rethrow it when the session itself is
 * unusable. A pending or expired sign-in fails every item the same way, and
 * must fail the call so the user is told to sign in, not shown a course
 * whose every forum looks empty.
 */
function subListUnavailable(
  error: unknown,
  operation: SubListUnavailable["operation"],
  what: "topics" | "posts"
): SubListUnavailable {
  if (isAuthUnavailable(error)) throw error;
  const status = typeof (error as any)?.status === "number" ? (error as any).status : null;
  const reason =
    status === 403
      ? `Brightspace refused this account's request for the ${what}. They may exist; open the discussion in a browser to see what this account can read.`
      : `Couldn't read the ${what}${status !== null ? ` (Brightspace answered ${status})` : ""}. They may exist; try again.`;
  return { operation, status, reason };
}

/**
 * Get all forums for a course with their topics (no posts).
 */
async function getForumsOverview(
  apiClient: D2LApiClient,
  courseId: number
): Promise<any> {
  const forums = await fetchForums(apiClient, courseId);

  const result = [];

  for (const forum of forums) {
    // Fetch topics for each forum. A failed read is reported as null with a
    // reason, never as [], so it can't pass for a forum with no topics.
    let topics: D2LTopic[] | null;
    let topicsUnavailable: SubListUnavailable | undefined;
    try {
      topics = await fetchForumTopics(apiClient, courseId, forum.ForumId);
    } catch (error) {
      diagnostic()?.caught("topics", error);
      topicsUnavailable = subListUnavailable(error, "listTopics", "topics");
      log("INFO", `get_discussions: Topics for forum ${forum.ForumId} unavailable`, error);
      topics = null;
    }

    result.push({
      forumId: forum.ForumId,
      name: forum.Name,
      description: richTextDescription(forum.Description),
      isLocked: forum.IsLocked,
      isHidden: forum.IsHidden,
      ...(topicsUnavailable ? { topicsUnavailable } : {}),
      topics: topics?.map((t) => ({
        topicId: t.TopicId,
        forumId: t.ForumId,
        name: t.Name,
        description: richTextDescription(t.Description),
        dueDate: t.DueDate,
        isLocked: t.IsLocked,
        isHidden: t.IsHidden,
        mustPostToParticipate: t.MustPostToParticipate,
        scoreOutOf: t.ScoreOutOf,
      })) ?? null,
    });
  }

  log(
    "INFO",
    `get_discussions: Retrieved ${forums.length} forums for course ${courseId}`
  );

  return toolResponse({
    courseId,
    forumCount: result.length,
    forums: result,
    ...(result.length === 0 ? confirmedNone("this course has no discussion forums") : {}),
  });
}

/**
 * Get a specific forum with its topics and posts.
 */
async function getForumDetail(
  apiClient: D2LApiClient,
  courseId: number,
  forumId: number
): Promise<any> {
  // Fetch forum info
  const forumPath = apiClient.le(
    courseId,
    `/discussions/forums/${forumId}`
  );
  const forum = await apiClient.get<D2LForum>(forumPath, {
    ttl: DEFAULT_CACHE_TTLS.courseContent,
  });

  // Fetch topics
  const topicsPath = apiClient.le(
    courseId,
    `/discussions/forums/${forumId}/topics/`
  );
  diagnostic()?.step("topics");
  const topics = await apiClient.get<D2LTopic[]>(topicsPath, {
    ttl: DEFAULT_CACHE_TTLS.courseContent,
  });

  // Fetch posts for each topic
  const topicsWithPosts = [];
  for (const topic of topics) {
    // A failed posts read is reported as null with a reason, never as an
    // empty thread, matching the single-topic view.
    let page: Awaited<ReturnType<typeof readRecentPosts>> | null;
    let postsUnavailable: SubListUnavailable | undefined;
    try {
      const postsPath = apiClient.le(
        courseId,
        `/discussions/forums/${forumId}/topics/${topic.TopicId}/posts/`
      );
      page = await readRecentPosts(apiClient, postsPath);
    } catch (error) {
      diagnostic()?.caught("posts", error);
      postsUnavailable = subListUnavailable(error, "listPosts", "posts");
      log("INFO", `get_discussions: Posts for topic ${topic.TopicId} unavailable`, error);
      page = null;
    }

    topicsWithPosts.push({
      topicId: topic.TopicId,
      name: topic.Name,
      description: richTextDescription(topic.Description),
      dueDate: topic.DueDate,
      isLocked: topic.IsLocked,
      mustPostToParticipate: topic.MustPostToParticipate,
      scoreOutOf: topic.ScoreOutOf,
      postCount: page?.posts.length ?? null,
      posts: page?.posts ?? null,
      ...(page?.incomplete ?? (page?.posts.length === 0 ? limitedPostsNotice(topic) : {})),
      ...(postsUnavailable ? { postsUnavailable } : {}),
    });
  }

  log(
    "INFO",
    `get_discussions: Retrieved forum ${forumId} with ${topics.length} topics for course ${courseId}`
  );

  return toolResponse({
    courseId,
    forum: {
      forumId: forum.ForumId,
      name: forum.Name,
      description: richTextDescription(forum.Description),
      isLocked: forum.IsLocked,
      isHidden: forum.IsHidden,
    },
    topicCount: topicsWithPosts.length,
    topics: topicsWithPosts,
    ...(topicsWithPosts.length === 0 ? confirmedNone("this forum has no discussion topics") : {}),
  });
}

/**
 * Fetch one topic's metadata. The forum's topic list comes first: it is the
 * route get_discussions already lists topics from (and caches), and some
 * tenants refuse a student the per-topic route for a topic that list shows
 * (#364). The per-topic route is the fallback for a topic the list omits or
 * a list the tenant refuses.
 */
async function fetchTopic(
  apiClient: D2LApiClient,
  courseId: number,
  forumId: number,
  topicId: number
): Promise<D2LTopic> {
  try {
    const listed = (await fetchForumTopics(apiClient, courseId, forumId)).find(
      (t) => t.TopicId === topicId
    );
    if (listed) return listed;
  } catch (error) {
    log("DEBUG", `Topic list for forum ${forumId} unavailable, trying topic ${topicId} directly`, error);
  }

  const topicPath = apiClient.le(
    courseId,
    `/discussions/forums/${forumId}/topics/${topicId}`
  );
  return apiClient.get<D2LTopic>(topicPath, {
    ttl: DEFAULT_CACHE_TTLS.courseContent,
  });
}

/**
 * Get all posts for a specific topic. A posts read the tenant refuses (403)
 * still returns the topic, with posts null and postsUnavailable naming the
 * failed step, so a permission restriction never reads as "no posts".
 */
async function getTopicPosts(
  apiClient: D2LApiClient,
  courseId: number,
  forumId: number,
  topicId: number,
  baseUrl: string | undefined
): Promise<any> {
  diagnostic()?.step("topics");
  const topic = await fetchTopic(apiClient, courseId, forumId, topicId);

  const postsPath = apiClient.le(
    courseId,
    `/discussions/forums/${forumId}/topics/${topicId}/posts/`
  );
  let page: Awaited<ReturnType<typeof readRecentPosts>>;
  try {
    diagnostic()?.step("posts");
    page = await readRecentPosts(apiClient, postsPath);
  } catch (error: any) {
    if (error?.status !== 403) throw error;
    diagnostic()?.partial("posts", "permission");
    log("INFO", `get_discussions: Posts for topic ${topicId} in forum ${forumId} refused (403)`);
    return toolResponse({
      courseId,
      forumId,
      topic: formatTopic(topic),
      postCount: null,
      posts: null,
      postsUnavailable: {
        operation: "listPosts",
        status: 403,
        reason:
          "Brightspace refused this account's request for the topic's posts. The posts may exist; open the topic in a browser to see what this account can read.",
        url: baseUrl ? discussionUrl(baseUrl, courseId, topicId) : null,
      },
    });
  }

  const formatted = page.posts;

  log(
    "INFO",
    `get_discussions: Retrieved ${formatted.length} posts for topic ${topicId} in forum ${forumId}`
  );

  return toolResponse({
    courseId,
    forumId,
    topic: formatTopic(topic),
    postCount: formatted.length,
    posts: formatted,
    ...(page.incomplete ?? (formatted.length === 0 ? limitedPostsNotice(topic) ?? confirmedNone("this topic has no posts") : {})),
  });
}

// The posts route defaults to 1,000 newest rows, including deleted posts for
// accounts allowed to see them. A full deleted page cannot prove a topic empty.
const POSTS_PAGE_SIZE = 1_000;
const MAX_POST_PAGES = 3;
async function readRecentPosts(apiClient: D2LApiClient, path: string) {
  for (let page = 1; page <= MAX_POST_PAGES; page++) {
    const raw = await apiClient.get<D2LPost[]>(page === 1 ? path : `${path}?pageNumber=${page}`, {
      ttl: DEFAULT_CACHE_TTLS.announcements,
    });
    const posts = formatPosts(raw);
    if (posts.length || raw.length < POSTS_PAGE_SIZE) return { posts };
  }
  diagnostic()?.partial("posts", "truncated");
  return {
    posts: [],
    incomplete: { postsIncomplete: true, notice: "Only deleted posts were found in the first three pages. Older posts were not checked; this topic may still have visible posts." },
  };
}

function formatTopic(topic: D2LTopic) {
  return {
    topicId: topic.TopicId,
    name: topic.Name,
    description: richTextDescription(topic.Description),
    dueDate: topic.DueDate,
    isLocked: topic.IsLocked,
    mustPostToParticipate: topic.MustPostToParticipate,
    scoreOutOf: topic.ScoreOutOf,
  };
}

/**
 * Format posts into a clean thread structure.
 */
function formatPosts(posts: D2LPost[]): any[] {
  return posts
    .filter((p) => !p.IsDeleted)
    .map((p) => ({
      postId: p.PostId,
      threadId: p.ThreadId,
      parentPostId: p.ParentPostId,
      subject: p.Subject,
      message: p.Message?.Html
        ? convertHtmlToMarkdown(p.Message.Html).markdown
        : p.Message?.Text ?? "",
      author: p.IsAnonymous ? "Anonymous" : p.PostingUserDisplayName,
      datePosted: p.DatePosted,
      lastEditedDate: p.LastEditedDate,
      replyCount: p.ReplyPostIds?.length ?? 0,
      wordCount: p.WordCount,
      attachmentCount: p.AttachmentCount,
      isRead: p.IsRead,
    }))
    .sort(
      (a, b) =>
        new Date(a.datePosted).getTime() - new Date(b.datePosted).getTime()
    );
}
