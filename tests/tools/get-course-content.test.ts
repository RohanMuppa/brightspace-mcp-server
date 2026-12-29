import { describe, it, expect } from "vitest";
import { parse } from "./tool-fixtures.js";
import { content, contentFields, moduleFields } from "./content-fixtures.js";
import { flattenContentTree, rankEntries } from "../../src/tools/search-course.js";
import { ApiError } from "../../src/api/index.js";
import { TokenRefreshError } from "../../src/api/errors.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";

/**
 * A module whose structure lists itself is a cycle, and with no maxDepth the
 * tree builder followed it forever. Descent now stops at a hard ceiling.
 */

const COURSE_ID = 101;

const SELF_REFERENCING_MODULE = { ...moduleFields, Id: 1, Title: "Week 1", Type: 0 };
const fileTopic = (Id: number, Title: string) => ({ ...contentFields, Id, Title, Type: 1, TopicType: 1, DueDate: null });

const root = (items: unknown[], progress?: () => unknown) =>
  content(COURSE_ID, path => path.endsWith("/content/root/") ? items : [], progress);

/**
 * The tree used to emit isHidden, isLocked, dueDate, and completedDate on
 * every node even when false/null, padding every response with fields that
 * carry no information. They should appear only when they say something.
 */
describe("get_course_content sparse flags", () => {
  it("omits isHidden, isLocked, dueDate, and completedDate when they carry no signal", async () => {
    const body = await root([fileTopic(5, "Syllabus")]).read();
    const topic = body.contentTree[0];

    expect(topic).not.toHaveProperty("isHidden");
    expect(topic).not.toHaveProperty("isLocked");
    expect(topic).not.toHaveProperty("dueDate");
    expect(topic).not.toHaveProperty("completedDate");
  });

  it("keeps isHidden, isLocked, dueDate, and completedDate when true/set", async () => {
    const locked = {
      ...fileTopic(6, "Locked reading"), IsHidden: true, IsLocked: true, DueDate: "2026-10-01T00:00:00.000Z",
    };
    const progress = [{ UserId: 1, ContentObjectId: 6, IsRead: true, DateCompleted: "2026-09-20T00:00:00.000Z" }];
    const body = await root([locked], () => progress).read();
    const topic = body.contentTree[0];

    expect(topic.isHidden).toBe(true);
    expect(topic.isLocked).toBe(true);
    expect(topic.dueDate).toBe("2026-10-01T00:00:00.000Z");
    expect(topic.completedDate).toBe("2026-09-20T00:00:00.000Z");
  });
});

describe("get_course_content recursion cap", () => {
  // The default permits twelve levels below the root.
  it.each([
    ["terminates on a self-referencing module structure", {}, 13, 12],
    ["still honours a smaller maxDepth", { maxDepth: 2 }, 3, 2],
  ] as const)("%s", async (_name, args, modules, requests) => {
    const { read, requested } = content(COURSE_ID, () => [SELF_REFERENCING_MODULE]);
    expect((await read(args)).moduleCount).toBe(modules);
    expect(requested.filter((p) => p.includes("/structure/"))).toHaveLength(requests);
  });
});

describe("get_course_content modifiedSince (#34)", () => {
  const CUTOFF = "2026-09-15T00:00:00.000Z";
  const NEW = "2026-09-20T00:00:00.000Z";
  const OLD = "2026-01-01T00:00:00.000Z";

  const module = (Id: number, LastModifiedDate: string | null) => ({
    ...moduleFields, Id, Title: `Module ${Id}`, Type: 0, LastModifiedDate,
  });
  const topic = (Id: number, LastModifiedDate: string | null) => ({
    ...moduleFields, Id, Title: `Topic ${Id}`, Type: 1, TopicType: 1, LastModifiedDate,
  });

  function tree() {
    return content(COURSE_ID, path => {
      if (path.endsWith("/content/root/")) return [module(10, OLD), module(20, NEW)];
      if (path.includes("/content/modules/10/structure/")) return [topic(1, NEW), topic(2, OLD)];
      if (path.includes("/content/modules/20/structure/")) return [topic(3, null)];
      return [];
    });
  }

  it("emits lastModified on modules and topics", async () => {
    const body = await tree().read();

    const moduleA = body.contentTree.find((m: any) => m.id === 10);
    expect(moduleA.lastModified).toBe(OLD);
    expect(moduleA.children.find((t: any) => t.id === 1).lastModified).toBe(NEW);
  });

  it("keeps only topics at or after modifiedSince, dropping the rest", async () => {
    const body = await tree().read({ modifiedSince: CUTOFF });

    const moduleA = body.contentTree.find((m: any) => m.id === 10);
    expect(moduleA.children.map((t: any) => t.id)).toEqual([1]);
  });

  it("retains a module whose own timestamp matches even if no child matched on its own merits", async () => {
    const body = await tree().read({ modifiedSince: CUTOFF });

    const moduleB = body.contentTree.find((m: any) => m.id === 20);
    expect(moduleB).toBeDefined();
  });

  it("includes a topic with a null timestamp rather than silently dropping it", async () => {
    const body = await tree().read({ modifiedSince: CUTOFF });

    const moduleB = body.contentTree.find((m: any) => m.id === 20);
    expect(moduleB.children.map((t: any) => t.id)).toEqual([3]);
  });

  it("reports returned and filteredOut counts alongside the echoed modifiedSince", async () => {
    const body = await tree().read({ modifiedSince: CUTOFF });

    // Topic 2 (old, under module A) is the only one filtered out.
    expect(body.modifiedSince).toBe(CUTOFF);
    expect(body.returned).toBe(2);
    expect(body.filteredOut).toBe(1);
  });

  it("omits the filter summary entirely when modifiedSince is not passed", async () => {
    const body = await tree().read();

    expect(body).not.toHaveProperty("modifiedSince");
    expect(body).not.toHaveProperty("filteredOut");
  });

  it("rejects a malformed modifiedSince with a validation error naming the expected format", async () => {
    const result = await tree().raw({ modifiedSince: "not-a-date" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/modifiedSince/);
    expect(result.content[0].text).toMatch(/ISO 8601/);
  });
});

/**
 * /content/root/ already embeds each module's immediate children in Structure.
 * When the dedicated /structure/ call fails — a locked module, a momentary
 * 403 — the children were dropped on the floor and the module was reported as
 * empty. Under a typeFilter the module disappeared from the tree entirely,
 * because inclusion is decided by whether it has matching children.
 */

const MODULE_WITH_EMBEDDED_STRUCTURE = {
  ...SELF_REFERENCING_MODULE, Id: 2,
  Structure: [{ ...moduleFields, Id: 7, Title: "Lecture 1 slides", Type: 1, TopicType: 1 }],
};

function structure(answer: () => unknown, rootModule: unknown = SELF_REFERENCING_MODULE) {
  return content(COURSE_ID, path => path.includes("/structure/") ? answer() : [rootModule]);
}

function broken(rootModule: unknown, args?: object) {
  return structure(() => {
    throw Object.assign(new Error("Forbidden"), { status: 403 });
  }, rootModule).read(args);
}

describe("get_course_content embedded structure fallback", () => {
  it("keeps embedded children without an unavailable notice when /structure/ fails", async () => {
    const body = await broken(MODULE_WITH_EMBEDDED_STRUCTURE);

    expect(body.topicCount).toBe(1);
    expect(body.contentTree[0].children[0]).toMatchObject({
      type: "topic",
      topicType: "file",
      title: "Lecture 1 slides",
    });
    expect(body.contentTree[0]).not.toHaveProperty("childrenUnavailable");
    expect(body).not.toHaveProperty("notice");
  });

  it("does not drop the module under a typeFilter when /structure/ fails", async () => {
    const body = await broken(MODULE_WITH_EMBEDDED_STRUCTURE, { typeFilter: "file" });

    expect(body.moduleCount).toBe(1);
    expect(body.topicCount).toBe(1);
  });

  it("reports children null with a reason, not an empty module, when nothing was embedded (#405)", async () => {
    const body = await broken(SELF_REFERENCING_MODULE);

    expect(body.moduleCount).toBe(1);
    expect(body.contentTree[0].children).toBeNull();
    expect(body.contentTree[0].childrenUnavailable).toMatchObject({ status: 403 });
    expect(body.contentTree[0].childrenUnavailable.reason).toMatch(/refused/);
    expect(body.notice).toMatch(/1 module\(s\) couldn't be read/);
    expect(body.notice).toMatch(/Do not report those modules as empty/);
  });
});

/**
 * A module whose /structure/ call failed with nothing embedded used to come
 * back as children: [], indistinguishable from a module with nothing in it,
 * and a pending sign-in mid-walk produced a tree of empty modules (#405).
 */
describe("get_course_content unreadable module structure (#405)", () => {
  const serverError = () => {
    throw new ApiError(500, "/content/modules/1/structure/", "boom");
  };

  it("still reports a module that answered with an empty list as empty", async () => {
    const body = await structure(() => []).read();

    expect(body.contentTree[0].children).toEqual([]);
    expect(body.contentTree[0]).not.toHaveProperty("childrenUnavailable");
    expect(body).not.toHaveProperty("notice");
  });

  it("names the status of a server error and says to try again", async () => {
    const body = await structure(serverError).read();

    expect(body.contentTree[0].children).toBeNull();
    expect(body.contentTree[0].childrenUnavailable).toEqual({
      status: 500,
      reason: "Couldn't read this module's contents (Brightspace answered 500). It may hold items; try again.",
    });
  });

  it("treats an answer that is not a list as unreadable", async () => {
    const body = await structure(() => ({ unexpected: true })).read();

    expect(body.contentTree[0].children).toBeNull();
    expect(body.contentTree[0].childrenUnavailable.status).toBeNull();
  });

  it("keeps the unreadable module under a typeFilter instead of dropping it", async () => {
    const body = await structure(serverError).read({ typeFilter: "file" });

    expect(body.moduleCount).toBe(1);
    expect(body.contentTree[0].childrenUnavailable).toBeDefined();
  });

  it("keeps the unreadable module under modifiedSince, children still null", async () => {
    const body = await structure(serverError).read({ modifiedSince: "2026-01-01T00:00:00Z" });

    expect(body.moduleCount).toBe(1);
    expect(body.contentTree[0].children).toBeNull();
    expect(body.notice).toBeDefined();
  });

  it.each([
    ["a pending MFA sign-in", () => new AuthProcessError("mfaPending", "Open Microsoft Authenticator and enter 42 within 5 minutes, then try again.", "42"), /42/],
    ["a token that could not be renewed", () => new TokenRefreshError("HTTP 503"), /could not renew your session/i],
    ["a 401 left over after signing in", () => new ApiError(401, "/content/modules/1/structure/", "Session expired"), /Authentication expired/],
  ])("fails the call on %s instead of reporting an unreadable module", async (_label, makeError, message) => {
    const result = await structure(() => {
      throw makeError();
    }).raw();

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(message);
  });
});

describe("get_course_content module descriptions (#152)", () => {
  it("preserves recording links in an empty module and its searchable body without session tokens", async () => {
    const body = await broken({
      ...SELF_REFERENCING_MODULE,
      Description: {
        Text: "Recording",
        Html: '<p><a href="/d2l/common/dialogs/quickLink/quickLink.d2l?type=lti&amp;ou=101&amp;d2lSessionVal=secret">MOSFET recording</a></p>',
      },
    });
    const module = body.contentTree[0];
    expect(module.children).toBeNull();
    expect(module.description).toBe("[MOSFET recording](/d2l/common/dialogs/quickLink/quickLink.d2l?type=lti&ou=101)");
    expect(module.description).not.toContain("secret");
    const hits = rankEntries(flattenContentTree(body.contentTree), "MOSFET", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0].snippet).toContain("quickLink.d2l?type=lti&ou=101");
  });

  it.each([null, { Text: "Plain description", Html: "" }, { Text: "Plain description", Html: "  " }])(
    "keeps the plain-text fallback for description %j", async (Description) => {
      const body = await broken({ ...SELF_REFERENCING_MODULE, Description });
      expect(body.contentTree[0].description).toBe(Description?.Text ?? null);
    }
  );
});

describe("get_course_content courseFiles", () => {
  const link = (file: string, extra = "") =>
    `<a href="/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&amp;type=coursefile&amp;fileId=${file}${extra}">x</a>`;

  async function courseFilesFor(Html: string) {
    const body = await broken({ ...SELF_REFERENCING_MODULE, Description: { Text: "", Html } });
    return body.contentTree[0].courseFiles;
  }

  it("lists the course file paths linked in a module description, once each", async () => {
    // The same file is usually linked twice: the visible link and the embedded viewer.
    const html = `<p>${link("Notes%2fLecture01.pdf")}</p><p>${link("Notes%2fLecture01.pdf")}</p><p>${link("Tutorials%2fT01.pdf")}</p>`;

    expect(await courseFilesFor(html)).toEqual(["Notes/Lecture01.pdf", "Tutorials/T01.pdf"]);
  });

  it("keeps parentheses and spaces in the file name", async () => {
    expect(await courseFilesFor(link("Notes%2fsyntax%28new-proof%29.pdf"))).toEqual(["Notes/syntax(new-proof).pdf"]);
    expect(await courseFilesFor(link("Notes%2fSlide+61+and+63.pdf"))).toEqual(["Notes/Slide 61 and 63.pdf"]);
  });

  it("ignores LTI links and links to other courses, and omits the field when there are none", async () => {
    const lti = '<a href="/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&amp;type=lti&amp;rCode=A">tool</a>';
    const other = '<a href="/d2l/common/dialogs/quickLink/quickLink.d2l?ou=999&amp;type=coursefile&amp;fileId=Notes%2fa.pdf">x</a>';

    expect(await courseFilesFor(lti + other)).toBeUndefined();
  });

  it("keeps an apostrophe in the file name, written literally or as a character reference", async () => {
    expect(await courseFilesFor(link("Notes%2fBob's%20notes.pdf"))).toEqual(["Notes/Bob's notes.pdf"]);
    expect(await courseFilesFor(link("Notes%2fBob&#39;s%20notes.pdf"))).toEqual(["Notes/Bob's notes.pdf"]);
    expect(await courseFilesFor(link("Notes%2fBob&#x27;s%20notes.pdf"))).toEqual(["Notes/Bob's notes.pdf"]);
  });

  it("keeps a double quote in a single-quoted href", async () => {
    const html = `<a href='/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&amp;type=coursefile&amp;fileId=Notes%2fthe "best" one.pdf'>x</a>`;

    expect(await courseFilesFor(html)).toEqual(['Notes/the "best" one.pdf']);
  });

  it("lists a link whose title contains > (#376)", async () => {
    const html = `<a title="Week 1 > Notes" href="/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&amp;type=coursefile&amp;fileId=Notes%2fweek1.pdf">x</a>`;

    expect(await courseFilesFor(html)).toEqual(["Notes/week1.pdf"]);
  });

  it("drops paths that parseCoursePath would refuse", async () => {
    expect(await courseFilesFor(link("..%2fsecret.pdf") + link("Notes%2fok.pdf"))).toEqual(["Notes/ok.pdf"]);
  });
});

/**
 * A failed progress read used to leave every topic isCompleted: false, which
 * the AI app reported as "you haven't finished anything". Completion is now
 * null with a progressUnavailable note, and a sign-in failure fails the call.
 */
describe("get_course_content progress read failures", () => {
  const progress = (answer: () => unknown) => root([fileTopic(9, "Lecture 1")], answer);

  it.each([403, 404, 503])("reports completion as unknown when progress returns HTTP %i", async (status) => {
    const result = await progress(() => {
      throw new ApiError(status, "/content/userprogress/", "Progress unavailable");
    }).raw();
    expect(result.isError).toBeFalsy();
    const body = parse(result);
    expect(body.contentTree[0].isCompleted).toBeNull();
    expect(body.progressUnavailable).toMatch(/Do not report topics as not completed/);
  });

  it("reports completion as unknown when progress is not a list", async () => {
    const body = await progress(() => ({ Items: [] })).read();
    expect(body.contentTree[0].isCompleted).toBeNull();
    expect(body.progressUnavailable).toMatch(/Do not report topics as not completed/);
  });

  it("keeps isCompleted false and adds no note for an empty progress list", async () => {
    const body = await progress(() => []).read();
    expect(body.contentTree[0].isCompleted).toBe(false);
    expect(body).not.toHaveProperty("progressUnavailable");
  });

  it("reads completion from progress when the read succeeds", async () => {
    const body = await progress(() => [{ ContentObjectId: 9, IsRead: true, DateCompleted: null }]).read();
    expect(body.contentTree[0].isCompleted).toBe(true);
    expect(body).not.toHaveProperty("progressUnavailable");
  });

  it("fails the call when the progress read hits a refused sign-in", async () => {
    const result = await progress(() => {
      throw new ApiError(401, "/content/userprogress/", "Unauthorized");
    }).raw();
    expect(result.isError).toBe(true);
  });
});

describe("get_course_content includeHtml (#809)", () => {
  const styledModuleHtml =
    '<p style="color: #ff575a;"><strong>Exam on campus.</strong> ' +
    '<a href="/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&amp;d2lSessionVal=SECRET">Details</a></p>';
  const styledTopicHtml =
    '<p style="background: yellow;">H<sub>2</sub>O and ' +
    '<math><msub><mi>x</mi><mn>0</mn></msub><mo>=</mo><mfrac><mn>1</mn><msup><mn>2</mn><mn>3</mn></msup></mfrac></math></p>';

  const courseWithHtml = () => content(COURSE_ID, (path) => {
    if (path.endsWith("/content/root/")) {
      return [{
        ...moduleFields,
        Id: 10,
        Title: "Week 1",
        Type: 0,
        Description: { Text: "Exam on campus.", Html: styledModuleHtml },
      }, {
        ...moduleFields,
        Id: 11,
        Title: "Plain Module",
        Type: 0,
        Description: { Text: "Plain only", Html: "" },
      }];
    }
    if (path.includes("/content/modules/10/structure/")) {
      return [{
        ...contentFields,
        Id: 20,
        Title: "Notes",
        Type: 1,
        TopicType: 0,
        Description: { Text: "H2O", Html: styledTopicHtml },
      }, {
        ...fileTopic(21, "Slides.pdf"),
      }];
    }
    return [];
  });

  it("omits descriptionHtml and contentHtml by default while preserving sup/sub/math in markdown", async () => {
    const body = await courseWithHtml().read();
    const mod = body.contentTree[0];
    const topic = mod.children[0];

    expect(mod).not.toHaveProperty("descriptionHtml");
    expect(topic).not.toHaveProperty("contentHtml");
    expect(topic.content).toContain("H<sub>2</sub>O");
    expect(topic.content).toContain("<math><msub><mi>x</mi><mn>0</mn></msub>");
  });

  it("adds session-cleaned descriptionHtml and contentHtml when includeHtml is true", async () => {
    const body = await courseWithHtml().read({ includeHtml: true });
    const [mod, plainMod] = body.contentTree;
    const [htmlTopic, fileOnlyTopic] = mod.children;

    expect(mod.descriptionHtml).toBe(
      '<p style="color: #ff575a;"><strong>Exam on campus.</strong> ' +
      '<a href="/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101">Details</a></p>'
    );
    expect(mod.descriptionHtml).not.toContain("SECRET");
    expect(htmlTopic.contentHtml).toBe(styledTopicHtml);
    expect(plainMod).not.toHaveProperty("descriptionHtml");
    expect(fileOnlyTopic).not.toHaveProperty("contentHtml");
  });
});
