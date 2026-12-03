import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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
    le: (orgUnitId: number, p: string) => `/d2l/api/le/1.0/${orgUnitId}${p}`,
    leGlobal: (p: string) => `/d2l/api/le/1.0${p}`,
    lp: (p: string) => `/d2l/api/lp/1.0${p}`,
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

  let handler: (args: unknown) => Promise<any>;
  const server = {
    registerTool: (_n: string, _m: unknown, fn: (args: unknown) => Promise<any>) => {
      handler = fn;
    },
  };
  registerGetSyllabus(server as any, apiClient as any);
  const call = async (extraArgs: Record<string, unknown> = {}) => {
    const res = await handler!({ courseId: COURSE_ID, ...extraArgs });
    return JSON.parse(res.content[0].text);
  };
  /** The tool result itself, for answers that are errors rather than JSON. */
  const raw = (extraArgs: Record<string, unknown> = {}) => handler!({ courseId: COURSE_ID, ...extraArgs });
  return Object.assign(call, { raw });
}

const EMPTY_OVERVIEW = { Description: null };

function tocWith(topics: unknown[]) {
  return { Modules: [{ ModuleId: 1, Title: "Start Here", Modules: [], Topics: topics }] };
}

describe("get_syllabus external LTI syllabus sources", () => {
  it("reports an active syllabus LTI link from the course's LTI links", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [
        {
          LtiLinkId: 7,
          Title: "Simple Syllabus",
          Url: "https://school.simplesyllabus.com/api2/lti?token=secret",
          IsVisible: true,
          Key: "consumer-key",
          PlainSecret: "shh",
        },
      ],
    });

    const result = await call();

    expect(result.externalSyllabusSources).toEqual([
      {
        title: "Simple Syllabus",
        location: "lti-link",
        url: "https://school.simplesyllabus.com/api2/lti",
      },
    ]);
  });

  it("never echoes LTI keys, secrets, or launch query parameters", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [
        {
          LtiLinkId: 7,
          Title: "Syllabus",
          Url: "https://school.simplesyllabus.com/launch?token=secret",
          IsVisible: true,
          Key: "consumer-key",
          PlainSecret: "shh",
        },
      ],
    });

    const text = JSON.stringify(await call());

    expect(text).not.toMatch(/consumer-key|shh|token=secret/);
  });

  it("skips LTI links that are hidden", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [{ LtiLinkId: 7, Title: "Syllabus", Url: "https://x.example/lti", IsVisible: false }],
    });

    const result = await call();

    expect(result.externalSyllabusSources).toBeUndefined();
  });

  it("skips LTI links unrelated to the syllabus", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [{ LtiLinkId: 8, Title: "Gradescope", Url: "https://www.gradescope.com/lti", IsVisible: true }],
    });

    const result = await call();

    expect(result.externalSyllabusSources).toBeUndefined();
  });

  it("reports a syllabus LTI topic found in course content", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: {
        Modules: [
          {
            ModuleId: 1,
            Title: "Course Info",
            Topics: [],
            Modules: [
              {
                ModuleId: 2,
                Title: "Policies",
                Modules: [],
                Topics: [
                  {
                    TopicId: 9,
                    Title: "Course Syllabus",
                    TypeIdentifier: "Link",
                    Url: "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=ABC-1",
                  },
                ],
              },
            ],
          },
        ],
      },
      ltiLinks: new ApiError(403, "/lti/link/101/", "Forbidden"),
    });

    const result = await call();

    expect(result.externalSyllabusSources).toEqual([
      {
        title: "Course Syllabus",
        location: "content",
        url: "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=ABC-1",
      },
    ]);
  });

  it("strips D2L session params from a content-topic source URL but keeps its routing params (#187)", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([
        {
          TopicId: 9,
          Title: "Course Syllabus",
          TypeIdentifier: "Link",
          Url:
            "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=fixture" +
            "&d2lSessionVal=TEST_SESSION&d2lSecureSessionVal=TEST_SECURE",
        },
      ]),
      ltiLinks: [],
    });

    const result = await call();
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
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([
        { TopicId: 3, Title: "Syllabus.pdf", TypeIdentifier: "File", Url: "/content/enforced/101/Syllabus.pdf" },
      ]),
      ltiLinks: [],
    });

    const result = await call();

    expect(result.externalSyllabusSources).toBeUndefined();
  });

  it("explains that an external syllabus source cannot be read by the server", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [{ LtiLinkId: 7, Title: "Simple Syllabus", Url: "https://s.example/lti", IsVisible: true }],
    });

    const result = await call();

    expect(result.externalSyllabusNote).toMatch(/LTI/);
  });

  it("reports LTI sources even when the course has no overview at all", async () => {
    const call = setup({
      overview: undefined,
      toc: tocWith([]),
      ltiLinks: [{ LtiLinkId: 7, Title: "Simple Syllabus", Url: "https://s.example/lti", IsVisible: true }],
    });

    const result = await call();

    expect(result.externalSyllabusSources).toHaveLength(1);
  });

  it("reports an enabled syllabus LTI Advantage link, such as a navbar Simple Syllabus (#449)", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [],
      ltiAdvantageLinks: {
        Objects: [
          {
            LinkId: 9,
            IsEnabled: true,
            IsAvailable: true,
            Name: "Simple Syllabus",
            URL: "https://purdue.simplesyllabus.com/api2/lti13?ctx=abc",
            CustomParameters: [{ Name: "secret", Value: "do-not-echo" }],
          },
        ],
        Next: null,
      },
    });

    const result = await call();

    expect(result.externalSyllabusSources).toEqual([
      { title: "Simple Syllabus", location: "lti-link", url: "https://purdue.simplesyllabus.com/api2/lti13" },
    ]);
    expect(JSON.stringify(result)).not.toContain("do-not-echo");
  });

  it("skips LTI Advantage links that are disabled or unavailable", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [],
      ltiAdvantageLinks: {
        Objects: [
          { LinkId: 9, IsEnabled: false, IsAvailable: true, Name: "Syllabus", URL: "https://a.example/lti13" },
          { LinkId: 10, IsEnabled: true, IsAvailable: false, Name: "Syllabus", URL: "https://b.example/lti13" },
        ],
        Next: null,
      },
    });

    const result = await call();

    expect(result.externalSyllabusSources).toBeUndefined();
  });

  it("reports a forbidden LTI Advantage lookup as permission-denied", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [],
      ltiAdvantageLinks: new ApiError(403, "/ltiadvantage/links/orgunit/101/", "Forbidden"),
    });

    const result = await call();

    expect(result.externalSyllabusDiscovery.unavailable).toEqual([
      { lookup: "lti-advantage-links", reason: "permission-denied", status: 403 },
    ]);
    expect(result.externalSyllabusDiscovery.note).toMatch(/LTI Advantage links: permission denied/);
  });

  it("still returns the overview when both LTI lookups fail", async () => {
    const call = setup({
      overview: { Description: { Text: "Welcome", Html: "<p>Welcome</p>" } },
      toc: new ApiError(403, "/content/toc", "Forbidden"),
      ltiLinks: new ApiError(403, "/lti/link/101/", "Forbidden"),
    });

    const result = await call();

    expect(result.description).toContain("Welcome");
  });
});

describe("get_syllabus external discovery outcome (#188)", () => {
  const networkError = () => new TypeError("fetch failed");

  it("adds no discovery notice when a source was found and every lookup succeeded", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: { Modules: [] },
      ltiLinks: [{ LtiLinkId: 7, Title: "Simple Syllabus", Url: "https://s.example/lti", IsVisible: true }],
    });

    const result = await call();

    expect(result.externalSyllabusSources).toHaveLength(1);
    expect(result.externalSyllabusDiscovery).toBeUndefined();
  });

  it("says the course navbar was not checked when every lookup succeeds with nothing found (#449)", async () => {
    const call = setup({ overview: EMPTY_OVERVIEW, toc: { Modules: [] }, ltiLinks: [] });

    const result = await call();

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
    const call = setup({ overview: undefined, toc: { Modules: [] }, ltiLinks: [] });

    const result = await call();

    expect(result.message).not.toBe("No syllabus/overview found for this course.");
    expect(result.message).toMatch(/navbar/);
    expect(result.externalSyllabusDiscovery.notChecked).toEqual(["course-navbar"]);
  });

  it("reports both lookups as permission-denied when they return 403", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: new ApiError(403, "/content/toc", "Forbidden: secret body"),
      ltiLinks: new ApiError(403, "/lti/link/101/", "Forbidden: secret body"),
    });

    const result = await call();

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
    const call = setup({ overview: EMPTY_OVERVIEW, toc: networkError(), ltiLinks: networkError() });

    const result = await call();

    expect(result.externalSyllabusDiscovery.unavailable).toEqual([
      { lookup: "lti-links", reason: "request-failed" },
      { lookup: "content-toc", reason: "request-failed" },
    ]);
    expect(result.externalSyllabusDiscovery.note).toMatch(/network error/);
    expect(JSON.stringify(result)).not.toContain("fetch failed");
  });

  it("does not claim the course has no syllabus when the overview 404s and discovery failed", async () => {
    const call = setup({
      overview: undefined,
      toc: new ApiError(403, "/content/toc", "Forbidden"),
      ltiLinks: networkError(),
    });

    const result = await call();

    expect(result.message).not.toBe("No syllabus/overview found for this course.");
    expect(result.message).toMatch(/incomplete/);
    expect(result.externalSyllabusDiscovery.unavailable).toEqual([
      { lookup: "lti-links", reason: "request-failed" },
      { lookup: "content-toc", reason: "permission-denied", status: 403 },
    ]);
  });

  it("reports partial discovery: sources from the lookup that worked, notice for the one that failed", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: networkError(),
      ltiLinks: [{ LtiLinkId: 7, Title: "Simple Syllabus", Url: "https://s.example/lti", IsVisible: true }],
    });

    const result = await call();

    expect(result.externalSyllabusSources).toHaveLength(1);
    expect(result.externalSyllabusNote).toMatch(/LTI/);
    expect(result.externalSyllabusDiscovery).toMatchObject({
      complete: false,
      unavailable: [{ lookup: "content-toc", reason: "request-failed" }],
    });
  });

  it("reports partial discovery with nothing found when one lookup succeeds empty and the other is forbidden", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: { Modules: [] },
      ltiLinks: new ApiError(403, "/lti/link/101/", "Forbidden"),
    });

    const result = await call();

    expect(result.externalSyllabusSources).toBeUndefined();
    expect(result.externalSyllabusDiscovery.unavailable).toEqual([
      { lookup: "lti-links", reason: "permission-denied", status: 403 },
    ]);
  });
});

describe("get_syllabus attachment filename (#247)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "syllabus-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function attachmentWith(disposition: string) {
    return () =>
      new Response("plain syllabus text", {
        status: 200,
        headers: { "Content-Disposition": disposition },
      });
  }

  async function savedName(disposition: string) {
    const run = setup({ overview: EMPTY_OVERVIEW, attachment: attachmentWith(disposition) });
    const out = await run({ downloadPath: dir });
    expect(out.download?.success).toBe(true);
    return path.basename(out.download.filePath);
  }

  it("decodes an RFC 5987 filename* into the name saved on disk", async () => {
    expect(await savedName("attachment; filename*=UTF-8''Course%20Syllabus.txt")).toBe(
      "Course Syllabus.txt"
    );
  });

  it("decodes a percent-encoded non-ASCII filename*", async () => {
    expect(await savedName("attachment; filename*=UTF-8''%E6%95%99%E5%AD%A6.txt")).toBe(
      "教学.txt"
    );
  });

  it("keeps a plain quoted filename as given", async () => {
    expect(await savedName('attachment; filename="Fall Syllabus.txt"')).toBe("Fall Syllabus.txt");
  });

  it("decodes a filename* name once, so a real %25 in the name survives (#436)", async () => {
    expect(await savedName("attachment; filename*=UTF-8''a%2525b.txt")).toBe("a%25b.txt");
  });

  it("says a 0-byte attachment is empty on Brightspace, and saves nothing (#436)", async () => {
    const run = setup({
      overview: EMPTY_OVERVIEW,
      attachment: () => new Response(new Uint8Array(0), { status: 200, headers: { "Content-Disposition": 'attachment; filename="Syllabus.pdf"' } }),
    });
    const out = await run({ downloadPath: dir });
    expect(out.download.success).toBe(false);
    expect(out.download.error).toMatch(/empty \(0 bytes\) on Brightspace/);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

// A 401 left over after signing in failed is not a permission the student
// lacks: the lookup never ran, so the whole call fails with the sign-in answer.
describe("get_syllabus when signing in fails part-way", () => {
  it("fails with the paste-a-fresh-one guidance instead of reporting permission-denied", async () => {
    const guidance = "The pasted D2L_SESSION_COOKIE has expired. Copy a fresh pair.";
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: new CredentialRejectedError("/content/toc", guidance),
      ltiLinks: [],
    });
    const result = await call.raw();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(guidance);
  });
});

// Only a 404 means the course has no syllabus attachment. Any other failure
// leaves that unknown, and the result must say so instead of `hasAttachment: false`.
describe("get_syllabus when the attachment can't be read (#414)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "syllabus-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const failingWith = (error: Error) => () => {
    throw error;
  };

  it("adds no unreadable flag when the attachment 404s", async () => {
    const call = setup({ overview: EMPTY_OVERVIEW, toc: tocWith([]), ltiLinks: [] });
    const result = await call();
    expect(result.hasAttachment).toBe(false);
    expect(result.attachmentUnreadable).toBeUndefined();
    expect(result.attachmentNote).toBeUndefined();
  });

  it.each([
    ["a 403", new ApiError(403, "/overview/attachment", "Forbidden")],
    ["a 500", new ApiError(500, "/overview/attachment", "Server Error")],
    ["a network failure", new TypeError("fetch failed")],
  ])("flags the attachment as unreadable after %s", async (_label, error) => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [],
      attachment: failingWith(error),
    });
    const result = await call();
    expect(result.attachmentUnreadable).toBe(true);
    expect(result.attachmentNote).toMatch(/could not be read/);
    expect(result.attachmentNote).toMatch(/Do not report the course as having no syllabus attachment/);
  });

  it("says the download failed because the attachment was unreadable, not missing", async () => {
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [],
      attachment: failingWith(new ApiError(500, "/overview/attachment", "Server Error")),
    });
    const result = await call({ downloadPath: dir });
    expect(result.download.success).toBe(false);
    expect(result.download.error).toMatch(/could not be read/);
    expect(result.download.error).not.toMatch(/No attachment found/);
  });

  it("keeps the no-attachment download error when the attachment 404s", async () => {
    const call = setup({ overview: EMPTY_OVERVIEW, toc: tocWith([]), ltiLinks: [] });
    const result = await call({ downloadPath: dir });
    expect(result.download.error).toBe("No attachment found for this course's syllabus.");
  });

  it("passes a rejected credential through instead of hiding it", async () => {
    const guidance = "The pasted D2L_SESSION_COOKIE has expired. Copy a fresh pair.";
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [],
      attachment: failingWith(new CredentialRejectedError("/overview/attachment", guidance)),
    });
    const result = await call.raw();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(guidance);
  });
});

describe("get_syllabus reads a Simple Syllabus course from the school's public library", () => {
  const SIMPLE_LINK = [{ LtiLinkId: 7, Title: "Simple Syllabus", Url: "https://purdue.simplesyllabus.com/ui/lti-launch", IsVisible: true }];
  const ENROLLMENT = [{ OrgUnit: { Id: COURSE_ID, Name: "Fall 2026 ECE 36200-001 LEC", Code: "wl.202710.ECE.36200.001" } }];

  function library(docProperties: Record<string, unknown> = { ca_5: String(COURSE_ID) }) {
    const requested: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      const u = new URL(url);
      requested.push(`${u.origin}${u.pathname}?${u.searchParams}`);
      if (u.pathname === "/api2/doc-library-search") {
        return new Response(
          JSON.stringify({
            items: [{ code: "hb82e6wjd", title: "ECE (WL) 36200 001", term_name: "WL Fall 2026", entity_type: "section" }],
            pagination: { total: 1 },
          })
        );
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              doc_data: {
                code: "hb82e6wjd",
                properties: docProperties,
                components: [{ html: "<h2>Grading</h2><p>Exams are 70%.</p>", sort_order: 1, is_public: true }],
              },
            },
          ],
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    return { requested, fetchMock };
  }

  it("adds the syllabus text, its source and the match confidence, and keeps the existing fields", async () => {
    library();
    const call = setup({ overview: EMPTY_OVERVIEW, toc: tocWith([]), ltiLinks: SIMPLE_LINK, enrollments: ENROLLMENT });

    const result = await call();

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
    const { requested } = library();
    const call = setup({ overview: EMPTY_OVERVIEW, toc: tocWith([]), ltiLinks: SIMPLE_LINK, enrollments: ENROLLMENT });

    await call();

    expect(requested).toEqual([
      "https://purdue.simplesyllabus.com/api2/doc-library-search?search=ECE+36200+001&page=0&size=50",
      "https://purdue.simplesyllabus.com/api2/doc-full-page-get?code=hb82e6wjd",
    ]);
  });

  it("also reads it when the course has no overview at all (404)", async () => {
    library();
    const call = setup({ ltiLinks: SIMPLE_LINK, toc: tocWith([]), enrollments: ENROLLMENT });

    const result = await call();

    expect(result.simpleSyllabus.status).toBe("found");
    expect(result.message).toMatch(/Simple Syllabus was read/);
    expect(result.message).not.toMatch(/No syllabus\/overview found/);
  });

  it("returns likely, with a warning to confirm, when the document does not name the course", async () => {
    library({ ca_9: "LEC" });
    const call = setup({ overview: EMPTY_OVERVIEW, toc: tocWith([]), ltiLinks: SIMPLE_LINK, enrollments: ENROLLMENT });

    const result = await call();

    expect(result.simpleSyllabus).toMatchObject({ status: "found", matchConfidence: "likely" });
    expect(result.simpleSyllabus.note).toMatch(/confirm/);
  });

  it("says unavailable, not that there is no syllabus, when the library cannot be reached", async () => {
    const call = setup({ overview: EMPTY_OVERVIEW, toc: tocWith([]), ltiLinks: SIMPLE_LINK, enrollments: ENROLLMENT });

    const result = await call();

    expect(result.simpleSyllabus).toMatchObject({ status: "unavailable", reason: "search-failed" });
    expect(result.simpleSyllabus.note).toMatch(/not proof/);
    expect(result.simpleSyllabus.markdown).toBeUndefined();
    expect(result.externalSyllabusSources).toHaveLength(1);
  });

  it("says unavailable when the course's code and name cannot be read, without calling the library", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: SIMPLE_LINK,
      enrollments: new ApiError(500, "/enrollments/myenrollments/", "boom"),
    });

    const result = await call();

    expect(result.simpleSyllabus).toMatchObject({ status: "unavailable", reason: "course-info" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not contact anyone for a syllabus tool that is not Simple Syllabus", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [{ LtiLinkId: 7, Title: "Syllabus", Url: "https://syllabus.example.edu/launch", IsVisible: true }],
      enrollments: ENROLLMENT,
    });

    const result = await call();

    expect(result.externalSyllabusSources).toHaveLength(1);
    expect(result.simpleSyllabus).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow an LTI link that only looks like Simple Syllabus", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const call = setup({
      overview: EMPTY_OVERVIEW,
      toc: tocWith([]),
      ltiLinks: [{ LtiLinkId: 7, Title: "Syllabus", Url: "https://169.254.169.254/simplesyllabus.com", IsVisible: true }],
      enrollments: ENROLLMENT,
    });

    const result = await call();

    expect(result.simpleSyllabus).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
