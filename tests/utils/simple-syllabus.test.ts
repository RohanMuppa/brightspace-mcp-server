import { describe, it, expect, vi } from "vitest";
import {
  identifiesCourse,
  namesOtherCourse,
  parseCourseKey,
  parseLibraryItem,
  readSimpleSyllabus,
  selectCandidates,
  simpleSyllabusOrigin,
  type CourseIdentity,
  type CourseKey,
  type LibraryItem,
} from "../../src/utils/simple-syllabus.js";

const ORIGIN = "https://purdue.simplesyllabus.com";

const ECE362: CourseIdentity = { id: 1632370, code: "wl.202710.ECE.36200.001", name: "Fall 2026 ECE 36200-001 LEC" };

function searchHit(code: string, title: string, termName = "WL Fall 2026") {
  return { code, title, sub_title: "A Course", term_name: termName, visibility: "general_public", entity_type: "section" };
}

function docAnswer(code: string, properties: Record<string, unknown>, components: unknown[] = [heading("Course Description", "Intro text.")]) {
  return { items: [{ doc_data: { code, properties, components } }] };
}

function heading(title: string, body: string, extra: Record<string, unknown> = {}) {
  return { html: `<div><h2>${title}</h2><p>${body}</p></div>`, sort_order: 1, is_public: true, ...extra };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A fetch that answers the library's two endpoints and records every request. */
function library(opts: { search?: unknown; searchStatus?: number; docs?: Record<string, unknown> }) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, init });
    if (url.pathname === "/api2/doc-library-search") return json(opts.search ?? { items: [], pagination: { total: 0 } }, opts.searchStatus);
    if (url.pathname !== "/api2/doc-full-page-get") return json({}, 404);
    const doc = opts.docs?.[url.searchParams.get("code") ?? ""];
    if (typeof doc === "number") return json({}, doc);
    return doc === undefined ? json({}, 404) : json(doc);
  });
  return { fetchImpl, calls };
}

describe("simpleSyllabusOrigin", () => {
  it("accepts a Simple Syllabus host and returns only its origin", () => {
    expect(simpleSyllabusOrigin("https://purdue.simplesyllabus.com/ui/lti-launch")).toBe(ORIGIN);
    expect(simpleSyllabusOrigin("https://SimpleSyllabus.com/x")).toBe("https://simplesyllabus.com");
  });

  it("refuses anything an instructor could point the server at that is not Simple Syllabus", () => {
    for (const url of [
      "http://purdue.simplesyllabus.com/x",
      "https://simplesyllabus.com.evil.example/x",
      "https://evilsimplesyllabus.com/x",
      "https://169.254.169.254/latest/syllabus",
      "https://purdue.simplesyllabus.com:8443/x",
      "https://user:pw@purdue.simplesyllabus.com/x",
      "/d2l/le/lti/1/syllabus",
      "not a url",
    ]) {
      expect(simpleSyllabusOrigin(url), url).toBeNull();
    }
  });
});

const key: CourseKey = { campus: "wl", subject: "ECE", number: "36200", section: "001", term: { season: "fall", year: 2026 } };

describe("parseCourseKey", () => {
  it("reads Purdue's code and the term from the name", () => {
    expect(parseCourseKey(ECE362)).toEqual(key);
  });

  it("keeps a merged course's own section, not the one in its name", () => {
    const key = parseCourseKey({ id: 1, code: "wl.202710.ECE.20002.002", name: "Fall 2026 ECE 20002 - Merge" });
    expect(key).toMatchObject({ subject: "ECE", number: "20002", section: "002" });
  });

  it("falls back to the name when the code has another shape, with no campus", () => {
    const key = parseCourseKey({ id: 1, code: "CS-101-A", name: "Spring 2027 CS 10100-A01 LEC" });
    expect(key).toEqual({ campus: null, subject: "CS", number: "10100", section: "A01", term: { season: "spring", year: 2027 } });
  });

  it("is null for a course that names no subject, number and section", () => {
    expect(parseCourseKey({ id: 1, code: "ece_advising_with_bower", name: "ECE Advising with Bower" })).toBeNull();
  });
});

describe("parseLibraryItem", () => {
  it("takes a title apart, with the campus in parentheses", () => {
    expect(parseLibraryItem(searchHit("hb82e6wjd", "ECE (WL) 36200 001"))).toMatchObject({
      ...key, docCode: "hb82e6wjd", termName: "WL Fall 2026",
    });
  });

  it("ignores a cross-list suffix and reads a lettered section", () => {
    expect(parseLibraryItem(searchHit("a", "BIOL (FW) 10000 02I (XLST.AQ)", "PFW Fall 2026"))).toMatchObject({
      subject: "BIOL",
      campus: "fw",
      section: "02I",
    });
  });

  it("reads a school that writes no campus", () => {
    expect(parseLibraryItem(searchHit("a", "CS 10100 A01"))).toMatchObject({ subject: "CS", campus: null, number: "10100", section: "A01" });
  });

  it("is null for a document that is not a section", () => {
    expect(parseLibraryItem({ ...searchHit("a", "ECE (WL) 36200 001"), entity_type: "course" })).toBeNull();
    expect(parseLibraryItem(null)).toBeNull();
  });
});

describe("selectCandidates", () => {
  const item = (title: string, termName = "WL Fall 2026") => parseLibraryItem(searchHit(title.replace(/\W+/g, ""), title, termName)) as LibraryItem;

  it("keeps the same subject, number, section and term and drops the rest", () => {
    const picked = selectCandidates(key, [
      item("ECE (WL) 36200 001"),
      item("ECE (WL) 36200 002"),
      item("ECE (WL) 36500 001"),
      item("ECET (NW) 36200 001", "PNW Fall 2026"),
      item("ECE (WL) 36200 001", "WL Spring 2027"),
    ]);
    expect(picked.map((i) => i.title)).toEqual(["ECE (WL) 36200 001"]);
  });

  it("matches a section across leading zeros", () => {
    expect(selectCandidates(key, [item("ECE (WL) 36200 01")])).toHaveLength(1);
  });

  it("narrows to the course's own campus when several campuses teach the section", () => {
    const picked = selectCandidates(key, [item("ECE (FW) 36200 001", "PFW Fall 2026"), item("ECE (WL) 36200 001")]);
    expect(picked.map((i) => i.campus)).toEqual(["wl"]);
  });

  it("keeps every campus when none is the course's own, rather than guessing one", () => {
    const picked = selectCandidates(key, [item("ECE (FW) 36200 001", "PFW Fall 2026"), item("ECE (NW) 36200 001", "PNW Fall 2026")]);
    expect(picked).toHaveLength(2);
  });
});

describe("identifiesCourse and namesOtherCourse", () => {
  it("matches the Brightspace id or code in any ca_ property", () => {
    expect(identifiesCourse({ ca_5: "1632370" }, ECE362)).toBe(true);
    expect(identifiesCourse({ ca_6: "WL.202710.ECE.36200.001" }, ECE362)).toBe(true);
  });

  it("does not match a number that merely contains the id, or a non-ca_ property", () => {
    expect(identifiesCourse({ ca_5: "16323700" }, ECE362)).toBe(false);
    expect(identifiesCourse({ term_id: "1632370" }, ECE362)).toBe(false);
    expect(identifiesCourse(undefined, ECE362)).toBe(false);
  });

  it("sees a document that carries another course's code", () => {
    expect(namesOtherCourse({ ca_6: "fw.202710.ECE.36200.001" }, ECE362)).toBe(true);
    expect(namesOtherCourse({ ca_6: "wl.202710.ECE.36200.001" }, ECE362)).toBe(false);
    expect(namesOtherCourse({ ca_9: "LEC" }, ECE362)).toBe(false);
  });
});

describe("readSimpleSyllabus", () => {
  const hit = searchHit("hb82e6wjd", "ECE (WL) 36200 001");
  const search = { items: [hit], pagination: { total: 1 } };

  const read = (options: Parameters<typeof library>[0], course = ECE362) =>
    readSimpleSyllabus(ORIGIN, course, library(options).fetchImpl);
  const readDocument = (document: unknown) => read({ search, docs: { hb82e6wjd: document } });
  const document = (properties: Record<string, unknown>, components?: unknown[]) =>
    docAnswer("hb82e6wjd", properties, components);

  it("returns the text with exact confidence when the document names the Brightspace course", async () => {
    const result = await readDocument(document({ ca_5: "1632370" }));

    expect(result).toMatchObject({
      status: "found",
      matchConfidence: "exact",
      source: { title: "ECE (WL) 36200 001", term: "WL Fall 2026", url: `${ORIGIN}/en-US/doc/hb82e6wjd` },
    });
    expect((result as { markdown: string }).markdown).toContain("## Course Description");
    expect((result as { markdown: string }).markdown).toContain("Intro text.");
  });

  it("picks the campus whose document names the course when several teach the section", async () => {
    const answer = {
      items: [searchHit("fw1", "ECE (FW) 36200 001", "PFW Fall 2026"), hit, searchHit("nw1", "ECE (NW) 36200 001", "PNW Fall 2026")],
      pagination: { total: 3 },
    };
    const course = { ...ECE362, code: "xx.202710.ECE.36200.001" };
    expect(parseCourseKey(course)?.campus).toBe("xx");
    const result = await read({
      search: answer,
      docs: {
        fw1: docAnswer("fw1", { ca_5: "999" }),
        hb82e6wjd: document({ ca_5: "1632370" }),
        nw1: docAnswer("nw1", { ca_5: "998" }),
      },
    }, course);

    expect(result).toMatchObject({ status: "found", matchConfidence: "exact", source: { url: `${ORIGIN}/en-US/doc/hb82e6wjd` } });
  });

  it("keeps the first exact document and the visible components' order", async () => {
    const answer = {
      items: [searchHit("a", "ECE (WL) 36200 001"), searchHit("b", "ECE (WL) 36200 001")],
      pagination: { total: 2 },
    };
    const { fetchImpl, calls } = library({
      search: answer,
      docs: {
        a: docAnswer("a", { ca_5: "1632370" }, [
          { html: "<p>Later</p>", sort_order: 3 },
          { html: "<p>First</p>", sort_order: 1, is_public: true },
          { html: "<p>Private</p>", sort_order: { toString: null }, is_public: false },
          null,
          { html: 1, sort_order: 0 },
          { html: "<p>Second</p>", sort_order: "1" },
        ]),
        b: docAnswer("b", { ca_5: "1632370" }),
      },
    });

    const result = await readSimpleSyllabus(ORIGIN, ECE362, fetchImpl);
    expect(result).toMatchObject({
      status: "found",
      matchConfidence: "exact",
      source: { url: `${ORIGIN}/en-US/doc/a` },
      markdown: "First\n\nSecond\n\nLater",
    });
    expect(calls.map(({ url }) => url.searchParams.get("code"))).toEqual([null, "a", "b"]);
  });

  it("does not turn a document read failure into an ambiguous match", async () => {
    const result = await readDocument(document({ ca_6: "fw.202710.ECE.36200.001" }, [
      { html: "<p>First</p>", sort_order: 1 },
      { html: "<p>Second</p>", sort_order: { toString: null } },
    ]));

    expect(result).toMatchObject({ status: "unavailable", reason: "document-failed" });
    expect(result).not.toHaveProperty("markdown");
  });

  it("returns a lone match with likely confidence when the document carries no course identifier", async () => {
    const result = await readDocument(document({ ca_9: "LEC" }));

    expect(result).toMatchObject({ status: "found", matchConfidence: "likely" });
    expect((result as { note: string }).note).toMatch(/confirm/);
  });

  it("does not return a lone document that names a different course", async () => {
    const result = await readDocument(document({ ca_6: "fw.202710.ECE.36200.001" }));

    expect(result.status).toBe("ambiguous");
    expect(result).not.toHaveProperty("markdown");
  });

  it("returns candidates, and no text, when several documents match and none names the course", async () => {
    const answer = { items: [searchHit("a", "ECE (FW) 36200 001", "PFW Fall 2026"), searchHit("b", "ECE (NW) 36200 001", "PNW Fall 2026")], pagination: { total: 2 } };
    const result = await read({ search: answer, docs: { a: docAnswer("a", {}), b: docAnswer("b", {}) } });

    expect(result).toMatchObject({
      status: "ambiguous",
      candidates: [
        { title: "ECE (FW) 36200 001", url: `${ORIGIN}/en-US/doc/a` },
        { title: "ECE (NW) 36200 001", url: `${ORIGIN}/en-US/doc/b` },
      ],
    });
    expect(result).not.toHaveProperty("markdown");
  });

  it("says not-found, never an empty success, when the library has no such section", async () => {
    const result = await read({ search: { items: [searchHit("x", "ECE (WL) 36200 002")], pagination: { total: 1 } } });

    expect(result.status).toBe("not-found");
    expect((result as { note: string }).note).toMatch(/not proof/);
  });

  it("says unmatched for a course whose code and name name no section, without calling the library", async () => {
    const { fetchImpl } = library({});

    const result = await readSimpleSyllabus(ORIGIN, { id: 1, code: "advising", name: "Advising" }, fetchImpl);

    expect(result.status).toBe("unmatched");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports unavailable with the HTTP status when the search fails, not not-found", async () => {
    const result = await read({ searchStatus: 403 });

    expect(result).toMatchObject({ status: "unavailable", reason: "search-failed", httpStatus: 403 });
  });

  it("reports unavailable when a network error stops the search", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    const result = await readSimpleSyllabus(ORIGIN, ECE362, fetchImpl);

    expect(result).toMatchObject({ status: "unavailable", reason: "search-failed" });
  });

  it("reports unavailable when the one candidate document cannot be read", async () => {
    const result = await readDocument(500);

    expect(result).toMatchObject({ status: "unavailable", reason: "document-failed", httpStatus: 500 });
  });

  it("reports unavailable when the answer is not the document asked for", async () => {
    const result = await readDocument(docAnswer("someone-else", { ca_5: "1632370" }));

    expect(result).toMatchObject({ status: "unavailable", reason: "document-failed" });
  });

  it("reports no-content for a document with no published text", async () => {
    const hidden = heading("Hidden", "secret", { is_public: false });
    const result = await readDocument(document({ ca_5: "1632370" }, [hidden]));
    expect(result.status).toBe("no-content");
  });

  it("orders components by sort_order, drops images but keeps their alt text, and converts tables", async () => {
    const components = [
      { html: "<p>Second</p>", sort_order: 2, is_public: true },
      { html: '<p>First <img src="/ui/logo.png" alt="Purdue University"></p>', sort_order: 1, is_public: true },
      { html: "<table><tr><th>Part</th><th>Weight</th></tr><tr><td>Exams</td><td>70%</td></tr></table>", sort_order: 3, is_public: true },
    ];
    const result = await readDocument(document({ ca_5: "1632370" }, components));
    const { markdown } = result as { markdown: string };
    expect(markdown.indexOf("First")).toBeLessThan(markdown.indexOf("Second"));
    expect(markdown).toContain("Purdue University");
    expect(markdown).not.toContain("/ui/logo.png");
    expect(markdown).toContain("| Exams | 70% |");
  });

  it("pages through a long search and stops at the last page", async () => {
    const page = (n: number) => ({
      items: n === 1 ? [hit] : [searchHit(`filler${n}`, "AAA (WL) 10000 001")],
      pagination: { total: 120 },
    });
    const docs = { hb82e6wjd: document({ ca_5: "1632370" }) };
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api2/doc-library-search") {
        calls.push(parsed.searchParams.get("page") ?? "");
        return json(page(Number(parsed.searchParams.get("page"))));
      }
      return json(docs[parsed.searchParams.get("code") as keyof typeof docs]);
    });

    const result = await readSimpleSyllabus(ORIGIN, ECE362, fetchImpl);

    expect(calls).toEqual(["0", "1", "2"]);
    expect(result).toMatchObject({ status: "found", matchConfidence: "exact" });
  });

  it("sends only the course search text and a document code, with an honest user agent and no cookies", async () => {
    const { fetchImpl, calls } = library({ search, docs: { hb82e6wjd: document({ ca_5: "1632370" }) } });

    await readSimpleSyllabus(ORIGIN, ECE362, fetchImpl);

    expect(calls.map((c) => `${c.url.pathname}?${c.url.searchParams}`)).toEqual([
      "/api2/doc-library-search?search=ECE+36200+001&page=0&size=50",
      "/api2/doc-full-page-get?code=hb82e6wjd",
    ]);
    for (const { url, init } of calls) {
      expect(url.origin).toBe(ORIGIN);
      expect(init?.redirect).toBe("error");
      const headers = init?.headers as Record<string, string>;
      expect(headers["User-Agent"]).toMatch(/^Mozilla\/5\.0 \(compatible; brightspace-mcp-server/);
      expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("cookie");
      expect(url.href).not.toMatch(/1632370|wl\.202710/);
    }
  });
});
