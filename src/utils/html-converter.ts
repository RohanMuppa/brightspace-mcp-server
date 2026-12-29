/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { createRequire } from "node:module";
import type TurndownServiceType from "turndown";
import { decodeEntities } from "./html-attributes.js";
import { stripD2lSessionParams } from "./session-params.js";

// turndown is CJS and costs ~50ms to import; defer it to first use via
// createRequire so callers keep a synchronous API instead of turning async.
const require = createRequire(import.meta.url);
let turndownService: TurndownServiceType | undefined;

function getTurndownService(): TurndownServiceType {
  if (!turndownService) {
    const TurndownService: typeof TurndownServiceType = require("turndown");
    turndownService = new TurndownService({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
      // Turndown routes any element with no text (an <object>, say) to the
      // blank rule before the rules above are consulted, so an embedded
      // object has to be recognised here to keep its address.
      blankReplacement: (_content, node) => {
        const el = node as unknown as HTMLElement;
        if (EMBEDDED_TAGS.includes(el.nodeName)) return embeddedLink(el);
        return (node as unknown as { isBlock: boolean }).isBlock ? "\n\n" : "";
      },
    });

    // Turndown has no rule for <script>, <style> or <noscript>, so it falls
    // back to emitting their text: a D2L description carrying an inline
    // stylesheet or an analytics snippet put raw CSS and JavaScript source
    // into the markdown the model reads. None of it is content.
    turndownService.remove(["script", "style", "noscript"]);

    // Turndown has no table rules either, and its fallback treats every cell
    // as a standalone block -- a syllabus grading table came out as a flat
    // run of paragraphs ("Homework", "30%", "Exams", "70%") with nothing
    // left to say which weight belonged to which item. Emit GFM pipe tables
    // so the pairing survives into the markdown a model is asked to read.
    // Rules are registered once here (not at module scope) because the
    // service itself is now lazily constructed on first use.
    turndownService.addRule("tableCell", {
      filter: ["th", "td"],
      replacement: (content) => ` ${cellText(content)} |`,
    });

    // Turndown calls the rule once per row. Find the first row once per table,
    // not by rescanning the whole table on every call. Weak keys let the DOM
    // go when conversion ends, even though the service itself is reused.
    const firstRows = new WeakMap<Node, Element>();
    turndownService.addRule("tableRow", {
      filter: "tr",
      replacement: (content, node) => {
        const row = `|${content}`;
        const table = closestTable(node as unknown as Node);
        let firstRow = table && firstRows.get(table);
        if (table && !firstRow) {
          firstRow = Array.from((table as Element).querySelectorAll("tr")).find(
            (candidate) => closestTable(candidate) === table
          );
          if (firstRow) firstRows.set(table, firstRow);
        }
        // GFM needs a delimiter line after the first row, header row or not:
        // without one the whole block renders as a paragraph and the
        // columns are lost again.
        if (firstRow === (node as unknown as Node)) {
          const columns = cellsOf(node as unknown as Node).length || 1;
          return `\n${row}\n|${" --- |".repeat(columns)}`;
        }
        return `\n${row}`;
      },
    });

    turndownService.addRule("tableSection", {
      filter: ["thead", "tbody", "tfoot"],
      replacement: (content) => content,
    });

    turndownService.addRule("table", {
      filter: "table",
      replacement: (content) => {
        const body = content.trim();
        return body ? `\n\n${body}\n\n` : "";
      },
    });

    // D2L appends per-session query params (d2lSessionVal, d2lSecureSessionVal,
    // a `_` cache-buster) to in-content hrefs. Left alone, the markdown we hand
    // the model echoes a live session token into the chat transcript. These
    // two rules are unshifted ahead of Turndown's built-in link/image rules
    // (addRule always inserts at the front of the rule list), so they run
    // first and the defaults never see the raw attribute.
    turndownService.addRule("linkSessionTokens", {
      filter: (node) => node.nodeName === "A" && !!(node as HTMLElement).getAttribute("href"),
      replacement: (content, node) => {
        const href = (node as HTMLElement).getAttribute("href") ?? "";
        // javascript:/data: hrefs aren't content links; drop the link but
        // keep whatever text was inside it.
        if (isUnsafeHref(href)) return content;
        const cleaned = stripD2lSessionParams(href).replace(/([()])/g, "\\$1");
        const title = (node as HTMLElement).getAttribute("title");
        const titlePart = title ? ` "${title.replace(/"/g, '\\"')}"` : "";
        return `[${content}](${cleaned}${titlePart})`;
      },
    });

    // Embedded frames and media carry no text, so Turndown dropped them
    // whole: a post whose details sat in an embedded PDF or video read as if
    // that part did not exist. Keep the address as a link so the model can
    // see that something was embedded and where it lives.
    turndownService.addRule("embeddedContent", {
      filter: ["iframe", "object", "embed", "video", "audio"],
      replacement: (_content, node) => embeddedLink(node as HTMLElement),
    });

    turndownService.addRule("imageSessionTokens", {
      filter: "img",
      replacement: (_content, node) => {
        const el = node as HTMLElement;
        const alt = el.getAttribute("alt") ?? "";
        const src = stripD2lSessionParams(el.getAttribute("src") ?? "");
        const title = el.getAttribute("title");
        const titlePart = title ? ` "${title}"` : "";
        return src ? `![${alt}](${src}${titlePart})` : "";
      },
    });

    // Keep <sup> and <sub> as inline HTML in markdown so chemical formulas
    // (H<sub>2</sub>O) and exponents (x<sup>2</sup>) do not flatten into
    // misleading plain text (#809). Children are still converted by Turndown
    // so links inside superscripts keep their session-token and unsafe-href
    // cleanup and embedded scripts are dropped.
    turndownService.addRule("supSub", {
      filter: ["sup", "sub"],
      replacement: (content, node) => {
        const tag = node.nodeName.toLowerCase();
        return content ? `<${tag}>${content}</${tag}>` : "";
      },
    });

    // Keep MathML <math> formulas intact as HTML instead of concatenating
    // operands into meaningless digits (e.g. x₀ = 1/2³ -> "x0=123", #809).
    // Session params were already stripped from the input HTML; strip any
    // non-content tags and unsafe hrefs before serializing.
    turndownService.addRule("math", {
      filter: (node) => node.nodeName.toLowerCase() === "math",
      replacement: (_content, node) => {
        const clone = (node as unknown as Element).cloneNode(true) as Element;
        for (const bad of Array.from(clone.querySelectorAll("script, style, noscript"))) {
          bad.parentNode?.removeChild(bad);
        }
        for (const el of [clone, ...Array.from(clone.querySelectorAll("*"))]) {
          for (const attr of ["href", "xlink:href"]) {
            const val = el.getAttribute(attr);
            if (val && isUnsafeHref(val)) el.removeAttribute(attr);
          }
        }
        if (clone.childNodes.length === 0 || (!clone.textContent?.trim() && !clone.querySelector("img, mglyph"))) {
          return "";
        }
        return clone.outerHTML;
      },
    });
  }
  return turndownService;
}

const EMBEDDED_TAGS = ["IFRAME", "OBJECT", "EMBED", "VIDEO", "AUDIO"];

/** A link to an embedded frame or media file; empty when it has no usable address. */
function embeddedLink(el: HTMLElement): string {
  const raw = el.getAttribute("src") ?? el.getAttribute("data") ?? "";
  if (!raw.trim() || isUnsafeHref(raw)) return "";
  const label = (el.getAttribute("title") || el.getAttribute("aria-label") || "Embedded content")
    .replace(/[\[\]]/g, "");
  return `[${label}](${stripD2lSessionParams(raw).replace(/([()])/g, "\\$1")})`;
}

/** True for `javascript:`/`data:` hrefs -- never a legitimate content link. */
function isUnsafeHref(href: string): boolean {
  return /^\s*(javascript|data):/i.test(href);
}

/** A cell's text, flattened so one table cell stays one table cell. */
function cellText(content: string): string {
  return content
    .replace(/\|/g, "\\|")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}

/** The nearest enclosing <table>, so a nested table is scoped to itself. */
function closestTable(node: Node): Node | null {
  let current: Node | null = node.parentNode;
  while (current) {
    if (current.nodeName === "TABLE") return current;
    current = current.parentNode;
  }
  return null;
}

/** Direct <th>/<td> children of a row. */
function cellsOf(row: Node): Node[] {
  return Array.from(row.childNodes).filter(
    (child) => child.nodeName === "TH" || child.nodeName === "TD"
  );
}

const URL_ATTRIBUTES = new Set([
  "href", "xlink:href", "src", "data", "action", "formaction", "poster", "cite", "background", "data-src", "data-href",
]);

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function encodeHtmlAttr(value: string, quote: string): string {
  let out = value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  if (quote === '"') out = out.replace(/"/g, "&quot;");
  else if (quote === "'") out = out.replace(/'/g, "&#39;");
  return out;
}

function cleanHtmlUrlValue(rawValue: string, quote: string): string {
  const decoded = decodeEntities(rawValue);
  const cleaned = stripD2lSessionParams(decoded);
  return cleaned === decoded ? rawValue : encodeHtmlAttr(cleaned, quote);
}

function cleanHtmlSrcsetValue(rawValue: string, quote: string): string {
  const decoded = decodeEntities(rawValue);
  let out = "";
  let i = 0;
  let changed = false;
  while (i < decoded.length) {
    const leadStart = i;
    while (i < decoded.length && (isSpace(decoded[i]) || decoded[i] === ",")) i++;
    out += decoded.slice(leadStart, i);
    if (i >= decoded.length) break;

    const urlStart = i;
    while (i < decoded.length && !isSpace(decoded[i])) i++;
    let urlEnd = i;
    let trailingCommas = "";
    if (decoded[urlEnd - 1] === ",") {
      while (urlEnd > urlStart && decoded[urlEnd - 1] === ",") urlEnd--;
      trailingCommas = decoded.slice(urlEnd, i);
    }
    const rawUrl = decoded.slice(urlStart, urlEnd);
    const cleanedUrl = stripD2lSessionParams(rawUrl);
    if (cleanedUrl !== rawUrl) changed = true;
    out += cleanedUrl + trailingCommas;

    if (!trailingCommas) {
      const descStart = i;
      while (i < decoded.length && decoded[i] !== ",") i++;
      out += decoded.slice(descStart, i);
    }
  }
  return changed ? encodeHtmlAttr(out, quote) : rawValue;
}

function cleanHtmlStyleValue(rawValue: string, quote: string): string {
  const decoded = decodeEntities(rawValue);
  let changed = false;
  const cleaned = decoded.replace(
    /\burl\(\s*(?:(["'])([^"']*)\1|([^)"'\s]+))\s*\)/gi,
    (match, q: string | undefined, quotedUrl: string | undefined, bareUrl: string | undefined) => {
      const url = quotedUrl ?? bareUrl ?? "";
      const stripped = stripD2lSessionParams(url);
      if (stripped === url) return match;
      changed = true;
      return q ? `url(${q}${stripped}${q})` : `url(${stripped})`;
    }
  );
  return changed ? encodeHtmlAttr(cleaned, quote) : rawValue;
}

/**
 * Strip D2L per-session query parameters (`d2lSessionVal`,
 * `d2lSecureSessionVal`, `_`) from URL attributes in raw HTML while keeping
 * all other markup, styling, and formatting intact. Linear-time scan so
 * malformed tags or unclosed comments cannot cause backtracking.
 */
export function stripD2lSessionParamsFromHtml(html: string): string {
  if (!html || !/[?]|&#(?:63|x3f);/i.test(html)) return html;

  let out = "";
  let copyFrom = 0;
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }

    const next = html.charCodeAt(lt + 1);
    if (!((next >= 65 && next <= 90) || (next >= 97 && next <= 122))) {
      i = lt + 1;
      continue;
    }

    let p = lt + 2;
    while (p < len && /[a-zA-Z0-9:-]/.test(html[p])) p++;
    const tagName = html.slice(lt + 1, p).toLowerCase();

    let selfClosing = false;
    while (p < len) {
      while (p < len && isSpace(html[p])) p++;
      if (p >= len) break;
      if (html[p] === ">") {
        p++;
        break;
      }
      if (html[p] === "/") {
        selfClosing = html[p + 1] === ">";
        p++;
        continue;
      }

      const nameStart = p;
      while (p < len && !isSpace(html[p]) && html[p] !== "=" && html[p] !== ">" && html[p] !== "/") p++;
      const attrName = html.slice(nameStart, p).toLowerCase();

      while (p < len && isSpace(html[p])) p++;
      if (p >= len || html[p] !== "=") continue;
      p++;
      while (p < len && isSpace(html[p])) p++;
      if (p >= len) break;

      let quote = "";
      let valStart: number;
      let valEnd: number;
      if (html[p] === '"' || html[p] === "'") {
        quote = html[p];
        valStart = p + 1;
        const close = html.indexOf(quote, valStart);
        if (close < 0) {
          valEnd = len;
          p = len;
        } else {
          valEnd = close;
          p = close + 1;
        }
      } else {
        valStart = p;
        while (p < len && !isSpace(html[p]) && html[p] !== ">") p++;
        valEnd = p;
      }

      if (attrName && valEnd > valStart) {
        const rawVal = html.slice(valStart, valEnd);
        let cleanedVal = rawVal;
        if (URL_ATTRIBUTES.has(attrName)) {
          cleanedVal = cleanHtmlUrlValue(rawVal, quote);
        } else if (attrName === "srcset") {
          cleanedVal = cleanHtmlSrcsetValue(rawVal, quote);
        } else if (attrName === "style") {
          cleanedVal = cleanHtmlStyleValue(rawVal, quote);
        }
        if (cleanedVal !== rawVal) {
          out += html.slice(copyFrom, valStart) + cleanedVal;
          copyFrom = valEnd;
        }
      }
    }

    if (!selfClosing && (tagName === "script" || tagName === "style")) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, "gi");
      closeRe.lastIndex = p;
      const m = closeRe.exec(html);
      i = m ? m.index + m[0].length : len;
    } else {
      i = p;
    }
  }

  return copyFrom === 0 ? html : out + html.slice(copyFrom);
}

/**
 * Convert D2L HTML content to clean markdown.
 * Returns both markdown (for LLM readability) and session-cleaned HTML.
 *
 * @param html - Raw HTML string from D2L API (e.g., assignment instructions, content topics)
 * @returns Object with both markdown and cleaned html representations
 */
export function convertHtmlToMarkdown(
  html: string
): { markdown: string; html: string } {
  // Handle null/empty input
  if (!html || html.trim().length === 0) {
    return { markdown: "", html: "" };
  }

  const cleanHtml = stripD2lSessionParamsFromHtml(html);

  try {
    const markdown = getTurndownService().turndown(cleanHtml);
    return { markdown, html: cleanHtml };
  } catch (error) {
    // If conversion fails, fallback to cleaned HTML
    return { markdown: cleanHtml, html: cleanHtml };
  }
}
