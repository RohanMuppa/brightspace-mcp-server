import { describe, it, expect } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { registerGetAnnouncements } from "../../src/tools/get-announcements.js";
import {
  COURSE_A, COURSE_B, enrollmentItem, enrollments, bookmarkedEnrollments, filteredEnrollments,
  withFilter, mfaPending, forbidden, body, notice, type Responder, courseTool,
} from "./course-tool-fixtures.js";

/**
 * get_announcements used to show every news item the API returned, sorted by
 * CreatedDate. Both are wrong against a live tenant: an item with
 * IsPublished false is a draft the instructor has not posted, and CreatedDate
 * is when the instructor started typing, not when the post was scheduled to
 * appear. StartDate is the honest date whenever there is one.
 *
 * Both rules have to hold on the single-course path and the all-courses path,
 * which sort and slice at separate call sites.
 */

const setup = courseTool(registerGetAnnouncements);

const sept = (day: number) => new Date(Date.UTC(2026, 8, day)).toISOString();
const parse = (result: any): any[] => body(result);

/** A news item with only the fields a case cares about; the rest are D2L's usual shape. */
const news = (item: Record<string, unknown>) => ({
  Title: "Announcement",
  Body: { Text: "body", Html: "<p>body</p>" },
  CreatedBy: { Identifier: "1", DisplayName: "Prof" },
  LastModifiedBy: { Identifier: "1", DisplayName: "Prof" },
  LastModifiedDate: sept(1),
  EndDate: null,
  IsPinned: false,
  IsGlobal: false,
  Attachments: [],
  ...item,
});

const post = (Id: number, Title: string, CreatedDate: string | null, extra: object = {}) =>
  news({ Id, Title, CreatedDate, StartDate: CreatedDate, IsPublished: true, ...extra });
const single = (items: unknown[]) => setup(() => items);
const read = async (items: unknown[], args: object = {}) =>
  parse(await single(items).call({ courseId: COURSE_A.Id, ...args }));

/** Serves enrollments plus a per-course news payload on the all-courses path. */
const manyCourses = (byCourse: Record<number, unknown[]>): Responder => (path) => {
  if (path.includes("/enrollments/")) {
    return enrollments(...Object.keys(byCourse).map((id) => (Number(id) === COURSE_A.Id ? COURSE_A : COURSE_B)));
  }
  const match = path.match(/\/le\/1\.0\/(\d+)\//);
  return match ? byCourse[Number(match[1])] ?? [] : [];
};

const pageBlock = (result: any) => JSON.parse(
  result.content.find((item: any) => item.type === "text" && item.text.startsWith('{"pagination":')).text
);
const failingB = (failure: () => Error, items = [news({
  Id: 1, StartDate: sept(18), LastModifiedDate: sept(18), IsPublished: true,
})]) => (path: string) => {
  if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
  if (path.includes(`/le/1.0/${COURSE_B.Id}/`)) throw failure();
  return items;
};

const pagination = (result: any) => pageBlock(result).pagination;

describe("announcement coverage with incomplete enrollments", () => {
  it.each([
    ["a missing Items list", { PagingInfo: { HasMoreItems: false } }],
    ["a promised page without its bookmark", { ...enrollments(COURSE_A), PagingInfo: { HasMoreItems: true } }],
  ])("never confirms none for %s, in either response shape", async (_, firstPage) => {
    const { call } = setup(path => path.includes("/enrollments/") ? firstPage : []);
    const legacy = await call({});
    expect(parse(legacy)).toEqual([]);
    expect(pageBlock(legacy)).toMatchObject({ enrollmentListIncomplete: true, pagination: { coverageComplete: false } });
    expect(pageBlock(legacy)).not.toHaveProperty("confirmedNone");
    expect(notice(legacy)).toContain("Other courses may have announcements");

    const dated = body(await call({ modifiedSince: sept(1) }));
    expect(dated).toMatchObject({ announcements: [], enrollmentListIncomplete: true, pagination: { coverageComplete: false } });
    expect(dated).not.toHaveProperty("confirmedNone");
    expect(dated.notice).toContain("Request a known course by its courseId");
  });

  it("keeps known posts and usable offsets without counting repeated courses twice", async () => {
    const { call, requested } = setup(path => {
      if (path.includes("/enrollments/")) {
        return {
          ...(path.includes("bookmark=") ? enrollments(COURSE_A, COURSE_B) : enrollments(COURSE_A)),
          PagingInfo: { HasMoreItems: true, Bookmark: "same" },
        };
      }
      if (path.includes(`/le/1.0/${COURSE_A.Id}/`)) return [post(1, "First course", sept(2))];
      return [post(2, "Second course", sept(1))];
    });
    const reply = await call({ count: 1 });
    expect(parse(reply).map(item => item.id)).toEqual([1]);
    expect(pageBlock(reply)).toMatchObject({
      enrollmentListIncomplete: true, pagination: { coverageComplete: false, total: 2, nextOffset: 1 },
    });
    expect(requested.filter(path => path.endsWith("/news/"))).toHaveLength(2);
  });
});

describe("announcement continuation", () => {
  const posts = Array.from({ length: 61 }, (_, index) => news({
    Id: index + 1, StartDate: sept(index + 1),
    LastModifiedDate: sept(index + 1),
  }));

  it("archives more than 50 posts without changing the array response", async () => {
    const { call } = single(posts);
    const first = await call({ courseId: COURSE_A.Id, count: 50 });
    expect(parse(first).map((item) => item.id)).toEqual(Array.from({ length: 50 }, (_, i) => 61 - i));
    expect(pagination(first)).toMatchObject({ offset: 0, total: 61, returned: 50, nextOffset: 50, truncated: true, coverageComplete: true });
    const second = await call({ courseId: COURSE_A.Id, count: 50, offset: pagination(first).nextOffset });
    expect(parse(second).map((item) => item.id)).toEqual(Array.from({ length: 11 }, (_, i) => 11 - i));
    expect(pagination(second)).toMatchObject({ total: 61, returned: 11, nextOffset: null, truncated: false });
    const beyond = await call({ courseId: COURSE_A.Id, offset: 100 });
    expect(parse(beyond)).toEqual([]);
    expect(pagination(beyond).nextOffset).toBeNull();
  });

  it("applies offsets after modified-date filtering", async () => {
    const { call } = single(posts);
    const result = await call({ courseId: COURSE_A.Id, count: 5, offset: 5, modifiedSince: "2026-10-01T00:00:00Z" });
    const data = body(result);
    expect(data.announcements.map((item: any) => item.id)).toEqual([56, 55, 54, 53, 52]);
    expect(data.pagination).toMatchObject({ total: 31, nextOffset: 10, coverageComplete: true });
    expect(data.filteredOut).toBe(30);
  });

  it("pages across the globally sorted course results", async () => {
    const { call } = setup(manyCourses({ [COURSE_A.Id]: posts.slice(0, 30), [COURSE_B.Id]: posts.slice(30) }));
    const result = await call({ count: 5, offset: 29 });
    expect(parse(result).map((item) => item.id)).toEqual([32, 31, 30, 29, 28]);
    expect(pagination(result)).toMatchObject({ total: 61, nextOffset: 34, coverageComplete: true });
  });

  it.each([mfaPending, forbidden, () => new Error("Network unavailable")])(
    "does not mark incomplete course coverage complete", async (failure) => {
      const { call } = setup(failingB(failure, posts));
      const result = await call({ count: 50 });
      expect(parse(result)).toHaveLength(50);
      expect(pagination(result)).toMatchObject({ total: 61, nextOffset: 50, coverageComplete: false, unavailableCourseIds: [COURSE_B.Id] });
    }
  );

  it("uses an unknown total when the sole course has not answered", async () => {
    const { call } = setup(() => { throw mfaPending(); });
    const result = await call({ courseId: COURSE_A.Id });
    expect(result.content[1].text).toContain("Approve the sign-in request");
    expect(pagination(result)).toMatchObject({ total: null, coverageComplete: false, unavailableCourseIds: [COURSE_A.Id] });
  });

  it.each([-1, 0.5])("rejects invalid offset %s", async (offset) => {
    const { call, requested } = single(posts);
    expect((await call({ courseId: COURSE_A.Id, offset })).isError).toBe(true);
    expect(requested).toEqual([]);
  });
});

describe("get_announcements", () => {
  describe("unpublished drafts", () => {
    it.each([
      ["excludes an item with IsPublished false",
        [post(1, "Posted", sept(1)), post(2, "Draft", sept(2), { IsPublished: false })], ["Posted"]],
      ["keeps an item that carries no IsPublished field at all",
        [news({ Id: 1, Title: "No flag", CreatedDate: sept(1), StartDate: sept(1) })], ["No flag"]],
      ["keeps an item with IsPublished true", [post(1, "Posted", sept(1))], ["Posted"]],
    ])("%s", async (_label, posts, expected) => {
      const items = await read(posts);
      expect(items.map((i) => i.title)).toEqual(expected);
    });
  });

  describe("scheduled-date ordering", () => {
    it("sorts by StartDate even when CreatedDate would give the opposite order", async () => {
      // Written Friday, scheduled for Monday; written Saturday, scheduled for Sunday.
      const items = await read([
          post(1, "Scheduled Monday", "2026-09-04T09:00:00.000Z", { StartDate: "2026-09-07T09:00:00.000Z" }),
          post(2, "Scheduled Sunday", "2026-09-05T09:00:00.000Z", { StartDate: "2026-09-06T09:00:00.000Z" }),
        ]);

      expect(items.map((i) => i.title)).toEqual(["Scheduled Monday", "Scheduled Sunday"]);
      expect(items.map((i) => i.date)).toEqual([
        "2026-09-07T09:00:00.000Z",
        "2026-09-06T09:00:00.000Z",
      ]);
    });

    it("falls back to CreatedDate when an item has no StartDate", async () => {
      const items = await read([
        post(1, "No start", sept(10), { StartDate: null }),
        post(2, "Scheduled", sept(1), { StartDate: sept(5) }),
      ]);
      expect(items.map((i) => i.title)).toEqual(["No start", "Scheduled"]);
      expect(items[0].date).toBe("2026-09-10T00:00:00.000Z");
    });

    it("sorts an item with neither date last, not to 1970", async () => {
      const items = await read([
        post(1, "Undated", null),
        post(2, "Oldest real", "2020-01-01T00:00:00.000Z", { StartDate: null }),
        post(3, "Newest real", sept(1), { StartDate: null }),
      ]);
      expect(items.map((i) => i.title)).toEqual(["Newest real", "Oldest real", "Undated"]);
      expect(items[2].date).toBeNull();
    });

    it("keeps the server's own order when two items share a date", async () => {
      const same = "2026-09-01T12:00:00.000Z";
      const items = await read([
        post(1, "First posted", same),
        post(2, "Second posted", same),
      ]);
      expect(items.map((i) => i.title)).toEqual(["First posted", "Second posted"]);
    });
  });

  it("omits createdDate and startDate, keeping only the effective date", async () => {
    const items = await read([post(1, "Posted", sept(1), { StartDate: sept(2) })]);
    expect(items[0]).not.toHaveProperty("createdDate");
    expect(items[0]).not.toHaveProperty("startDate");
    expect(items[0].date).toBe("2026-09-02T00:00:00.000Z");
  });

  it("applies the count slice after filtering and sorting", async () => {
    const items = await read([
      post(1, "Draft newest", sept(9), { IsPublished: false }),
      post(2, "Third", sept(1)),
      post(3, "First", sept(8)),
      post(4, "Second", sept(5)),
    ], { count: 2 });
    // The draft is gone before the slice, so the cap is spent on real posts.
    expect(items.map((i) => i.title)).toEqual(["First", "Second"]);
  });

  describe("the all-courses path", () => {
    it("filters drafts and sorts by StartDate across courses", async () => {
      const { call } = setup(manyCourses({
        [COURSE_A.Id]: [
          post(1, "A draft", sept(9), { IsPublished: false }),
          post(2, "A scheduled Monday", sept(4), { StartDate: sept(7) }),
        ],
        [COURSE_B.Id]: [
          post(3, "B scheduled Sunday", sept(5), { StartDate: sept(6) }),
          post(4, "B no flag", sept(2), { StartDate: null, IsPublished: undefined }),
        ],
      }));

      const items = parse(await call({}));
      expect(items.map((i) => i.title)).toEqual([
        "A scheduled Monday",
        "B scheduled Sunday",
        "B no flag",
      ]);
      expect(items[0]).toMatchObject({ courseId: COURSE_A.Id, courseName: COURSE_A.Name });
      expect(items[2]).toMatchObject({ courseId: COURSE_B.Id, date: "2026-09-02T00:00:00.000Z" });
    });

    /**
     * myenrollments is bookmark-paged. Reading only the first page hides every
     * course past it — on a real Purdue account 44 enrollments come back over
     * several pages, so the later courses' announcements simply vanished.
     */
    it("follows the enrollment bookmark chain instead of stopping at page one", async () => {
      const newsByCourse: Record<number, unknown[]> = {
        [COURSE_A.Id]: [post(1, "A post", sept(8), { StartDate: null })],
        [COURSE_B.Id]: [post(2, "B post", sept(3), { StartDate: null })],
      };

      const { call, requested } = setup((path) => {
        if (path.includes("/enrollments/")) return bookmarkedEnrollments(path);
        const match = path.match(/\/le\/1\.0\/(\d+)\//);
        return match ? newsByCourse[Number(match[1])] ?? [] : [];
      });

      const items = parse(await call({}));
      expect(items.map((i) => i.title)).toEqual(["A post", "B post"]);
      expect(requested.filter((p) => p.includes("/enrollments/"))).toHaveLength(2);
    });

    /**
     * activeOnly is a configured policy, not a constant. With it off the user
     * asked to see past courses; hard-coding isActive=true into the query made
     * the server drop them before the filter ever saw them.
     */
    it("drops isActive=true from the query when activeOnly is off", async () => {
      const respond: Responder = (path) => {
        if (path.includes("/enrollments/")) return filteredEnrollments(path);
        const match = path.match(/\/le\/1\.0\/(\d+)\//);
        if (!match) return [];
        return [post(Number(match[1]), `post ${match[1]}`, sept(1), { StartDate: null })];
      };

      const { call, requested } = setup(respond, withFilter({ activeOnly: false }));

      const items = parse(await call({}));
      expect(requested[0]).not.toContain("isActive=true");
      expect(items.map((i) => i.courseId).sort()).toEqual([COURSE_A.Id, COURSE_B.Id]);
    });

    it("still asks only for active enrollments under the default policy", async () => {
      const { call, requested } = setup(manyCourses({ [COURSE_A.Id]: [] }));
      await call({});
      expect(requested[0]).toContain("isActive=true");
    });

    it("sorts an undated item last and honours count across courses", async () => {
      const { call } = setup(manyCourses({
        [COURSE_A.Id]: [
          post(1, "A undated", null),
          post(2, "A newest", sept(8), { StartDate: null }),
        ],
        [COURSE_B.Id]: [post(3, "B middle", sept(3), { StartDate: null })],
      }));

      const all = parse(await call({}));
      expect(all.map((i) => i.title)).toEqual(["A newest", "B middle", "A undated"]);

      const capped = parse(await call({ count: 2 }));
      expect(capped.map((i) => i.title)).toEqual(["A newest", "B middle"]);
    });
  });

  describe("modifiedSince (#34)", () => {
    const CUTOFF = "2026-09-15T00:00:00.000Z";

    it("emits lastModified on every announcement", async () => {
      const items = await read([post(1, "A", sept(1), { LastModifiedDate: sept(10) })]);
      expect(items[0].lastModified).toBe("2026-09-10T00:00:00.000Z");
    });

    it("returns a bare array, unchanged, when modifiedSince is omitted", async () => {
      const payload = await read([post(1, "A", sept(1))]);
      expect(Array.isArray(payload)).toBe(true);
    });

    it("filters out announcements modified before the cutoff, on the single-course path", async () => {
      const payload = body(await single([
        post(1, "New", sept(1), { LastModifiedDate: sept(20) }),
        post(2, "Old", sept(2), { LastModifiedDate: "2026-01-01T00:00:00.000Z" }),
      ]).call({ courseId: COURSE_A.Id, modifiedSince: CUTOFF }));

      expect(payload.announcements.map((a: any) => a.title)).toEqual(["New"]);
      expect(payload.modifiedSince).toBe(CUTOFF);
      expect(payload.returned).toBe(1);
      expect(payload.filteredOut).toBe(1);
    });

    it("filters across courses on the all-courses path", async () => {
      const { call } = setup(manyCourses({
        [COURSE_A.Id]: [post(1, "A new", sept(1), { LastModifiedDate: sept(20) })],
        [COURSE_B.Id]: [post(2, "B old", sept(1), { LastModifiedDate: "2026-01-01T00:00:00.000Z" })],
      }));

      const result = await call({ modifiedSince: CUTOFF });
      const payload = body(result);

      expect(payload.announcements.map((a: any) => a.title)).toEqual(["A new"]);
      expect(payload.filteredOut).toBe(1);
    });

    it("keeps an announcement with no LastModifiedDate rather than dropping it", async () => {
      const payload = body(await single([post(1, "No timestamp", sept(1), { LastModifiedDate: null })]).call({ courseId: COURSE_A.Id, modifiedSince: CUTOFF }));
      expect(payload.announcements.map((a: any) => a.title)).toEqual(["No timestamp"]);
      expect(payload.filteredOut).toBe(0);
    });

    it("rejects a malformed modifiedSince with a validation error naming the expected format", async () => {
      const { call } = single([]);
      const result = await call({ courseId: COURSE_A.Id, modifiedSince: "yesterday" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/modifiedSince/);
      expect(result.content[0].text).toMatch(/ISO 8601/);
    });
  });
});

describe("get_announcements attachments", () => {
  const attached = (Attachments: unknown) => news({ Id: 1, StartDate: sept(18), Attachments });

  it("lists an announcement's attached files by fileId, fileName and size", async () => {
    const items = await read([attached([{ FileId: 77, FileName: "Field notes prompts.docx", Size: 20480 }])]);
    expect(items[0].attachments).toEqual([
      { fileId: 77, fileName: "Field notes prompts.docx", size: 20480 },
    ]);
  });

  it.each([
    ["on an announcement with no files", []],
    ["when the tenant sends no Attachments field", undefined],
  ])("omits the attachments key %s", async (_label, files) => {
    const items = await read([attached(files)]);
    expect(items[0]).not.toHaveProperty("attachments");
  });

  it("carries the courseId beside attachments on the all-courses path", async () => {
    const item = attached([{ FileId: 77, FileName: "rubric.pdf", Size: 100 }]);
    const { call } = setup(manyCourses({ [COURSE_A.Id]: [item] }));
    const items = parse(await call({}));
    expect(items[0]).toMatchObject({
      courseId: COURSE_A.Id,
      attachments: [{ fileId: 77, fileName: "rubric.pdf", size: 100 }],
    });
  });
});

/**
 * A sign-in that has not finished is not an empty course. AGENTS.md forbids
 * turning a previously successful response into an error. Without
 * modifiedSince the response is always a bare array — changing content[0]'s
 * shape would break every existing caller — so the authPending notice lands
 * in a second content block instead. With modifiedSince the response is
 * already an object, and authPending/unavailableCourseIds/notice join the
 * rest of that JSON.
 */

describe("get_announcements while sign-in is pending", () => {
  it.each([
    ["for a single course instead of an empty list read as success", mfaPending, "Approve the sign-in request"],
    ["when the news route is rejected with 401", (path: string) => new ApiError(401, path, "expired"), "Authentication expired"],
  ])("reports authPending %s", async (_label, failure, message) => {
    const { call } = setup(path => { throw failure(path); });
    const result = await call({ courseId: COURSE_A.Id });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(body(result))).toBe(true);
    expect(body(result)).toEqual([]);
    expect(notice(result)).toContain(message);
  });

  it("keeps the courses that answered when only one course's sign-in is pending", async () => {
    const { call } = setup(failingB(mfaPending, [news({ Id: 1, StartDate: sept(18), IsPublished: true })]));
    const result = await call({});

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].courseId).toBe(COURSE_A.Id);
    expect(notice(result)).toContain(String(COURSE_B.Id));
  });

  it("still returns a bare array when the only failure is non-auth", async () => {
    const { call } = setup(failingB(forbidden, [news({ Id: 1, StartDate: sept(18), IsPublished: true })]));
    const result = await call({});

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
  });

  it("keeps the modifiedSince object shape and adds authPending alongside it", async () => {
    const { call } = setup(failingB(mfaPending));
    const result = await call({ modifiedSince: "2026-01-01T00:00:00Z" });

    expect(result.isError).toBeUndefined();
    const parsed = body(result);
    expect(parsed.modifiedSince).toBe("2026-01-01T00:00:00Z");
    expect(parsed.authPending).toBe(true);
    expect(parsed.unavailableCourseIds).toEqual([COURSE_B.Id]);
  });
});

/**
 * A course whose news route failed (not a pending sign-in) used to be only a
 * bare id in pagination.unavailableCourseIds, with no name and no notice, so
 * an agent read it as "no new announcements" (#456).
 */
describe("get_announcements names courses it could not read", () => {
  it.each([
    ["a 403", () => new ApiError(403, "/news/", "Forbidden"), 403],
    ["a 500", () => new ApiError(500, "/news/", "Server error"), 500],
    ["a network error", () => new Error("Network unavailable"), null],
  ])("keeps the bare array and adds a notice and unreadCourses for %s", async (_label, failure, status) => {
    const { call } = setup(failingB(failure));

    const result = await call({});

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(body(result))).toBe(true);
    expect(body(result)).toHaveLength(1);
    expect(notice(result)).toContain(`"${COURSE_B.Name}" ${COURSE_B.Id}`);
    expect(notice(result)).toContain("Do not tell the user those courses have no announcements");
    expect(pageBlock(result).unreadCourses).toEqual([
      { courseId: COURSE_B.Id, courseName: COURSE_B.Name, status },
    ]);
    expect(pageBlock(result).pagination.unavailableCourseIds).toEqual([COURSE_B.Id]);
  });

  it("adds unreadCourses and a notice to the modifiedSince object", async () => {
    const { call } = setup(failingB(() => new ApiError(403, "/news/", "Forbidden")));

    const parsed = body(await call({ modifiedSince: "2026-01-01T00:00:00Z" }));

    expect(parsed.announcements).toHaveLength(1);
    expect(parsed.unreadCourses).toEqual([{ courseId: COURSE_B.Id, courseName: COURSE_B.Name, status: 403 }]);
    expect(parsed.notice).toContain(COURSE_B.Name);
    expect(parsed.authPending).toBeUndefined();
  });

  it("puts the sign-in and unread sentences in one notice block", async () => {
    const COURSE_C = { Id: 303, Name: "PHYS 172", Code: "phys172" };
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B, COURSE_C);
      if (path.includes(`/le/1.0/${COURSE_B.Id}/`)) throw mfaPending();
      if (path.includes(`/le/1.0/${COURSE_C.Id}/`)) throw new ApiError(403, path, "Forbidden");
      return [];
    });

    const result = await call({});

    expect(result.content).toHaveLength(3);
    expect(notice(result)).toContain("Approve the sign-in request");
    expect(notice(result)).toContain(`"${COURSE_C.Name}" ${COURSE_C.Id}`);
    expect(pageBlock(result).unreadCourses).toEqual([{ courseId: COURSE_C.Id, courseName: COURSE_C.Name, status: 403 }]);
  });

  it("adds nothing when every course answered", async () => {
    const { call } = setup(manyCourses({ [COURSE_A.Id]: [post(1, "Welcome", sept(1))], [COURSE_B.Id]: [] }));

    const result = await call({});

    expect(result.content).toHaveLength(2);
    expect(pageBlock(result).unreadCourses).toBeUndefined();
  });
});

/**
 * D2L_CURRENT_ONLY, D2L_INCLUDE_COURSES and D2L_EXCLUDE_COURSES remove courses
 * the agent cannot know about. A removed course must be named, not read as a
 * course with no new announcements (#490).
 */
describe("get_announcements courses hidden by the course settings", () => {
  const twoCourses = manyCourses({ [COURSE_A.Id]: [], [COURSE_B.Id]: [] });
  it("names an excluded course next to pagination and in the notice, and does not query it", async () => {
    const { call, requested } = setup(twoCourses, withFilter({ excludeCourseIds: [COURSE_B.Id] }));

    const result = await call({});

    expect(Array.isArray(body(result))).toBe(true);
    expect(pageBlock(result).hiddenCourseIds).toEqual([COURSE_B.Id]);
    expect(notice(result)).toContain("D2L_EXCLUDE_COURSES");
    expect(notice(result)).toContain(String(COURSE_B.Id));
    expect(notice(result)).toContain("Do not tell the user those courses have no announcements");
    expect(requested.some((p) => p.includes(`/${COURSE_B.Id}/`))).toBe(false);
  });

  it("adds hiddenCourseIds and the notice to the modifiedSince object", async () => {
    const { call } = setup(twoCourses, withFilter({ includeCourseIds: [COURSE_A.Id] }));

    const parsed = body(await call({ modifiedSince: "2026-01-01T00:00:00Z" }));

    expect(parsed.hiddenCourseIds).toEqual([COURSE_B.Id]);
    expect(parsed.notice).toContain("D2L_INCLUDE_COURSES");
  });

  it("adds nothing when the settings hide no course", async () => {
    const { call } = setup(manyCourses({ [COURSE_A.Id]: [post(1, "Welcome", sept(1))], [COURSE_B.Id]: [] }), withFilter({ excludeCourseIds: [999] }));

    const result = await call({});

    expect(result.content).toHaveLength(2);
    expect(pageBlock(result).hiddenCourseIds).toBeUndefined();
  });

  it("does not count a course that only activeOnly removed", async () => {
    const { call } = setup((path) => {
      if (path.includes("/enrollments/")) {
        return { Items: [enrollmentItem(COURSE_A), enrollmentItem(COURSE_B, false)] };
      }
      return [];
    }, withFilter({ excludeCourseIds: [COURSE_A.Id] }));

    const parsed = body(await call({ modifiedSince: "2026-01-01T00:00:00Z" }));

    expect(parsed.hiddenCourseIds).toEqual([COURSE_A.Id]);
    expect(parsed.notice).not.toContain(String(COURSE_B.Id));
  });
});

/**
 * An empty list cannot tell "none" from "could not read". When Brightspace
 * answered for everything that was asked and there is nothing, the answer says
 * so in plain words and sets confirmedNone. The shape callers get is unchanged.
 */
describe("get_announcements says when there are none", () => {
  const nothing = manyCourses({ [COURSE_A.Id]: [], [COURSE_B.Id]: [] });

  it("confirms none for one course and keeps the bare array", async () => {
    const result = await single([]).call({ courseId: COURSE_A.Id });

    expect(body(result)).toEqual([]);
    expect(notice(result)).toContain("this course has no announcements");
    expect(notice(result)).toContain("not a failed read");
    expect(pageBlock(result).confirmedNone).toBe(true);
    expect(pagination(result)).toMatchObject({ total: 0, coverageComplete: true });
  });

  it("counts a course with only drafts as having none", async () => {
    const result = await single([post(1, "Draft", sept(1), { IsPublished: false })]).call({ courseId: COURSE_A.Id });

    expect(pageBlock(result).confirmedNone).toBe(true);
  });

  it("adds confirmedNone and the notice to the modifiedSince object for one course", async () => {
    const parsed = body(await single([]).call({ courseId: COURSE_A.Id, modifiedSince: "2026-01-01T00:00:00Z" }));

    expect(parsed).toMatchObject({ announcements: [], returned: 0, confirmedNone: true });
    expect(parsed.notice).toContain("this course has no announcements");
  });

  it("confirms none across courses when every course answered", async () => {
    const result = await setup(nothing).call({});

    expect(body(result)).toEqual([]);
    expect(notice(result)).toContain("none of them has an announcement");
    expect(pageBlock(result).confirmedNone).toBe(true);
  });

  it("adds confirmedNone and the notice to the modifiedSince object across courses", async () => {
    const parsed = body(await setup(nothing).call({ modifiedSince: "2026-01-01T00:00:00Z" }));

    expect(parsed.confirmedNone).toBe(true);
    expect(parsed.notice).toContain("none of them has an announcement");
  });

  it("does not confirm none when a post exists", async () => {
    const result = await single([post(1, "Welcome", sept(1))]).call({ courseId: COURSE_A.Id });

    expect(pageBlock(result).confirmedNone).toBeUndefined();
    expect(result.content).toHaveLength(2);
  });

  it("does not confirm none when posts exist but none changed since modifiedSince", async () => {
    const parsed = body(await single([post(1, "Old", sept(1))]).call({ courseId: COURSE_A.Id, modifiedSince: "2030-01-01T00:00:00Z" }));

    expect(parsed).toMatchObject({ returned: 0, filteredOut: 1 });
    expect(parsed.confirmedNone).toBeUndefined();
  });

  it.each([
    ["a course that could not be read", () => setup(failingB(() => new ApiError(500, "/news/", "Server error"), [])).call({})],
    ["a course whose sign-in is pending", () => setup((path) => {
      if (path.includes("/enrollments/")) return enrollments(COURSE_A, COURSE_B);
      if (path.includes(`/le/1.0/${COURSE_B.Id}/`)) throw mfaPending();
      return [];
    }).call({})],
    ["a course the settings hide", () => setup(nothing, withFilter({ excludeCourseIds: [COURSE_B.Id] })).call({})],
  ])("never confirms none with %s", async (_label, run) => {
    const result = await run();

    expect(pageBlock(result).confirmedNone).toBeUndefined();
    expect(result.content.map((item: any) => item.text).join(" ")).not.toContain("not a failed read");
  });

  it.each([
    ["the student is in no course", { Items: [] }],
    ["every course is closed", { Items: [enrollmentItem(COURSE_A, false)] }],
  ])("never confirms none when no course was asked because %s", async (_, page) => {
    const { call, requested } = setup(path => path.includes("/enrollments/") ? page : []);
    const result = await call({});

    expect(requested.some(path => path.endsWith("/news/"))).toBe(false);
    expect(pageBlock(result).confirmedNone).toBeUndefined();
    expect(result.content.map((item: any) => item.text).join(" ")).not.toContain("not a failed read");
  });

  it("never confirms none for one course whose sign-in is pending", async () => {
    const result = await setup(() => { throw mfaPending(); }).call({ courseId: COURSE_A.Id });

    expect(pageBlock(result).confirmedNone).toBeUndefined();
    expect(pageBlock(result).pagination).toMatchObject({ coverageComplete: false });
  });
});
