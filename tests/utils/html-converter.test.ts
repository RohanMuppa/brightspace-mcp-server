import { describe, it, expect } from "vitest";
import { convertHtmlToMarkdown } from "../../src/utils/html-converter.js";

/**
 * D2L descriptions are authored in a rich-text editor, so they arrive as real
 * page HTML: grading tables, pasted stylesheets, the lot. Whatever this
 * function drops is dropped for good -- the markdown is what the model reads.
 */

describe("convertHtmlToMarkdown", () => {
  it("returns empty output for empty input", () => {
    expect(convertHtmlToMarkdown("")).toEqual({ markdown: "", html: "" });
    expect(convertHtmlToMarkdown("   \n ")).toEqual({ markdown: "", html: "" });
  });

  it("keeps ordinary prose, lists and code intact", () => {
    const { markdown } = convertHtmlToMarkdown(
      "<h2>Lab 3</h2><p>Read <a href='https://x.test/s'>the spec</a>.</p><ul><li>one</li><li>two</li></ul><pre><code>int x = 1;</code></pre>"
    );
    expect(markdown).toContain("## Lab 3");
    expect(markdown).toContain("[the spec](https://x.test/s)");
    expect(markdown).toContain("one");
    expect(markdown).toContain("int x = 1;");
  });

  describe("tables", () => {
    /**
     * A grading table used to come out as "Homework\n\n30%\n\nExams\n\n70%":
     * every cell its own paragraph, no column boundaries, and nothing left to
     * say which weight belonged to which item. With more than two columns the
     * pairing is unrecoverable, and this is the single most-asked-about table
     * in any syllabus.
     */
    const GRADING = `<p>Grading</p><table><thead><tr><th>Item</th><th>Weight</th><th>Due</th></tr></thead>
      <tbody><tr><td>Homework</td><td>30%</td><td>Weekly</td></tr>
      <tr><td>Midterm</td><td>25%</td><td>Oct 14</td></tr>
      <tr><td>Final</td><td>45%</td><td>Dec 12</td></tr></tbody></table>`;

    it("renders a GFM table that keeps each row's cells together", () => {
      const { markdown } = convertHtmlToMarkdown(GRADING);
      expect(markdown).toContain("| Item | Weight | Due |");
      expect(markdown).toContain("| --- | --- | --- |");
      expect(markdown).toContain("| Homework | 30% | Weekly |");
      expect(markdown).toContain("| Midterm | 25% | Oct 14 |");
      expect(markdown).toContain("| Final | 45% | Dec 12 |");
    });

    it("emits a delimiter row for a table with no <th> header", () => {
      const { markdown } = convertHtmlToMarkdown(
        "<table><tr><td>Week 1</td><td>Intro</td></tr><tr><td>Week 2</td><td>Pointers</td></tr></table>"
      );
      const lines = markdown.trim().split("\n");
      expect(lines[0]).toBe("| Week 1 | Intro |");
      expect(lines[1]).toBe("| --- | --- |");
      expect(lines[2]).toBe("| Week 2 | Pointers |");
    });

    it("escapes a pipe inside a cell so it cannot split the row", () => {
      const { markdown } = convertHtmlToMarkdown(
        "<table><tr><th>Grade</th></tr><tr><td>A | B</td></tr></table>"
      );
      expect(markdown).toContain("| A \\| B |");
    });

    it("flattens a multi-line cell instead of breaking the table", () => {
      const { markdown } = convertHtmlToMarkdown(
        "<table><tr><th>Policy</th></tr><tr><td><p>No late work.</p><p>Ask first.</p></td></tr></table>"
      );
      expect(markdown).toContain("| No late work. Ask first. |");
    });

    it("scopes the delimiter row to the nested table too", () => {
      const { markdown } = convertHtmlToMarkdown(
        "<table><tr><td>outer</td><td><table><tr><td>inner a</td><td>inner b</td></tr></table></td></tr></table>"
      );
      expect(markdown).toContain("inner a");
      expect(markdown).toContain("inner b");
      expect(markdown).not.toContain("undefined");
    });

    it("finds each table's own first row across nested captions and multiple sections", () => {
      const { markdown } = convertHtmlToMarkdown(
        "<table><caption><table><tr><td>Nested</td></tr><tr><td>Inside</td></tr></table></caption>" +
        "<thead><tr><th>Course</th><th>Day</th></tr></thead>" +
        "<tbody><tr><td>Math</td><td>Monday</td></tr></tbody>" +
        "<tbody><tr><td>English</td><td>Friday</td></tr></tbody></table>"
      );
      expect(markdown).toBe([
        "| Nested |", "| --- |", "| Inside |", "",
        "| Course | Day |", "| --- | --- |", "| Math | Monday |", "| English | Friday |",
      ].join("\n"));
    });

    it("drops an empty table rather than emitting stray pipes", () => {
      expect(convertHtmlToMarkdown("<p>hi</p><table></table>").markdown).toBe("hi");
    });
  });

  describe("non-content elements", () => {
    it("drops script and style bodies instead of printing their source", () => {
      const { markdown } = convertHtmlToMarkdown(
        "<style>.d2l-heading { color: red; }</style><p>Read chapter 4.</p><script>window.alert(1);</script>"
      );
      expect(markdown).toBe("Read chapter 4.");
      expect(markdown).not.toContain("color: red");
      expect(markdown).not.toContain("window.alert");
    });

    it("drops a noscript fallback", () => {
      const { markdown } = convertHtmlToMarkdown(
        "<p>Video below.</p><noscript>Enable JavaScript to view this.</noscript>"
      );
      expect(markdown).not.toContain("Enable JavaScript");
    });
  });

  it("returns the original html alongside the markdown", () => {
    const html = "<p>x</p>";
    expect(convertHtmlToMarkdown(html).html).toBe(html);
  });

  /**
   * D2L appends per-session query params to in-content hrefs/srcs
   * (d2lSessionVal, d2lSecureSessionVal, a `_` cache-buster). Left alone, the
   * markdown handed to the model would echo a live session token into the
   * chat transcript.
   */
  describe("session tokens in links and images", () => {
    const doc = "https://x.test/doc";
    it.each([
      ["strips d2lSessionVal from a link href", "?d2lSessionVal=abc123", ""],
      ["strips d2lSecureSessionVal from a link href", "?d2lSecureSessionVal=xyz789", ""],
      ["strips the _ cache-buster from a link href", "?_=1696200000000", ""],
      ["preserves other query params untouched", "?page=2&d2lSessionVal=abc123&lang=en", "?page=2&lang=en"],
      ["leaves an href with no query string unchanged", "", ""],
      // A question mark after # is part of the fragment, so it must survive.
      ["leaves a URL alone when its only '?' falls inside the fragment", "#section?d2lSessionVal=abc123", "#section?d2lSessionVal=abc123"],
    ])("%s", (_, input, output) => {
      const { markdown } = convertHtmlToMarkdown(`<a href="${doc}${input}">doc</a>`);
      expect(markdown).toBe(`[doc](${doc}${output})`);
    });

    it("strips session params from an image src", () => {
      const html = '<img src="https://x.test/img.png?d2lSessionVal=abc123&amp;_=999" alt="diagram">';
      expect(convertHtmlToMarkdown(html).markdown).toBe("![diagram](https://x.test/img.png)");
    });

    it.each([
      ["javascript:", "alert(1)"],
      ["data:", "text/html,<script>alert(1)</script>"],
    ])("drops a %s href but keeps the link text", (scheme, payload) => {
      const { markdown } = convertHtmlToMarkdown(`<a href="${scheme}${payload}">click me</a>`);
      expect(markdown).toBe("click me");
      expect(markdown).not.toContain(scheme);
    });

    it("leaves a relative href as-is", () => {
      const html = '<a href="/content/enforced/123-course/syllabus.pdf?d2lSessionVal=abc123">syllabus</a>';
      expect(convertHtmlToMarkdown(html).markdown).toBe("[syllabus](/content/enforced/123-course/syllabus.pdf)");
    });
  });

  it("keeps the address of embedded iframes, objects, embeds and media instead of dropping them", () => {
    const { markdown } = convertHtmlToMarkdown(
      '<p>Watch</p><iframe title="Pitch tips" src="https://www.youtube.com/embed/abc?d2lSessionVal=SECRET"></iframe>' +
        '<object data="https://x.test/flyer.pdf"></object><embed src="https://x.test/deck.pdf">' +
        '<video src="https://x.test/v.mp4"></video><audio src="https://x.test/a.mp3"></audio><p>after</p>'
    );
    expect(markdown).toContain("[Pitch tips](https://www.youtube.com/embed/abc)");
    expect(markdown).toContain("(https://x.test/flyer.pdf)");
    expect(markdown).toContain("(https://x.test/deck.pdf)");
    expect(markdown).toContain("(https://x.test/v.mp4)");
    expect(markdown).toContain("(https://x.test/a.mp3)");
    expect(markdown).not.toContain("SECRET");
    expect(markdown).toContain("Watch");
    expect(markdown).toContain("after");
  });

  it("drops an embed with no usable address and never emits a javascript: link", () => {
    const { markdown } = convertHtmlToMarkdown(
      '<p>a</p><iframe></iframe><iframe src="javascript:alert(1)"></iframe><p>b</p>'
    );
    expect(markdown).toBe("a\n\nb");
  });

  describe("superscripts, subscripts and math (#809)", () => {
    it("keeps <sub> and <sup> tags in markdown instead of flattening them", () => {
      const { markdown } = convertHtmlToMarkdown("<p>H<sub>2</sub>O and x<sup>2</sup></p>");
      expect(markdown).toBe("H<sub>2</sub>O and x<sup>2</sup>");
    });

    it("keeps nested superscripts and subscripts intact", () => {
      const { markdown } = convertHtmlToMarkdown("<p>x<sup>a<sub>1</sub></sup> and SO<sub>4</sub><sup>2-</sup></p>");
      expect(markdown).toBe("x<sup>a<sub>1</sub></sup> and SO<sub>4</sub><sup>2-</sup>");
    });

    it("cleans links inside <sup> and drops unsafe hrefs and scripts", () => {
      const { markdown } = convertHtmlToMarkdown(
        '<p>Note<sup><a href="https://x.test/ref?d2lSessionVal=SECRET&amp;p=1">1</a></sup> ' +
          'and<sup><a href="javascript:alert(1)">2</a></sup> ' +
          'and x<sup><script>alert(1)</script>2</sup></p>'
      );
      expect(markdown).toBe("Note<sup>[1](https://x.test/ref?p=1)</sup> and<sup>2</sup> and x<sup>2</sup>");
      expect(markdown).not.toContain("SECRET");
      expect(markdown).not.toContain("javascript:");
      expect(markdown).not.toContain("alert(1)");
    });

    it("drops empty <sup> and <sub> elements", () => {
      expect(convertHtmlToMarkdown("<p>a<sup></sup>b<sub> </sub>c</p>").markdown).toBe("ab c");
      expect(convertHtmlToMarkdown("<p>a<sup></sup>b<sub></sub>c</p>").markdown).toBe("abc");
    });

    it("keeps <math> formulas intact in markdown instead of concatenating operands", () => {
      const formula = "<math><msub><mi>x</mi><mn>0</mn></msub><mo>=</mo><mfrac><mn>1</mn><msup><mn>2</mn><mn>3</mn></msup></mfrac></math>";
      const { markdown } = convertHtmlToMarkdown(`<p>At ${formula} holds</p>`);
      expect(markdown).toBe(`At ${formula} holds`);
    });

    it("strips non-content tags, session tokens and unsafe hrefs from <math> in markdown", () => {
      const { markdown } = convertHtmlToMarkdown(
        '<p><math><mi href="https://x.test/m?d2lSessionVal=SECRET">x</mi>' +
          '<mi href="javascript:alert(1)">y</mi><script>alert(1)</script><style>.a{}</style></math></p>'
      );
      expect(markdown).toBe('<math><mi href="https://x.test/m">x</mi><mi>y</mi></math>');
      expect(markdown).not.toContain("SECRET");
      expect(markdown).not.toContain("javascript:");
      expect(markdown).not.toContain("alert(1)");
    });

    it("drops a <math> element that holds only non-content tags", () => {
      expect(convertHtmlToMarkdown("<p>before <math><script>alert(1)</script></math> after</p>").markdown).toBe("before  after");
    });
  });

  describe("cleaned HTML output (#809)", () => {
    it("strips D2L session params from link, image, embed, srcset and style URLs in html", () => {
      const raw = [
        '<p style="color: #ff575a;"><strong>The exam is on campus.</strong></p>',
        '<a title="Week 1 > Notes" href="/d2l/common/dialogs/quickLink/quickLink.d2l?type=lti&amp;ou=101&amp;d2lSessionVal=S1&amp;d2lSecureSessionVal=S2&amp;_=999">Link</a>',
        '<img src="https://x.test/img.png?d2lSessionVal=S1" srcset="https://x.test/a.png?d2lSessionVal=S1 1x, https://x.test/b.png?d2lSecureSessionVal=S2&amp;w=2 2x">',
        '<iframe src="https://x.test/embed?d2lSessionVal=S1"></iframe>',
        '<object data=\'https://x.test/doc.pdf?ou=5&amp;d2lSessionVal=S1\'></object>',
        '<div style="background-image: url(\'https://x.test/bg.png?d2lSessionVal=S1&amp;v=1\'); color: red;">hi</div>',
      ].join("");
      const { html } = convertHtmlToMarkdown(raw);
      expect(html).not.toContain("d2lSessionVal");
      expect(html).not.toContain("d2lSecureSessionVal");
      expect(html).not.toContain("S1");
      expect(html).not.toContain("S2");
      expect(html).not.toContain("_=999");
      expect(html).toContain('<p style="color: #ff575a;"><strong>The exam is on campus.</strong></p>');
      expect(html).toContain('href="/d2l/common/dialogs/quickLink/quickLink.d2l?type=lti&amp;ou=101"');
      expect(html).toContain('src="https://x.test/img.png"');
      expect(html).toContain('srcset="https://x.test/a.png 1x, https://x.test/b.png?w=2 2x"');
      expect(html).toContain('src="https://x.test/embed"');
      expect(html).toContain("data='https://x.test/doc.pdf?ou=5'");
      expect(html).toContain("background-image: url('https://x.test/bg.png?v=1'); color: red;");
    });

    it("leaves html untouched when URLs carry no session params or only fragment query strings", () => {
      const raw = '<p style="color: #ff575a;"><a href="https://x.test/doc?a=1&amp;b=2#sec?d2lSessionVal=keep">doc</a></p>';
      expect(convertHtmlToMarkdown(raw).html).toBe(raw);
    });

    it("handles unquoted URL attributes and does not strip session-like text from comments or prose", () => {
      const raw = '<!-- <a href="https://x.test/c?d2lSessionVal=comment"> --><p>Example: ?d2lSessionVal=prose</p><a href=https://x.test/u?ou=1&d2lSessionVal=SECRET>u</a>';
      const { html } = convertHtmlToMarkdown(raw);
      expect(html).toContain("d2lSessionVal=comment");
      expect(html).toContain("?d2lSessionVal=prose");
      expect(html).toContain("<a href=https://x.test/u?ou=1>u</a>");
      expect(html).not.toContain("SECRET");
    });
  });
});
