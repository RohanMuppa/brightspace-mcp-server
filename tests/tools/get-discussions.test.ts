import { describe, it, expect, vi } from "vitest";
import { registerGetDiscussions } from "../../src/tools/get-discussions.js";
import { captureTool, body as parse } from "./course-tool-fixtures.js";
import { ApiError } from "../../src/api/errors.js";

/**
 * get_discussions drops deleted posts from `posts`, so `postCount` must be
 * counted after that filter or it promises posts the response never shows.
 */

const COURSE_ID = 55;
const FORUM_ID = 30;
const TOPIC_ID = 40;

const LE_PREFIX = "/d2l/api/le/1.90";
const FORUM_PATH = `${LE_PREFIX}/${COURSE_ID}/discussions/forums/${FORUM_ID}`;
const TOPICS_PATH = `${FORUM_PATH}/topics/`;
const TOPIC_PATH = `${FORUM_PATH}/topics/${TOPIC_ID}`;
const POSTS_PATH = `${TOPIC_PATH}/posts/`;

const discussion = {
  ForumId: FORUM_ID, Description: null, StartDate: null, EndDate: null,
  IsLocked: false, IsHidden: false, RequiresApproval: false,
};
const FORUM = { ...discussion, Name: "General", AllowAnonymous: false };
const TOPIC = {
  ...discussion, TopicId: TOPIC_ID, Name: "Introductions", DueDate: null,
  AllowAnonymousPosts: false, MustPostToParticipate: false, ScoreOutOf: null,
};

const post = (id: number, isDeleted: boolean) => ({
  ForumId: FORUM_ID, TopicId: TOPIC_ID,
  PostId: id, ThreadId: id, ParentPostId: null,
  Subject: `Post ${id}`,
  Message: { Text: `Body ${id}`, Html: "" },
  PostingUserId: 1,
  PostingUserDisplayName: "Ada Lovelace",
  DatePosted: `2026-09-0${id}T12:00:00.000Z`,
  IsAnonymous: false,
  IsDeleted: isDeleted,
  LastEditedDate: null,
  ReplyPostIds: [],
  WordCount: 2,
  AttachmentCount: 0,
  IsRead: true,
});

const POSTS = [post(1, false), post(2, true), post(3, false)];

const TOPIC_ARGS = { courseId: COURSE_ID, forumId: FORUM_ID, topicId: TOPIC_ID };
const FORUM_ARGS = { courseId: COURSE_ID, forumId: FORUM_ID };

function setupWith(routes: Record<string, unknown>, baseUrl?: string) {
  const apiClient = {
    le: (id: number, p: string) => `${LE_PREFIX}/${id}${p}`,
    get: vi.fn(async (path: string) => {
      if (!(path in routes)) throw new Error(`Unexpected path requested: ${path}`);
      const value = routes[path];
      if (value instanceof Error) throw value;
      return value;
    }),
  };
  return captureTool(server => registerGetDiscussions(server, apiClient as any, baseUrl));
}

const withPosts = () => ({
  [FORUM_PATH]: FORUM, [TOPICS_PATH]: [TOPIC], [TOPIC_PATH]: TOPIC, [POSTS_PATH]: POSTS,
});

describe("get_discussions postCount", () => {
  it("counts only the non-deleted posts returned for a topic", async () => {
    const payload = parse(await setupWith(withPosts()).call(TOPIC_ARGS));

    expect(payload.posts.map((p: any) => p.postId)).toEqual([1, 3]);
    expect(payload.postCount).toBe(2);
  });

  it("counts only the non-deleted posts returned for each topic of a forum", async () => {
    const payload = parse(await setupWith(withPosts()).call(FORUM_ARGS));

    expect(payload.topics).toHaveLength(1);
    const [topic] = payload.topics;
    expect(topic.posts.map((p: any) => p.postId)).toEqual([1, 3]);
    expect(topic.postCount).toBe(2);
  });
});

/**
 * Issue #364: a student can list a topic through its forum's topic list yet be
 * refused the per-topic metadata route. The topic read must take its metadata
 * from the list it was found in, and a refused posts read must come back as
 * partial coverage that says which step failed, not as an empty topic.
 */
function forbidden(path: string) {
  return Object.assign(new Error(`403 at ${path}`), { status: 403 });
}

const topicRoutes = (topics: unknown, topic: unknown) => setupWith({
  [TOPICS_PATH]: topics, [TOPIC_PATH]: topic, [POSTS_PATH]: POSTS,
});

describe("get_discussions topic read (#364)", () => {
  it("reads a topic whose per-topic metadata route is forbidden but which its forum lists", async () => {
    const { call } = topicRoutes([TOPIC], forbidden(TOPIC_PATH));

    const result = await call(TOPIC_ARGS);

    expect(result.isError).toBeFalsy();
    const payload = parse(result);
    expect(payload.topic.name).toBe("Introductions");
    expect(payload.posts.map((p: any) => p.postId)).toEqual([1, 3]);
  });

  it("falls back to the per-topic route when the forum's list does not include the topic", async () => {
    const { call } = topicRoutes([], TOPIC);

    const payload = parse(await call(TOPIC_ARGS));

    expect(payload.topic.topicId).toBe(TOPIC_ID);
    expect(payload.postCount).toBe(2);
  });

  it("returns the topic with posts marked unavailable, not empty, when the posts read is forbidden", async () => {
    const { call } = setupWith({
      [TOPICS_PATH]: [TOPIC], [POSTS_PATH]: forbidden(POSTS_PATH),
    }, "https://school.example.edu/");

    const result = await call(TOPIC_ARGS);

    expect(result.isError).toBeFalsy();
    const payload = parse(result);
    expect(payload.topic.name).toBe("Introductions");
    expect(payload.posts).toBeNull();
    expect(payload.postCount).toBeNull();
    expect(payload.postsUnavailable).toMatchObject({
      operation: "listPosts",
      status: 403,
      url: `https://school.example.edu/d2l/le/${COURSE_ID}/discussions/topics/${TOPIC_ID}/View`,
    });
  });

  it("still fails the call when the topic's forum refuses its topic list and the topic route", async () => {
    const { call } = topicRoutes(forbidden(TOPICS_PATH), forbidden(TOPIC_PATH));

    const result = await call(TOPIC_ARGS);

    expect(result.isError).toBe(true);
  });
});

/**
 * Issue #398: the course overview and the forum view fetch one sub-list per
 * item. A failed read there must come back as null with a reason, never as an
 * empty list, and a session that can't be used must fail the whole call.
 */
const FORUMS_PATH = `${LE_PREFIX}/${COURSE_ID}/discussions/forums/`;
const OTHER_FORUM_ID = 31;
const OTHER_FORUM = { ...FORUM, ForumId: OTHER_FORUM_ID, Name: "Q&A" };
const OTHER_TOPICS_PATH = `${FORUMS_PATH}${OTHER_FORUM_ID}/topics/`;
const OTHER_TOPIC_ID = 41;
const OTHER_TOPIC = { ...TOPIC, TopicId: OTHER_TOPIC_ID, Name: "Week 1" };
const OTHER_POSTS_PATH = `${TOPICS_PATH}${OTHER_TOPIC_ID}/posts/`;

describe("get_discussions sub-lists that couldn't be read (#398)", () => {
  it("marks a forum's topics unavailable, not empty, when its topic list fails", async () => {
    const { call } = setupWith({
      [FORUMS_PATH]: [FORUM, OTHER_FORUM],
      [TOPICS_PATH]: [TOPIC],
      [OTHER_TOPICS_PATH]: new ApiError(500, OTHER_TOPICS_PATH, "boom"),
    });

    const result = await call({ courseId: COURSE_ID });

    expect(result.isError).toBeFalsy();
    const [readable, failed] = parse(result).forums;
    expect(readable.topics).toHaveLength(1);
    expect(readable.topicsUnavailable).toBeUndefined();
    expect(failed.topics).toBeNull();
    expect(failed.topicsUnavailable).toMatchObject({ operation: "listTopics", status: 500 });
  });

  it("marks a topic's posts unavailable, not empty, in the forum view", async () => {
    const { call } = setupWith({
      [FORUM_PATH]: FORUM,
      [TOPICS_PATH]: [TOPIC, OTHER_TOPIC],
      [POSTS_PATH]: POSTS,
      [OTHER_POSTS_PATH]: forbidden(OTHER_POSTS_PATH),
    });

    const result = await call(FORUM_ARGS);

    expect(result.isError).toBeFalsy();
    const [readable, failed] = parse(result).topics;
    expect(readable.postCount).toBe(2);
    expect(readable.postsUnavailable).toBeUndefined();
    expect(failed.posts).toBeNull();
    expect(failed.postCount).toBeNull();
    expect(failed.postsUnavailable).toMatchObject({ operation: "listPosts", status: 403 });
  });

  it("fails the overview when the session is unusable instead of listing empty forums", async () => {
    const { call } = setupWith({
      [FORUMS_PATH]: [FORUM],
      [TOPICS_PATH]: new ApiError(401, TOPICS_PATH, "expired"),
    });

    expect((await call({ courseId: COURSE_ID })).isError).toBe(true);
  });

  it("fails the forum view when the session is unusable instead of listing empty topics", async () => {
    const { call } = setupWith({
      [FORUM_PATH]: FORUM,
      [TOPICS_PATH]: [TOPIC],
      [POSTS_PATH]: new ApiError(401, POSTS_PATH, "expired"),
    });

    expect((await call(FORUM_ARGS)).isError).toBe(true);
  });
});

/**
 * Issue #481: D2L's RichText.Text has no link targets and may be empty while
 * Html holds the description. Every forum and topic description reads Html
 * first, so the course-wide list and the single-topic view agree.
 */
describe("get_discussions descriptions (#481)", () => {
  const LINKED = {
    Text: "",
    Html: '<p>Read <a href="https://x.test/r">this rubric</a> first.</p>',
  };
  const LINKED_FORUM = { ...FORUM, Description: LINKED };
  const topicWith = (Description: typeof LINKED) => {
    const topic = { ...TOPIC, Description };
    return setupWith({
      [FORUMS_PATH]: [FORUM], [TOPICS_PATH]: [topic], [TOPIC_PATH]: topic, [POSTS_PATH]: [],
    });
  };

  it("keeps a forum description's link in the course-wide list and the forum view", async () => {
    const { call } = setupWith({
      [FORUMS_PATH]: [LINKED_FORUM],
      [FORUM_PATH]: LINKED_FORUM,
      [TOPICS_PATH]: [TOPIC],
      [POSTS_PATH]: [],
    });

    const overview = parse(await call({ courseId: COURSE_ID }));
    expect(overview.forums[0].description).toContain("https://x.test/r");

    const forumView = parse(await call(FORUM_ARGS));
    expect(forumView.forum.description).toContain("https://x.test/r");
  });

  it("returns the same topic description from the course-wide list and the topic view", async () => {
    const { call } = topicWith(LINKED);

    const listed = parse(await call({ courseId: COURSE_ID })).forums[0].topics[0].description;
    const single = parse(await call(TOPIC_ARGS)).topic.description;
    expect(listed).toContain("https://x.test/r");
    expect(listed).toBe(single);
  });

  it("falls back to Text when Html converts to nothing", async () => {
    const { call } = topicWith({ Text: "See the diagram.", Html: "<p>&nbsp;</p>" });

    expect(parse(await call(TOPIC_ARGS)).topic.description).toBe("See the diagram.");
  });
});

/**
 * An empty list cannot tell "none" from "could not read". When Brightspace
 * answered and there is nothing, the answer says so in plain words and sets
 * confirmedNone, next to the fields callers already read.
 */
describe("get_discussions says when there are none", () => {
  const COURSE_FORUMS = `${LE_PREFIX}/${COURSE_ID}/discussions/forums/`;

  it("confirms a course with no forums", async () => {
    const payload = parse(await setupWith({ [COURSE_FORUMS]: [] }).call({ courseId: COURSE_ID }));

    expect(payload).toMatchObject({ courseId: COURSE_ID, forumCount: 0, forums: [], confirmedNone: true });
    expect(payload.notice).toContain("this course has no discussion forums");
    expect(payload.notice).toContain("not a failed read");
  });

  it("confirms a forum with no topics", async () => {
    const payload = parse(await setupWith({ [FORUM_PATH]: FORUM, [TOPICS_PATH]: [] }).call(FORUM_ARGS));

    expect(payload).toMatchObject({ topicCount: 0, topics: [], confirmedNone: true });
    expect(payload.notice).toContain("this forum has no discussion topics");
  });

  it("confirms a topic with no posts, and counts deleted posts as none", async () => {
    const empty = parse(await setupWith({ ...withPosts(), [POSTS_PATH]: [] }).call(TOPIC_ARGS));
    const deleted = parse(await setupWith({ ...withPosts(), [POSTS_PATH]: [post(1, true)] }).call(TOPIC_ARGS));

    for (const payload of [empty, deleted]) {
      expect(payload).toMatchObject({ postCount: 0, posts: [], confirmedNone: true });
      expect(payload.notice).toContain("this topic has no posts");
    }
  });

  it("adds nothing when there is something to show", async () => {
    for (const [args, routes] of [
      [{ courseId: COURSE_ID }, { [COURSE_FORUMS]: [FORUM], [TOPICS_PATH]: [TOPIC] }],
      [FORUM_ARGS, withPosts()],
      [TOPIC_ARGS, withPosts()],
    ] as const) {
      const payload = parse(await setupWith(routes).call(args));
      expect(payload.confirmedNone).toBeUndefined();
      expect(payload.notice).toBeUndefined();
    }
  });

  it("never confirms none for a read that failed", async () => {
    const refused = parse(await setupWith({ ...withPosts(), [POSTS_PATH]: forbidden(POSTS_PATH) }).call(TOPIC_ARGS));
    expect(refused).toMatchObject({ posts: null, postCount: null });
    expect(refused.confirmedNone).toBeUndefined();

    const topicsFailed = parse(await setupWith({ [COURSE_FORUMS]: [FORUM], [TOPICS_PATH]: forbidden(TOPICS_PATH) }).call({ courseId: COURSE_ID }));
    expect(topicsFailed.forums[0]).toMatchObject({ topics: null });
    expect(topicsFailed.confirmedNone).toBeUndefined();

    const postsFailed = parse(await setupWith({ [FORUM_PATH]: FORUM, [TOPICS_PATH]: [TOPIC], [POSTS_PATH]: forbidden(POSTS_PATH) }).call(FORUM_ARGS));
    expect(postsFailed.topics[0]).toMatchObject({ posts: null });
    expect(postsFailed.confirmedNone).toBeUndefined();
  });
});

describe("get_discussions post message fallback", () => {
  const link = "https://fixture.invalid/resource";
  const messages = [
    { ...post(11, false), DatePosted: "2026-09-11T12:00:00.000Z", Message: { Text: "  " } },
    { ...post(10, false), DatePosted: "2026-09-10T12:00:00.000Z", Message: { Text: "", Html: "" } },
    { ...post(9, false), Message: { Text: "  Null HTML.  ", Html: null } },
    { ...post(2, true), Message: { Text: "Deleted fallback", Html: "<p> </p>" } },
    { ...post(3, false), IsAnonymous: true, Message: { Text: "Prefer the readable link.", Html: `<p>Read <a href="${link}">the link</a>.</p>` } },
    { ...post(1, false), Message: { Text: "  Plain text survives.  ", Html: "<p> </p>" } },
    { ...post(8, false), Message: { Html: "<p> </p>" } },
    { ...post(5, false), Message: { Text: "", Html: "<p> </p>" } },
    { ...post(4, false), Message: { Text: "  Plain only.  ", Html: "" } },
    { ...post(7, false), Message: { Text: null, Html: "<p> </p>" } },
    { ...post(6, false), Message: { Text: "  ", Html: " \t " } },
  ];

  const expectedMessages = JSON.stringify([
    "  Plain text survives.  ", `Read [the link](${link}).`, "  Plain only.  ",
    "", "", "", "", "  Null HTML.  ", "", "  ",
  ]);

  async function checkPosts(topicOnly: boolean) {
    const routes: Record<string, unknown> = {
      [FORUM_PATH]: FORUM, [TOPICS_PATH]: [TOPIC], [POSTS_PATH]: messages,
    };
    const get = vi.fn(async (path: string, _options: { ttl: number }) => {
      if (!(path in routes)) throw new Error(`Unexpected path requested: ${path}`);
      return routes[path];
    });
    const apiClient = { le: (id: number, path: string) => `${LE_PREFIX}/${id}${path}`, get };
    const { call } = captureTool(server => registerGetDiscussions(server, apiClient as any));
    const response = await call(topicOnly ? TOPIC_ARGS : FORUM_ARGS);
    expect(response.isError).toBeFalsy();

    const payload = parse(response);
    expect(payload.courseId).toBe(COURSE_ID);
    const view = topicOnly ? payload : payload.topics[0];
    if (topicOnly) {
      expect(payload.forumId).toBe(FORUM_ID);
      expect(payload.topic).toMatchObject({ topicId: TOPIC_ID, name: TOPIC.Name });
    } else {
      expect(payload.forum).toMatchObject({ forumId: FORUM_ID, name: FORUM.Name });
      expect(payload.topicCount).toBe(1);
      expect(view).toMatchObject({ topicId: TOPIC_ID, name: TOPIC.Name });
    }
    expect(payload.confirmedNone).toBeUndefined();
    expect(view.confirmedNone).toBeUndefined();
    expect(view.notice).toBeUndefined();
    expect(view.postsUnavailable).toBeUndefined();
    expect(view.postCount).toBe(10);
    expect(get.mock.calls).toEqual([
      ...(topicOnly ? [] : [[FORUM_PATH, { ttl: 1_800_000 }]]),
      [TOPICS_PATH, { ttl: 1_800_000 }],
      [POSTS_PATH, { ttl: 300_000 }],
    ]);
    expect(view.posts.map(({ message: _message, ...rest }: any) => rest)).toEqual(
      [1, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(id => ({
        postId: id, threadId: id, parentPostId: null, subject: `Post ${id}`,
        author: id === 3 ? "Anonymous" : "Ada Lovelace",
        datePosted: `2026-09-${String(id).padStart(2, "0")}T12:00:00.000Z`, lastEditedDate: null,
        replyCount: 0, wordCount: 2, attachmentCount: 0, isRead: true,
      }))
    );
    return JSON.stringify(view.posts.map((p: any) => p.message));
  }

  it("keeps readable plain text in selected-topic posts when HTML conversion is blank", async () => {
    expect(await checkPosts(true)).toBe(expectedMessages);
  });

  it("keeps readable plain text in forum posts when HTML conversion is blank", async () => {
    expect(await checkPosts(false)).toBe(expectedMessages);
  });
});
