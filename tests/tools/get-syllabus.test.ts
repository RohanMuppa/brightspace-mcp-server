import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { toolHandler, le, lp, parse } from "./tool-fixtures.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerGetSyllabus } from "../../src/tools/get-syllabus.js";
import { ApiError, CredentialRejectedError } from "../../src/api/index.js";

/**
 * A course whose syllabus lives behind an LTI tool (e.g. Simple Syllabus) has
 * an empty overview and no attachment, so get_syllabus used to answer as if
 * the course had no syllabus at all. It now names the LTI sources it found and
 * says plainly that it cannot read them.
 */

const COURSE_ID = 101;

/** The tests never reach a real Simple Syllabus: a request no test routes fails like a lost connection. */
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new TypeError("fetch failed");
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Routes {
  overview?: unknown;
  toc?: unknown;
  ltiLinks?: unknown;
  /** LTI Advantage (1.3) links; defaults to an empty page. */
  ltiAdvantageLinks?: unknown;
  /** The student's enrollments (OrgUnit rows); defaults to none. An Error is thrown instead. */
  enrollments?: unknown;
  attachment?: () => Response;
}

function setup(routes: Routes) {
  const respond = (value: unknown, path: string) => {
    if (value instanceof Error) throw value;
    if (value === undefined) throw new ApiError(404, path, "Not Found");
    return value;
  };
  const apiClient = {
    le,
    leGlobal: (p: string) => `/d2l/api/le/1.0${p}`,
    lp,
    get: vi.fn(async (path: string) => {
      if (path.includes("/enrollments/myenrollments/")) {
        if (routes.enrollments instanceof Error) throw routes.enrollments;
        return { Items: routes.enrollments ?? [], PagingInfo: { HasMoreItems: false, Bookmark: null } };
      }
      if (path.endsWith(`/${COURSE_ID}/overview`)) return respond(routes.overview, path);
      if (path.endsWith("/content/toc")) return respond(routes.toc, path);
      if (path.endsWith(`/lti/link/${COURSE_ID}/`)) return respond(routes.ltiLinks, path);
      if (path.endsWith(`/ltiadvantage/links/orgunit/${COURSE_ID}/`)) {
        return respond("ltiAdvantageLinks" in routes ? routes.ltiAdvantageLinks : { Objects: [], Next: null }, path);
      }
      throw new ApiError(404, path, "Not Found");
    }),
    getRaw: vi.fn(async () => {
      if (routes.attachment) return routes.attachment();
      throw new ApiError(404, "/overview/attachment", "Not Found");
    }),
  };

  return toolHandler(registerGetSyllabus, apiClient);
}

function raw(overrides: Routes = {}, args: object = {}) {
  // Explicit undefined models a missing endpoint, distinct from a successful empty response.
  const call = setup({ overview: { Description: null }, toc: tocWith([]), ltiLinks: [], ...overrides });
  return call({ courseId: COURSE_ID, ...args });
}

const syllabus = async (routes?: Routes, args?: object) => parse(await raw(routes, args));

function tocWith(topics: unknown[]) {
  return { Modules: [{ ModuleId: 1, Title: "Start Here", Modules: [], Topics: topics }] };
}

const simpleLinks = () => [{ LtiLinkId: 7, Title: "Simple Syllabus", Url: "https://s.example/lti", IsVisible: true }];

describe("get_syllabus external LTI syllabus sources", () => {
  const advantage = (...Objects: unknown[]) => syllabus({ ltiAdvantageLinks: { Objects, Next: null } });
  const privateLink = (Title: string, path: string) => ({
    LtiLinkId: 7, Title, IsVisible: true, Key: "consumer-key", PlainSecret: "shh",
    Url: `https://school.simplesyllabus.com/${path}?token=secret`,
  });

  it("reports an active syllabus LTI link from the course's LTI links", async () => {
    const result = await syllabus({ ltiLinks: [privateLink("Simple Syllabus", "api2/lti")] });

    expect(result.externalSyllabusSources).toEqual([
      {
        title: "Simple Syllabus",
        location: "lti-link",
        url: "https://school.simplesyllabus.com/api2/lti",
      },
    ]);
  });

  it("never echoes LTI keys, secrets, or launch query parameters", async () => {
    const text = JSON.stringify(await syllabus({ ltiLinks: [privateLink("Syllabus", "launch")] }));

    expect(text).not.toMatch(/consumer-key|shh|token=secret/);
  });

  it.each([
    ["skips LTI links that are hidden", { LtiLinkId: 7, Title: "Syllabus", Url: "https://x.example/lti", IsVisible: false }],
    ["skips LTI links unrelated to the syllabus", { LtiLinkId: 8, Title: "Gradescope", Url: "https://www.gradescope.com/lti", IsVisible: true }],
  ] as const)("%s", async (_name, link) => {
    const result = await syllabus({ ltiLinks: [link] });
    expect(result.externalSyllabusSources).toBeUndefined();
  });

  it("reports a syllabus LTI topic found in course content", async () => {
    const topic = {
      TopicId: 9, Title: "Course Syllabus", TypeIdentifier: "Link",
      Url: "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=ABC-1",
    };
    const policies = { ModuleId: 2, Title: "Policies", Modules: [], Topics: [topic] };
    const result = await syllabus({
      toc: { Modules: [{ ModuleId: 1, Title: "Course Info", Topics: [], Modules: [policies] }] },
      ltiLinks: new ApiError(403, "/lti/link/101/", "Forbidden"),
    });

    expect(result.externalSyllabusSources).toEqual([
      {
        title: "Course Syllabus",
        location: "content",
        url: "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=ABC-1",
      },
    ]);
  });

  it("strips D2L session params from a content-topic source URL but keeps its routing params (#187)", async () => {
    const Url = "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=fixture" +
      "&d2lSessionVal=TEST_SESSION&d2lSecureSessionVal=TEST_SECURE";
    const result = await syllabus({ toc: tocWith([{ TopicId: 9, Title: "Course Syllabus", TypeIdentifier: "Link", Url }]) });
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain("TEST_SESSION");
    expect(serialized).not.toContain("TEST_SECURE");
    expect(serialized).not.toMatch(/d2lSessionVal|d2lSecureSessionVal/i);
    expect(result.externalSyllabusSources).toEqual([
      {
        title: "Course Syllabus",
        location: "content",
        url: "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=fixture",
      },
    ]);
  });

  it("ignores syllabus-titled content that is not an LTI launch", async () => {
    const topic = { TopicId: 3, Title: "Syllabus.pdf", TypeIdentifier: "File", Url: "/content/enforced/101/Syllabus.pdf" };
    const result = await syllabus({ toc: tocWith([topic]) });

    expect(result.externalSyllabusSources).toBeUndefined();
  });

  it("explains that an external syllabus source cannot be read by the server", async () => {
    const result = await syllabus({ ltiLinks: simpleLinks() });

    expect(result.externalSyllabusNote).toMatch(/LTI/);
  });

  it("reports LTI sources even when the course has no overview at all", async () => {
    const result = await syllabus({ overview: undefined, ltiLinks: simpleLinks() });

    expect(result.externalSyllabusSources).toHaveLength(1);
  });

  it("reports an enabled syllabus LTI Advantage link, such as a navbar Simple Syllabus (#449)", async () => {
    const result = await advantage({
      LinkId: 9, IsEnabled: true, IsAvailable: true, Name: "Simple Syllabus",
      URL: "https://purdue.simplesyllabus.com/api2/lti13?ctx=abc",
      CustomParameters: [{ Name: "secret", Value: "do-not-echo" }],
    });

    expect(result.externalSyllabusSources).toEqual([
      { title: "Simple Syllabus", location: "lti-link", url: "https://purdue.simplesyllabus.com/api2/lti13" },
    ]);
    expect(JSON.stringify(result)).not.toContain("do-not-echo");
  });

  it("skips LTI Advantage links that are disabled or unavailable", async () => {
    const result = await advantage(
      { LinkId: 9, IsEnabled: false, IsAvailable: true, Name: "Syllabus", URL: "https://a.example/lti13" },
      { LinkId: 10, IsEnabled: true, IsAvailable: false, Name: "Syllabus", URL: "https://b.example/lti13" },
    );

    expect(result.externalSyllabusSources).toBeUndefined();
  });

  it("reports a forbidden LTI Advantage lookup as permission-denied", async () => {
    const result = await syllabus({
      ltiAdvantageLinks: new ApiError(403, "/ltiadvantage/links/orgunit/101/", "Forbidden"),
    });

    expect(result.externalSyllabusDiscovery.unavailable).toEqual([
      { lookup: "lti-advantage-links", reason: "permission-denied", status: 403 },
    ]);
    expect(result.externalSyllabusDiscovery.note).toMatch(/LTI Advantage links: permission denied/);
  });

  it("still returns the overview when both LTI lookups fail", async () => {
    const result = await syllabus({
      overview: { Description: { Text: "Welcome", Html: "<p>Welcome</p>" } },
      toc: new ApiError(403, "/content/toc", "Forbidden"),
      ltiLinks: new ApiError(403, "/lti/link/101/", "Forbidden"),
    });

    expect(result.description).toContain("Welcome");
  });
});

describe("get_syllabus overview description", () => {
  const literal = '  Read "Getting Started".\nUse [brackets] and *literal stars*.  ';

  it.each([
    { label: "returns literal plain text when the HTML is empty", description: { Text: literal, Html: "" }, expected: literal },
    { label: "keeps HTML Markdown when plain text differs", description: { Text: "Alternate plain text", Html: "<p>Read <strong>the guide</strong>.</p>" }, expected: "Read **the guide**." },
    { label: "returns null when both overview formats are blank", description: { Text: "  ", Html: "" }, expected: null },
    { label: "keeps a missing description null", description: null, expected: null },
  ])("$label", async ({ description, expected }) => {
    const result = await syllabus({ overview: { Description: description } });
    expect(result.description).toBe(expected);
  });
});

describe("get_syllabus external discovery outcome (#188)", () => {
  const networkError = () => new TypeError("fetch failed");

  it("adds no discovery notice when a source was found and every lookup succeeded", async () => {
    const result = await syllabus({ toc: { Modules: [] }, ltiLinks: simpleLinks() });

    expect(result.externalSyllabusSources).toHaveLength(1);
    expect(result.externalSyllabusDiscovery).toBeUndefined();
  });

  it("says the course navbar was not checked when every lookup succeeds with nothing found (#449)", async () => {
    const result = await syllabus({ toc: { Modules: [] } });

    expect(result.externalSyllabusSources).toBeUndefined();
    expect(result.externalSyllabusNote).toBeUndefined();
    expect(result.externalSyllabusDiscovery).toMatchObject({
      complete: false,
      unavailable: [],
      notChecked: ["course-navbar"],
    });
    expect(result.externalSyllabusDiscovery.note).toMatch(/navbar/);
    expect(result.externalSyllabusDiscovery.note).toMatch(/does not mean the course has no syllabus/);
  });

  it("does not claim the course has no syllabus when the overview 404s and nothing was found (#449)", async () => {
    const result = await syllabus({ overview: undefined, toc: { Modules: [] } });

    expect(result.message).not.toBe("No syllabus/overview found for this course.");
    expect(result.message).toMatch(/navbar/);
    expect(result.externalSyllabusDiscovery.notChecked).toEqual(["course-navbar"]);
  });

  it("reports both lookups as permission-denied when they return 403", async () => {
    const result = await syllabus({
      toc: new ApiError(403, "/content/toc", "Forbidden: secret body"),
      ltiLinks: new ApiError(403, "/lti/link/101/", "Forbidden: secret body"),
    });

    expect(result.description).toBeNull();
    expect(result.externalSyllabusSources).toBeUndefined();
    expect(result.externalSyllabusDiscovery).toMatchObject({
      complete: false,
      unavailable: [
        { lookup: "lti-links", reason: "permission-denied", status: 403 },
        { lookup: "content-toc", reason: "permission-denied", status: 403 },
      ],
    });
    expect(result.externalSyllabusDiscovery.note).toMatch(/permission denied/);
    expect(JSON.stringify(result)).not.toContain("secret body");
  });

  it("reports transport failures distinctly from permission failures", async () => {
    const result = await syllabus({ toc: networkError(), ltiLinks: networkError() });

    expect(result.externalSyllabusDiscovery.unavailable).toEqual([
      { lookup: "lti-links", reason: "request-failed" },
      { lookup: "content-toc", reason: "request-failed" },
    ]);
    expect(result.externalSyllabusDiscovery.note).toMatch(/network error/);
    expect(JSON.stringify(result)).not.toContain("fetch failed");
  });

  it("does not claim the course has no syllabus when the overview 404s and discovery failed", async () => {
    const result = await syllabus({
      overview: undefined,
      toc: new ApiError(403, "/content/toc", "Forbidden"),
      ltiLinks: networkError(),
    });

    expect(result.message).not.toBe("No syllabus/overview found for this course.");
    expect(result.message).toMatch(/incomplete/);
    expect(result.externalSyllabusDiscovery.unavailable).toEqual([
      { lookup: "lti-links", reason: "request-failed" },
      { lookup: "content-toc", reason: "permission-denied", status: 403 },
    ]);
  });

  it("reports partial discovery: sources from the lookup that worked, notice for the one that failed", async () => {
    const result = await syllabus({ toc: networkError(), ltiLinks: simpleLinks() });

    expect(result.externalSyllabusSources).toHaveLength(1);
    expect(result.externalSyllabusNote).toMatch(/LTI/);
    expect(result.externalSyllabusDiscovery).toMatchObject({
      complete: false,
      unavailable: [{ lookup: "content-toc", reason: "request-failed" }],
    });
  });

  it("reports partial discovery with nothing found when one lookup succeeds empty and the other is forbidden", async () => {
    const result = await syllabus({
      toc: { Modules: [] },
      ltiLinks: new ApiError(403, "/lti/link/101/", "Forbidden"),
    });

    expect(result.externalSyllabusSources).toBeUndefined();
    expect(result.externalSyllabusDiscovery.unavailable).toEqual([
      { lookup: "lti-links", reason: "permission-denied", status: 403 },
    ]);
  });
});

function attachmentDirectory() {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "syllabus-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return () => dir;
}

describe("get_syllabus requested save without a course overview", () => {
  const dir = attachmentDirectory();

  it.each([
    ["without an external source", []],
    ["with an external source", simpleLinks()],
  ] as const)("reports that no attachment was checked or saved %s", async (_label, ltiLinks) => {
    const attachment = vi.fn(() => new Response("unused fictional attachment"));
    const routes = { overview: undefined, ltiLinks, attachment };
    const inline = await syllabus(routes);
    const { download, ...disk } = await syllabus(routes, { downloadPath: dir() });
    expect(inline.download).toBeUndefined();
    expect(disk).toEqual(inline);
    expect(attachment).not.toHaveBeenCalled();
    expect(await fs.readdir(dir())).toEqual([]);
    expect(download).toEqual({
      success: false,
      error: "The course overview was not found in Brightspace, so the syllabus attachment was not checked and nothing was saved. Check the course in Brightspace.",
    });
  });
});

describe("get_syllabus attachment filename (#247)", () => {
  const dir = attachmentDirectory();

  it.each([
    ["decodes an RFC 5987 filename* into the name saved on disk", "attachment; filename*=UTF-8''Course%20Syllabus.txt", "Course Syllabus.txt"],
    ["decodes a percent-encoded non-ASCII filename*", "attachment; filename*=UTF-8''%E6%95%99%E5%AD%A6.txt", "教学.txt"],
    ["keeps a plain quoted filename as given", 'attachment; filename="Fall Syllabus.txt"', "Fall Syllabus.txt"],
    ["decodes a filename* name once, so a real %25 in the name survives (#436)", "attachment; filename*=UTF-8''a%2525b.txt", "a%25b.txt"],
  ])("%s", async (_name, disposition, expected) => {
    const headers = { "Content-Disposition": disposition };
    const attachment = () => new Response("plain syllabus text", { status: 200, headers });
    const out = await syllabus({ toc: undefined, ltiLinks: undefined, attachment }, { downloadPath: dir() });
    expect(out.download?.success).toBe(true);
    expect(path.basename(out.download.filePath)).toBe(expected);
  });

  it.each([
    ["ENOSPC", /storage limit is full/], ["EDQUOT", /storage limit is full/],
    ["EACCES", /permission was denied/], ["EPERM", /permission was denied/],
    ["EROFS", /read-only drive/], ["EBUSY", /Another program is using/],
    ["EIO", /^Failed to save attachment to disk\.$/],
  ])("reports a %s attachment write failure without losing the syllabus result", async (code, advice) => {
    const failure = Object.assign(new Error("simulated write detail"), { code, syscall: "write" });
    const write = vi.spyOn(fs, "writeFile").mockRejectedValueOnce(failure);
    try {
      const attachment = () => new Response("Synthetic syllabus", {
        headers: { "Content-Disposition": 'attachment; filename="Syllabus.txt"' },
      });
      const result = await raw({ attachment }, { downloadPath: dir() });

      expect(write).toHaveBeenCalledTimes(1);
      expect(result.isError).toBeUndefined();
      const out = parse(result);
      expect(out).toMatchObject({ hasAttachment: true, download: { success: false } });
      expect(out.download.error).toMatch(advice);
      expect(out.download.error).not.toContain("simulated write detail");
      expect(await fs.readdir(dir())).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  it("says a 0-byte attachment is empty on Brightspace, and saves nothing (#436)", async () => {
    const out = await syllabus({
      toc: undefined, ltiLinks: undefined,
      attachment: () => new Response(new Uint8Array(0), { status: 200, headers: { "Content-Disposition": 'attachment; filename="Syllabus.pdf"' } }),
    }, { downloadPath: dir() });
    expect(out.download.success).toBe(false);
    expect(out.download.error).toMatch(/empty \(0 bytes\) on Brightspace/);
    expect(await fs.readdir(dir())).toEqual([]);
  });
});

// A 401 left over after signing in failed is not a permission the student
// lacks: the lookup never ran, so the whole call fails with the sign-in answer.
describe("get_syllabus when signing in fails part-way", () => {
  it("fails with the paste-a-fresh-one guidance instead of reporting permission-denied", async () => {
    const guidance = "The pasted D2L_SESSION_COOKIE has expired. Copy a fresh pair.";
    const result = await raw({ toc: new CredentialRejectedError("/content/toc", guidance) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(guidance);
  });
});

// Only a 404 means the course has no syllabus attachment. Any other failure
// leaves that unknown, and the result must say so instead of `hasAttachment: false`.
describe("get_syllabus when the attachment can't be read (#414)", () => {
  const dir = attachmentDirectory();

  const failingWith = (error: Error) => () => {
    throw error;
  };

  it("adds no unreadable flag when the attachment 404s", async () => {
    const result = await syllabus();
    expect(result.hasAttachment).toBe(false);
    expect(result.attachmentUnreadable).toBeUndefined();
    expect(result.attachmentNote).toBeUndefined();
  });

  it.each([
    ["a 403", new ApiError(403, "/overview/attachment", "Forbidden")],
    ["a 500", new ApiError(500, "/overview/attachment", "Server Error")],
    ["a network failure", new TypeError("fetch failed")],
  ])("flags the attachment as unreadable after %s", async (_label, error) => {
    const result = await syllabus({ attachment: failingWith(error) });
    expect(result.attachmentUnreadable).toBe(true);
    expect(result.attachmentNote).toMatch(/could not be read/);
    expect(result.attachmentNote).toMatch(/Do not report the course as having no syllabus attachment/);
  });

  it("says the download failed because the attachment was unreadable, not missing", async () => {
    const result = await syllabus({
      attachment: failingWith(new ApiError(500, "/overview/attachment", "Server Error")),
    }, { downloadPath: dir() });
    expect(result.download.success).toBe(false);
    expect(result.download.error).toMatch(/could not be read/);
    expect(result.download.error).not.toMatch(/No attachment found/);
  });

  it("keeps the no-attachment download error when the attachment 404s", async () => {
    const result = await syllabus({}, { downloadPath: dir() });
    expect(result.download.error).toBe("No attachment found for this course's syllabus.");
  });

  it("passes a rejected credential through instead of hiding it", async () => {
    const guidance = "The pasted D2L_SESSION_COOKIE has expired. Copy a fresh pair.";
    const result = await raw({
      attachment: failingWith(new CredentialRejectedError("/overview/attachment", guidance)),
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(guidance);
  });
});

describe("get_syllabus reads a Simple Syllabus course from the school's public library", () => {
  const SIMPLE_LINK = [{ LtiLinkId: 7, Title: "Simple Syllabus", Url: "https://purdue.simplesyllabus.com/ui/lti-launch", IsVisible: true }];
  const ENROLLMENT = [{ OrgUnit: { Id: COURSE_ID, Name: "Fall 2026 ECE 36200-001 LEC", Code: "wl.202710.ECE.36200.001" } }];

  const course = () => syllabus({ ltiLinks: SIMPLE_LINK, enrollments: ENROLLMENT });

  function library(docProperties: Record<string, unknown> = { ca_5: String(COURSE_ID) }) {
    const requested: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      const u = new URL(url);
      requested.push(`${u.origin}${u.pathname}?${u.searchParams}`);
      if (u.pathname === "/api2/doc-library-search") {
        return new Response(JSON.stringify({
          items: [{ code: "hb82e6wjd", title: "ECE (WL) 36200 001", term_name: "WL Fall 2026", entity_type: "section" }],
          pagination: { total: 1 },
        }));
      }
      const doc_data = {
        code: "hb82e6wjd", properties: docProperties,
        components: [{ html: "<h2>Grading</h2><p>Exams are 70%.</p>", sort_order: 1, is_public: true }],
      };
      return new Response(JSON.stringify({ items: [{ doc_data }] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    return requested;
  }

  it("adds the syllabus text, its source and the match confidence, and keeps the existing fields", async () => {
    library();
    const result = await course();

    expect(result.simpleSyllabus).toMatchObject({
      status: "found",
      matchConfidence: "exact",
      source: { title: "ECE (WL) 36200 001", url: "https://purdue.simplesyllabus.com/en-US/doc/hb82e6wjd" },
    });
    expect(result.simpleSyllabus.markdown).toContain("Exams are 70%.");
    expect(result.courseId).toBe(COURSE_ID);
    expect(result.description).toBeNull();
    expect(result.externalSyllabusSources).toEqual([
      { title: "Simple Syllabus", location: "lti-link", url: "https://purdue.simplesyllabus.com/ui/lti-launch" },
    ]);
    expect(result.externalSyllabusNote).toMatch(/cannot launch LTI tools/);
    expect(result.externalSyllabusNote).toMatch(/simpleSyllabus says what it found/);
  });

  it("asks the site named by the LTI link, and sends nothing about the student", async () => {
    const requested = library();
    await course();

    expect(requested).toEqual([
      "https://purdue.simplesyllabus.com/api2/doc-library-search?search=ECE+36200+001&page=0&size=50",
      "https://purdue.simplesyllabus.com/api2/doc-full-page-get?code=hb82e6wjd",
    ]);
  });

  it("also reads it when the course has no overview at all (404)", async () => {
    library();
    const result = await syllabus({ overview: undefined, ltiLinks: SIMPLE_LINK, enrollments: ENROLLMENT });

    expect(result.simpleSyllabus.status).toBe("found");
    expect(result.message).toMatch(/Simple Syllabus was read/);
    expect(result.message).not.toMatch(/No syllabus\/overview found/);
  });

  it("returns likely, with a warning to confirm, when the document does not name the course", async () => {
    library({ ca_9: "LEC" });
    const result = await course();

    expect(result.simpleSyllabus).toMatchObject({ status: "found", matchConfidence: "likely" });
    expect(result.simpleSyllabus.note).toMatch(/confirm/);
  });

  it("says unavailable, not that there is no syllabus, when the library cannot be reached", async () => {
    const result = await course();

    expect(result.simpleSyllabus).toMatchObject({ status: "unavailable", reason: "search-failed" });
    expect(result.simpleSyllabus.note).toMatch(/not proof/);
    expect(result.simpleSyllabus.markdown).toBeUndefined();
    expect(result.externalSyllabusSources).toHaveLength(1);
  });

  const link = (Url: string) => ({ LtiLinkId: 7, Title: "Syllabus", Url, IsVisible: true });

  async function withoutLibrary(ltiLinks: unknown[], enrollments: unknown = ENROLLMENT) {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    return { result: await syllabus({ ltiLinks, enrollments }), fetchMock };
  }

  it("says unavailable when the course's code and name cannot be read, without calling the library", async () => {
    const enrollments = new ApiError(500, "/enrollments/myenrollments/", "boom");
    const { result, fetchMock } = await withoutLibrary(SIMPLE_LINK, enrollments);

    expect(result.simpleSyllabus).toMatchObject({ status: "unavailable", reason: "course-info" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not contact anyone for a syllabus tool that is not Simple Syllabus", async () => {
    const { result, fetchMock } = await withoutLibrary([link("https://syllabus.example.edu/launch")]);

    expect(result.externalSyllabusSources).toHaveLength(1);
    expect(result.simpleSyllabus).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow an LTI link that only looks like Simple Syllabus", async () => {
    const { result, fetchMock } = await withoutLibrary([link("https://169.254.169.254/simplesyllabus.com")]);

    expect(result.simpleSyllabus).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
