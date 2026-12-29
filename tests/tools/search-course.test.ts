import { describe, it, expect } from "vitest";
import { contentFields, moduleFields } from "./content-fixtures.js";
import { courseTool, parse } from "./tool-fixtures.js";
import { registerSearchCourse, buildSnippet, rankEntries, tokenize, type SearchEntry } from "../../src/tools/search-course.js";
import { SearchCourseSchema } from "../../src/tools/schemas.js";
import { ApiError, CredentialRejectedError } from "../../src/api/index.js";
import { TokenRefreshError } from "../../src/api/errors.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";

/**
 * search_course lets a caller find a specific module, topic, announcement, or
 * discussion post by keyword instead of reading an entire content tree. It
 * reuses the same fetchers as get_course_content, get_announcements, and
 * get_discussions (see those files), so these tests mock the same `le`/`get`
 * surface the existing tool tests do.
 */

const COURSE_ID = 55;
const MODULE_ID = 10;
const FORUM_ID = 30;

const ROOT_MODULE = { ...moduleFields, Id: MODULE_ID, Title: "Exams", Type: 0 };

const topic = (Id: number, Title: string, text?: string) => ({
  ...contentFields, Id, Title, Type: 1, TopicType: 1, Description: text ? { Text: text, Html: "" } : null,
});

const TOPIC_TITLE_MATCH = topic(201, "Midterm Review Slides");
const TOPIC_BODY_MATCH = topic(202, "Lecture Notes", "These are notes about the midterm review material covered in class.");
const TOPIC_PARTIAL_TITLE = topic(203, "Midterm Logistics");
const TOPIC_ALL_TERMS_BODY = topic(204, "FAQ", "Please review your midterm materials carefully.");

const date = "2026-01-01T00:00:00Z";
const NEWS_ITEMS = [{
  Id: 301, Title: "Office Hours Update", Body: { Text: "No midterm review session this week.", Html: "" },
  CreatedBy: { Identifier: "1", DisplayName: "Prof" }, CreatedDate: date,
  LastModifiedBy: { Identifier: "1", DisplayName: "Prof" }, LastModifiedDate: date,
  StartDate: date, EndDate: null, IsPublished: true, IsPinned: false, IsGlobal: false,
}];

const discussion = {
  ForumId: FORUM_ID, StartDate: null, EndDate: null, IsLocked: false, IsHidden: false, RequiresApproval: false,
};
const FORUMS = [{ ...discussion, Name: "General Discussion", Description: { Text: "", Html: "" }, AllowAnonymous: false }];
const FORUM_TOPICS = [{
  ...discussion, TopicId: 401, Name: "Midterm review session?",
  Description: { Text: "Is there a review session before the midterm?", Html: "" },
  DueDate: null, AllowAnonymousPosts: false, MustPostToParticipate: false, ScoreOutOf: null,
}];

type Answer = unknown[] | Error;
interface Sources {
  rootModules?: Answer;
  moduleStructures?: Record<number, Answer>;
  news?: Answer;
  forums?: Answer;
  forumTopics?: Record<number, Answer>;
}

function search({
  rootModules = [ROOT_MODULE],
  moduleStructures = { [MODULE_ID]: [TOPIC_TITLE_MATCH, TOPIC_BODY_MATCH, TOPIC_PARTIAL_TITLE, TOPIC_ALL_TERMS_BODY] },
  news = NEWS_ITEMS,
  forums = FORUMS,
  forumTopics = { [FORUM_ID]: FORUM_TOPICS },
}: Sources = {}, args: object = { query: "midterm review", limit: 50 }, requested?: string[]) {
  function response(path: string) {
    requested?.push(path);
    if (path.endsWith("/content/root/")) return rootModules;
    if (path.endsWith("/news/")) return news;
    if (path.endsWith("/discussions/forums/")) return forums;
    const module = path.match(/\/content\/modules\/(\d+)\/structure\/$/);
    if (module) return moduleStructures[Number(module[1])] ?? [];
    const forum = path.match(/\/discussions\/forums\/(\d+)\/topics\/$/);
    if (forum) return forumTopics[Number(forum[1])] ?? [];
    throw new Error(`Unexpected request: ${path}`);
  }
  const { call } = courseTool(registerSearchCourse, path => {
    const result = response(path);
    if (result instanceof Error) throw result;
    return result;
  });
  return call({ courseId: COURSE_ID, ...args });
}

describe("search_course ranking", () => {
  it.each([
    ["ranks a title match above a body-only match when both cover every query term", TOPIC_TITLE_MATCH, TOPIC_BODY_MATCH],
    ["ranks a full-coverage body match above a partial title match", TOPIC_ALL_TERMS_BODY, TOPIC_PARTIAL_TITLE],
  ] as const)("%s", async (_name, higher, lower) => {
    const { results } = parse(await search());
    const first = results.find((r: any) => r.id === higher.Id);
    const second = results.find((r: any) => r.id === lower.Id);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first.score).toBeGreaterThan(second.score);
    expect(results.indexOf(first)).toBeLessThan(results.indexOf(second));
  });

  it("finds matches across content, announcements, and discussions", async () => {
    const body = parse(await search());
    const kinds = new Set(body.results.map((r: any) => r.kind));

    expect(kinds.has("topic")).toBe(true);
    expect(kinds.has("announcement")).toBe(true);
    expect(kinds.has("discussion")).toBe(true);

    const topicHit = body.results.find((r: any) => r.id === TOPIC_TITLE_MATCH.Id);
    expect(topicHit.moduleTitle).toBe("Exams");
  });

  it("excludes entries that match none of the query terms", async () => {
    const body = parse(await search());
    // The "Exams" module itself has no title/description match for either
    // query term, so it should never appear in results.
    expect(body.results.find((r: any) => r.kind === "module" && r.title === "Exams")).toBeUndefined();
  });
});

describe("search_course uploaded file names", () => {
  const target = { ...topic(210, "Week four resource"), Url: "/content/enforced/fixture-folder/stability%20matrix%20#notes.pdf?querymarker=FixtureValue" };
  const sources = {
    moduleStructures: {
      [MODULE_ID]: [
        target,
        topic(211, "Stability Matrix Guide"),
        { ...topic(212, "Other resource"), TopicType: 2, Url: target.Url },
        { ...topic(213, "Embedded recording"), TypeIdentifier: "ContentService", Url: target.Url },
        { ...topic(214, "Malformed file"), Url: "/content/enforced/fixture-folder/stability%2Fmatrix.pdf" },
        { ...topic(215, "Broken file"), IsBroken: true, Url: target.Url },
        { ...topic(216, "Another resource"), TopicType: undefined, TypeIdentifier: "File", Url: "diagrams/layout-guide.pdf" },
      ],
    },
    news: [],
    forums: [],
  };

  it("finds the basename of a real file and keeps title matches first", async () => {
    const paths: string[] = [];
    const { results } = parse(await search(sources, { query: "stability matrix" }, paths));
    expect(results.map((r: any) => r.id)).toEqual([211, target.Id]);
    expect(results[1]).toMatchObject({ title: target.Title, snippet: "stability matrix #notes.pdf" });
    expect(results[1]).not.toHaveProperty("url");
    expect(JSON.stringify(results)).not.toMatch(/fixture-folder|querymarker|FixtureValue|\/content\/enforced/i);
    expect(paths.sort()).toEqual([
      "/d2l/api/le/1.0/55/content/modules/10/structure/",
      "/d2l/api/le/1.0/55/content/root/",
      "/d2l/api/le/1.0/55/discussions/forums/",
      "/d2l/api/le/1.0/55/news/",
    ]);
    const identifier = parse(await search(sources, { query: "layout guide" }));
    expect(identifier.results.map((r: any) => r.id)).toEqual([216, 211]);
  });

  it("keeps the prior title snippet and never indexes the folder or query text", async () => {
    const title = parse(await search(sources, { query: "week" }));
    expect(title.results).toEqual([expect.objectContaining({ id: target.Id, snippet: target.Title })]);
    const privateParts = parse(await search(sources, { query: "fixture-folder querymarker fixturevalue" }));
    expect(privateParts.results).toEqual([]);
  });
});

describe("search_course file extensions", () => {
  const search10 = (query: string) => search({
    moduleStructures: {
      [MODULE_ID]: [
        ...Array.from({ length: 12 }, (_, i) => ({ ...topic(300 + i, `Reading ${i}`), Url: `/content/enforced/fixture/page${i}.html` })),
        { ...topic(400, "Lab one"), Description: { Text: "Introduction to HTML", Html: "" } },
        { ...topic(401, "Homework answers"), Url: "/content/enforced/fixture/HW12_sol.pdf" },
      ],
    },
    news: [],
    forums: [],
  }, { query, limit: 10 });

  it("does not take a file type for a match, so real matches stay inside the limit", async () => {
    expect(parse(await search10("html")).results.map((r: any) => r.id)).toEqual([400]);
  });
  it("still finds a file by its whole name", async () => {
    expect(parse(await search10("HW12_sol.pdf")).results[0]).toMatchObject({ id: 401, snippet: "HW12_sol.pdf" });
  });
});

describe("search_course discussion descriptions (#481)", () => {
  it("finds a forum by a word that appears only in its Html description", async () => {
    const body = parse(await search({
      forums: [{ ...FORUMS[0], Description: { Text: "", Html: "<p>Post your <b>capstone</b> proposals here.</p>" } }],
      forumTopics: { [FORUM_ID]: [] },
    }, { query: "capstone" }));
    expect(body.results.map((r: any) => r.id)).toContain(FORUM_ID);
  });

  it("finds a topic by a word that appears only in its Html description", async () => {
    const body = parse(await search({
      forumTopics: { [FORUM_ID]: [{ ...FORUM_TOPICS[0], TopicId: 402, Name: "Week 3", Description: { Text: "", Html: "<p>Bring your <i>capstone</i> outline.</p>" } }] },
    }, { query: "capstone" }));
    expect(body.results.map((r: any) => r.id)).toContain(402);
  });
});

describe("search_course limit", () => {
  it("returns at most `limit` results, highest scoring first", async () => {
    const body = parse(await search({}, { query: "midterm review", limit: 2 }));

    expect(body.results).toHaveLength(2);
    expect(body.results[0].score).toBeGreaterThanOrEqual(body.results[1].score);
  });

  it("defaults the limit to 10 when omitted", async () => {
    const { limit } = SearchCourseSchema.parse({ courseId: COURSE_ID, query: "midterm review" });
    expect(limit).toBe(10);
  });
});

describe("search_course partial source failure", () => {
  it("reports a failing source in `note` without failing the whole search", async () => {
    const result = await search({
      forums: new ApiError(403, "/discussions/forums/", "Forbidden"),
    });
    expect(result.isError).toBeUndefined();
    const body = parse(result);

    expect(body.note).toBeDefined();
    expect(body.note).toMatch(/discussions/i);
    // Content and announcements still searched despite discussions failing.
    expect(body.results.some((r: any) => r.kind === "topic")).toBe(true);
    expect(body.results.some((r: any) => r.kind === "announcement")).toBe(true);
    expect(body.results.some((r: any) => r.kind === "discussion")).toBe(false);
  });

  it("names a forum whose topics fail to load in `note` while still searching the other forums", async () => {
    const LOCKED_FORUM_ID = 31;
    const result = await search({
      forums: [...FORUMS, { ...FORUMS[0], ForumId: LOCKED_FORUM_ID, Name: "Week 3 Q&A" }],
      forumTopics: {
        [FORUM_ID]: FORUM_TOPICS,
        [LOCKED_FORUM_ID]: new ApiError(403, `/discussions/forums/${LOCKED_FORUM_ID}/topics/`, "Forbidden"),
      },
    });
    expect(result.isError).toBeUndefined();
    const body = parse(result);

    expect(body.note).toBe('Could not search: discussions: topics in "Week 3 Q&A" no access (403)');
    // The readable forum's topic is still found.
    expect(body.results.some((r: any) => r.kind === "discussion" && r.id === 401)).toBe(true);
  });

  it("omits `note` entirely when every source succeeds", async () => {
    const body = parse(await search());
    expect(body.note).toBeUndefined();
  });

  it("reports a failing CONTENT source in `note` while still returning announcement/discussion results", async () => {
    const result = await search({
      rootModules: new ApiError(403, "/content/root/", "Forbidden"),
    });
    expect(result.isError).toBeUndefined();
    const body = parse(result);

    expect(body.note).toBeDefined();
    expect(body.note).toMatch(/content/i);
    // Content couldn't be searched, but announcements and discussions still were.
    expect(body.results.some((r: any) => r.kind === "topic" || r.kind === "module")).toBe(false);
    expect(body.results.some((r: any) => r.kind === "announcement")).toBe(true);
    expect(body.results.some((r: any) => r.kind === "discussion")).toBe(true);
  });
});

describe("search_course snippet windowing", () => {
  it("keeps the snippet at or under 200 characters, centered on the match", () => {
    const filler = "x".repeat(300);
    const text = `${filler} the midterm review material is right here ${filler}`;
    const matchIndex = text.toLowerCase().indexOf("midterm");

    const snippet = buildSnippet(text, matchIndex, 200);

    expect(snippet.length).toBeLessThanOrEqual(200);
    expect(snippet).toContain("midterm");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
  });

  it("produces a snippet via the full tool response for a long topic body", async () => {
    const longBody = topic(205, "Appendix",
      `${"filler text ".repeat(40)} midterm review happens here ${"more filler ".repeat(40)}`
    );
    const result = await search({ moduleStructures: { [MODULE_ID]: [longBody] } });
    const body = parse(result);
    const hit = body.results.find((r: any) => r.id === 205);

    expect(hit).toBeDefined();
    expect(hit.snippet.length).toBeLessThanOrEqual(200);
    expect(hit.snippet.toLowerCase()).toContain("midterm");
  });
});

describe("SearchCourseSchema validation", () => {
  it.each([
    ["rejects a query shorter than 2 characters", { query: "a" }, false],
    ["accepts a 2-character query", { query: "ab" }, true],
    ["rejects a query longer than 200 characters", { query: "a".repeat(201) }, false],
    ["rejects a limit above 50", { query: "midterm", limit: 51 }, false],
  ] as const)("%s", (_name, args, success) => {
    const parsed = SearchCourseSchema.safeParse({ courseId: COURSE_ID, ...args });
    expect(parsed.success).toBe(success);
  });
});

describe("rankEntries (pure)", () => {
  it("returns an empty array when nothing matches", () => {
    const entries: SearchEntry[] = [{ kind: "topic", id: 1, title: "Unrelated", body: "" }];
    expect(rankEntries(entries, "midterm", 10)).toEqual([]);
  });

  it("matches an accented query against the same accented term in an entry", () => {
    const entries: SearchEntry[] = [
      { kind: "topic", id: 1, title: "Réunion du café", body: "" },
      { kind: "topic", id: 2, title: "Unrelated", body: "" },
    ];
    const results = rankEntries(entries, "café", 10);
    expect(results.map((r) => r.id)).toEqual([1]);
  });
});

describe("tokenize", () => {
  it("splits on Unicode-aware word boundaries, keeping accented letters intact", () => {
    expect(tokenize("Réunion du café")).toEqual(["réunion", "du", "café"]);
  });

  it("drops single-character residue terms", () => {
    // "l'école" splits on the apostrophe; the leftover "l" is too short to
    // carry any search signal and should be dropped.
    expect(tokenize("l'école")).toEqual(["école"]);
  });
});

// A sign-in that is pending or was refused is not "no results": the search
// never ran. Reporting it as a note on an empty success would also lose the
// MFA number the user has to enter.
describe("search_course when signing in is unavailable", () => {
  it("fails with the MFA number instead of returning an empty search", async () => {
    const result = await search({
      rootModules: new AuthProcessError("mfaPending", "Open Microsoft Authenticator and enter 42 within 5 minutes, then try again.", "42"),
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("42");
  });

  it("fails with the paste-a-fresh-one guidance when a pasted credential is refused part-way", async () => {
    const guidance = "The pasted D2L_SESSION_COOKIE has expired. Copy a fresh pair.";
    const result = await search({
      forums: new CredentialRejectedError("/discussions/forums/", guidance),
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(guidance);
  });

  const guidance = "The pasted D2L_SESSION_COOKIE has expired. Copy a fresh pair.";
  const rejected = () => new CredentialRejectedError("/x", guidance);

  it.each([
    ["content", { rootModules: rejected() }],
    ["announcements", { news: rejected() }],
    ["forums", { forums: rejected() }],
    ["one forum's topics", { forumTopics: { [FORUM_ID]: rejected() } }],
  ] as const)("fails the call when %s is refused", async (_source, options) => {
    const result = await search(options);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(guidance);
  });

  it("fails the call when the token service is briefly down, instead of an empty search", async () => {
    const result = await search({ rootModules: new TokenRefreshError("HTTP 503") });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/could not renew your session/i);
  });

  it("fails the call on a 401 left over after signing in failed", async () => {
    const result = await search({ rootModules: new ApiError(401, "/content/root/", "Session expired") });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Authentication expired/);
  });

  it("names content skipped at the depth limit when the tree repeats a module", async () => {
    const result = await search({ moduleStructures: { [MODULE_ID]: [ROOT_MODULE] } });
    const payload = parse(result);
    expect(payload.note).toMatch(/content.*depth limit/);
    expect(payload.results.length).toBeGreaterThan(0);
  });

  it("notes the modules whose contents couldn't be searched (#405)", async () => {
    const result = await search({
      moduleStructures: { [MODULE_ID]: new ApiError(500, "/content/modules/10/structure/", "boom") },
    });
    expect(result.isError).toBeUndefined();
    const body = parse(result);
    expect(body.note).toContain("content inside 1 module(s) whose contents couldn't be read");
  });

  it("fails the call when a module's structure hits a pending sign-in (#405)", async () => {
    const result = await search({
      moduleStructures: { [MODULE_ID]: new TokenRefreshError("HTTP 503") },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/could not renew your session/i);
  });

  it("still reports a server error on one source as a note, searching the rest", async () => {
    const result = await search({ forums: new ApiError(500, "/discussions/forums/", "boom") });
    expect(result.isError).toBeUndefined();
    const body = parse(result);
    expect(body.note).toBe("Could not search: discussions: request failed (500)");
    expect(body.results.some((r: any) => r.kind === "topic")).toBe(true);
  });
});
