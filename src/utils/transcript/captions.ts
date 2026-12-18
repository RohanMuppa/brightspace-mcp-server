/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

/**
 * Parsing for the two caption formats every platform adapter in
 * src/utils/transcript/ ends up serving: WebVTT and SRT. Both are just
 * "timestamp range, then text, blank line, repeat" — this module is the one
 * place that knows the timestamp punctuation differs (`.` vs `,`) and that
 * VTT can carry inline tags and cue settings SRT never does.
 */

export interface TranscriptCue {
  startMs: number;
  endMs: number;
  text: string;
}

export type CaptionFormat = "vtt" | "srt" | "timedtext";

function clockMillis(match: RegExpExecArray | null): number {
  if (!match) return NaN;
  const [, hours = "0", minutes, seconds, fraction = ""] = match;
  const totalSeconds = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  return totalSeconds * 1000 + Number(fraction.padEnd(3, "0"));
}

/** VTT and SRT require three fractional digits. Ignore any trailing cue settings. */
function parseTimestamp(raw: string): number {
  const [timestamp] = raw.trim().split(/\s+/, 1);
  return clockMillis(/^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/.exec(timestamp));
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
};

/**
 * Decode the XML/HTML entities caption payloads carry. YouTube's tracks are
 * full of `&#39;` and `&amp;`, which used to reach the user verbatim.
 */
function cueText(text: string): string {
  const decoded = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    const key = body.toLowerCase();
    if (!key.startsWith("#")) return ENTITIES[key] ?? whole;
    const code = key.startsWith("#x")
      ? Number.parseInt(key.slice(2), 16)
      : Number.parseInt(key.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
  return decoded.replace(/\s+/g, " ").trim();
}

/*
 * Only strip the tags captions actually use. The old `/<[^>]+>/g` ate
 * everything between any two angle brackets, so a lecture line like
 * "if x < y and y > z" silently lost the middle -- and maths and inequalities
 * are exactly what a course recording says out loud.
 *
 * A caption tag runs from a `<` to the first `>` after it: a timestamp, a bare
 * `b`/`i`/`u`/`ruby`/`rt`/`c`/`v`/`lang`, `c.classes` with no whitespace, or
 * `v`/`lang` then whitespace and an annotation, each optionally closing (`</`).
 * That is what `/<\/?(?:[0-9:.]+|c(?:\.[^>\s]*)?|v(?:\s[^>]*)?|b|i|u|ruby|rt|lang(?:\s[^>]*)?)>/gi`
 * matched, but the regex rescanned the rest of the cue from every `<v `,
 * `<lang ` or `<c.` that no `>` (or no whitespace-free run) closed: quadratic
 * time, on a caption file the video's host controls. Here the `<`, `>` and
 * whitespace searches only ever move forward.
 */
const CAPTION_TAG_HEAD = /\/?(?:[0-9:.]+(?=>)|(c\.)|(?:v|lang)\s|(?:b|i|u|ruby|rt|c|v|lang)(?=>))/iy;
const WHITESPACE = /\s/g;

function stripCaptionTags(text: string): string {
  let out = "";
  let kept = 0;
  let lt = text.indexOf("<");
  let gt = text.indexOf(">");
  let spaceFrom = -1;
  let space = -1;
  while (lt !== -1 && gt !== -1) {
    if (gt < lt) {
      gt = text.indexOf(">", lt);
      continue;
    }
    // gt is now the first `>` after lt: the only place a tag opened at lt can end.
    CAPTION_TAG_HEAD.lastIndex = lt + 1;
    const head = CAPTION_TAG_HEAD.exec(text);
    let isTag = head !== null;
    if (head?.[1] !== undefined) {
      const classesFrom = CAPTION_TAG_HEAD.lastIndex;
      if (classesFrom < spaceFrom || space < classesFrom) {
        WHITESPACE.lastIndex = classesFrom;
        space = WHITESPACE.exec(text)?.index ?? text.length;
        spaceFrom = classesFrom;
      }
      isTag = space > gt;
    }
    if (isTag) {
      out += text.slice(kept, lt);
      kept = gt + 1;
    }
    lt = text.indexOf("<", isTag ? kept : lt + 1);
  }
  return out + text.slice(kept);
}

/**
 * YouTube's auto-generated tracks roll: each cue repeats the tail of the one
 * before it, so a naive join says every line two or three times. Drop a cue
 * whose text the previous cue already ended with.
 */
function dropRollingRepeats(cues: TranscriptCue[]): TranscriptCue[] {
  const out: TranscriptCue[] = [];
  for (const cue of cues) {
    const previous = out[out.length - 1];
    if (previous?.text.endsWith(cue.text)) continue;
    if (previous && cue.text.startsWith(previous.text)) {
      out[out.length - 1] = { ...previous, endMs: cue.endMs, text: cue.text };
      continue;
    }
    out.push(cue);
  }
  return out;
}

/**
 * A TTML/DFXP time expression: a clock value ("00:00:01.500", optionally with
 * frames) or an offset ("1.5s", "150ms", "90f" treated as seconds-less).
 */
function parseTimeExpression(raw: string): number {
  const value = raw.trim();
  const offset = /^(\d+(?:\.\d+)?)(h|min|m|s|ms)?$/.exec(value);
  if (offset) {
    const n = Number(offset[1]);
    const unit = offset[2] ?? "s";
    const scale = unit === "h" ? 3600_000 : unit === "min" || unit === "m" ? 60_000 : unit === "ms" ? 1 : 1000;
    return Math.round(n * scale);
  }
  return clockMillis(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(value));
}

/**
 * Timed-text XML. Three shapes reach us: YouTube srv3 (`<p t= d=>`), YouTube
 * srv1 (`<text start= dur=>`), and TTML/DFXP (`<p begin= end=>`), which is
 * what Kaltura serves for many caption assets. TTML used to parse as zero
 * cues and be reported as a track with nothing readable in it.
 */
function parseTimedText(xml: string): TranscriptCue[] {
  const cues: TranscriptCue[] = [];
  for (const element of timedTextElements(xml)) {
    const attrs = element.attrs;
    const numericStart = /\b(?:t|start)="([\d.]+)"/.exec(attrs)?.[1];
    const numericDur = /\b(?:d|dur)="([\d.]+)"/.exec(attrs)?.[1];
    const beginRaw = /\bbegin="([^"]+)"/.exec(attrs)?.[1];
    const endRaw = /\bend="([^"]+)"/.exec(attrs)?.[1];
    const ttmlDur = /\bdur="([^"]+)"/.exec(attrs)?.[1];

    let startMs: number;
    let durMs: number;
    if (beginRaw !== undefined) {
      startMs = parseTimeExpression(beginRaw);
      const endMs = endRaw !== undefined ? parseTimeExpression(endRaw) : NaN;
      durMs = Number.isFinite(endMs)
        ? endMs - startMs
        : ttmlDur !== undefined ? parseTimeExpression(ttmlDur) : 0;
    } else if (numericStart !== undefined) {
      // srv3 counts milliseconds, srv1 counts fractional seconds.
      const scale = element.name === "text" ? 1000 : 1;
      startMs = Math.round(Number(numericStart) * scale);
      durMs = Math.round(Number(numericDur ?? 0) * scale);
    } else {
      continue;
    }
    if (!Number.isFinite(startMs) || !Number.isFinite(durMs)) continue;
    // <s> word segments inside a <p> carry the words for ASR tracks.
    const text = cueText(spaceOutMarkup(element.body));
    if (text) cues.push({ startMs, endMs: startMs + Math.max(0, durMs), text });
  }
  return cues;
}

const ELEMENT_NAME = /(p|text)\b/y;

/**
 * The `<p>` and `<text>` elements of a timed-text document, each ending at the
 * first closing tag of its own name: what `/<(p|text)\b([^>]*)>([\s\S]*?)<\/\1>/g`
 * matched. The regex rescanned to the end of the document from every `<p` that
 * no `>` or no `</p>` followed, quadratic time on a caption asset anyone with a
 * Kaltura account can upload. Here each search moves forward: once one element
 * finds no closing tag, no later element of that name can find one either.
 */
function timedTextElements(xml: string): { name: string; attrs: string; body: string }[] {
  const elements: { name: string; attrs: string; body: string }[] = [];
  const unclosed = new Set<string>();
  let lt = xml.indexOf("<");
  while (lt !== -1) {
    ELEMENT_NAME.lastIndex = lt + 1;
    const name = ELEMENT_NAME.exec(xml)?.[1];
    if (name !== undefined && !unclosed.has(name)) {
      const attrsFrom = lt + 1 + name.length;
      const gt = xml.indexOf(">", attrsFrom);
      if (gt === -1) break;
      const close = xml.indexOf(`</${name}>`, gt + 1);
      if (close !== -1) {
        elements.push({ name, attrs: xml.slice(attrsFrom, gt), body: xml.slice(gt + 1, close) });
        lt = xml.indexOf("<", close + name.length + 3);
        continue;
      }
      unclosed.add(name);
    }
    lt = xml.indexOf("<", lt + 1);
  }
  return elements;
}

/** `body.replace(/<[^>]*>/g, " ")`, without rescanning to the end from every `<` that no `>` follows. */
function spaceOutMarkup(body: string): string {
  let out = "";
  let kept = 0;
  for (let lt = body.indexOf("<"); lt !== -1; lt = body.indexOf("<", kept)) {
    const gt = body.indexOf(">", lt + 1);
    if (gt === -1) break;
    out += body.slice(kept, lt) + " ";
    kept = gt + 1;
  }
  return out + body.slice(kept);
}

/**
 * Parse WebVTT or SRT text into cues. Format is detected from the WEBVTT
 * header rather than taken on faith, since a caller only knows what the
 * platform's API claims to have served.
 */
export function parseCaptions(raw: string): { format: CaptionFormat; cues: TranscriptCue[] } {
  const normalized = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const head = normalized.trimStart();
  // Dispatch on what actually arrived. Calling every non-VTT payload "srt" and
  // then finding no cues is how an XML or HTML body got reported as a caption
  // track with nothing readable in it.
  if (head.startsWith("<")) return { format: "timedtext", cues: dropRollingRepeats(parseTimedText(normalized)) };
  const format: CaptionFormat = /^WEBVTT\b/.test(head) ? "vtt" : "srt";

  const cues: TranscriptCue[] = [];
  for (const block of normalized.split(/\n{2,}/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
    const timingIndex = lines.findIndex((l) => l.includes("-->"));
    if (timingIndex === -1) continue;

    const [startMs, endMs] = lines[timingIndex].split("-->", 2).map(parseTimestamp);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;

    const text = cueText(stripCaptionTags(lines.slice(timingIndex + 1).join(" ")));
    if (text) cues.push({ startMs, endMs, text });
  }

  return { format, cues: dropRollingRepeats(cues) };
}

/** "H:MM:SS", matching how course-length recordings are usually captioned. */
export function formatTimestamp(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/** One line per cue, timestamped, in reading order. */
export function cuesToText(cues: TranscriptCue[]): string {
  return cues.map((cue) => `[${formatTimestamp(cue.startMs)}] ${cue.text}`).join("\n");
}

export interface TextWindow {
  window: string;
  truncated: boolean;
  nextOffset: number | null;
  totalChars: number;
}

/** Character-offset paging, mirroring the maxChars/truncated convention used elsewhere for large text. */
export function paginateText(text: string, offset: number, maxChars: number): TextWindow {
  const totalChars = text.length;
  const window = text.slice(offset, offset + maxChars);
  const truncated = offset + maxChars < totalChars;
  return { window, truncated, nextOffset: truncated ? offset + maxChars : null, totalChars };
}

/** Page over the rendered cues without building the complete transcript string. */
export function paginateCues(cues: TranscriptCue[], offset: number, maxChars: number): TextWindow {
  const end = offset + maxChars;
  const fragments: string[] = [];
  let totalChars = 0;

  for (const cue of cues) {
    const lineStart = totalChars;
    const separator = lineStart === 0 ? "" : "\n";
    const timestamp = formatTimestamp(cue.startMs);
    const textStart = lineStart + separator.length + timestamp.length + 3; // "[", "]", and space
    totalChars = textStart + cue.text.length;

    // Match String.slice offsets, including boundaries inside a timestamp,
    // a newline, or a surrogate pair. Off-page cues only contribute lengths.
    if (lineStart >= end || totalChars <= offset) continue;
    if (offset < textStart) {
      const prefix = `${separator}[${timestamp}] `;
      fragments.push(prefix.slice(Math.max(0, offset - lineStart), end - lineStart));
    }
    if (end > textStart) {
      fragments.push(cue.text.slice(Math.max(0, offset - textStart), end - textStart));
    }
  }

  const truncated = end < totalChars;
  return { window: fragments.join(""), truncated, nextOffset: truncated ? end : null, totalChars };
}
