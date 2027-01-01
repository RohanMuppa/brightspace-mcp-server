import { describe, it, expect } from "vitest";
import { parseCaptions, formatTimestamp, cuesToText, paginateText } from "../../../src/utils/transcript/captions.js";

const WEBVTT_SAMPLE = `WEBVTT

00:00:01.000 --> 00:00:04.500
Hello and welcome to lecture seven.

00:00:04.500 --> 00:00:08.250 align:start position:0%
Today we'll cover <b>pinch-off</b> in a MOSFET.

NOTE this is a note, not a cue

00:01:02.000 --> 00:01:05.000
Any questions so far?
`;

const SRT_SAMPLE = `1
00:00:01,000 --> 00:00:04,500
Hello and welcome to lecture seven.

2
00:00:04,500 --> 00:00:08,250
Today we'll cover pinch-off in a MOSFET.
`;

describe("parseCaptions", () => {
  it("parses WebVTT cues, strips inline tags and cue settings, and skips NOTE blocks", () => {
    const { format, cues } = parseCaptions(WEBVTT_SAMPLE);

    expect(format).toBe("vtt");
    expect(cues).toHaveLength(3);
    expect(cues[0]).toEqual({ startMs: 1000, endMs: 4500, text: "Hello and welcome to lecture seven." });
    expect(cues[1].text).toBe("Today we'll cover pinch-off in a MOSFET.");
    expect(cues[1].endMs).toBe(8250);
    expect(cues[2].startMs).toBe(62000);
  });

  it("parses SRT cues using comma decimal separators", () => {
    const { format, cues } = parseCaptions(SRT_SAMPLE);

    expect(format).toBe("srt");
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({ startMs: 1000, endMs: 4500, text: "Hello and welcome to lecture seven." });
  });

  it("returns no cues for text with no timing lines", () => {
    const { cues } = parseCaptions("just some text\nwith no timestamps at all");
    expect(cues).toHaveLength(0);
  });

  it("handles CRLF line endings and a leading BOM", () => {
    const withCrlf = "﻿WEBVTT\r\n\r\n00:00:00.000 --> 00:00:01.000\r\nHi\r\n";
    const { cues } = parseCaptions(withCrlf);
    expect(cues).toEqual([{ startMs: 0, endMs: 1000, text: "Hi" }]);
  });

  it("keeps a reference past U+10FFFF as written instead of throwing (#352)", () => {
    const vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nit&#39;s &#x110000; &#1114112; &#x1F600;\n";
    const { cues } = parseCaptions(vtt);
    expect(cues[0].text).toBe("it's &#x110000; &#1114112; \u{1F600}");
  });

  it("strips WebVTT voice, class, language and timestamp tags but keeps a bare < and >", () => {
    const vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n"
      + "<v Roger Bingham><c.yellow.bg_blue>if</c> x < y</v> <00:00:00.500><lang en-US>and y > z</lang> <c.a b>kept</c>\n";
    const { cues } = parseCaptions(vtt);
    expect(cues[0].text).toBe("if x < y and y > z <c.a b>kept");
  });

  /*
   * Each payload made the old one-regex parsers rescan the rest of the file
   * from every `<`: minutes of a blocked server at this size. A linear parser
   * finishes in milliseconds, so the bound is loose enough for a slow runner.
   */
  const hostile: [string, string][] = [
    ["timed text with no >", "<p".repeat(200_000)],
    ["timed text with no closing tag", "<p>".repeat(200_000)],
    ["a timed-text cue full of unclosed <", '<p t="0" d="1">' + "<".repeat(400_000) + "</p>"],
    ["WebVTT voice tags with no >", "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n" + "<v ".repeat(200_000)],
    ["WebVTT lang tags with no >", "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n" + "<lang ".repeat(200_000)],
    ["WebVTT class tags broken by a space", "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n" + "<c.".repeat(200_000) + " >"],
  ];
  for (const [label, payload] of hostile) {
    it(`parses ${label} in linear time`, () => {
      const started = performance.now();
      parseCaptions(payload);
      expect(performance.now() - started).toBeLessThan(2000);
    });
  }
});

describe("formatTimestamp", () => {
  it("formats sub-hour durations as H:MM:SS", () => {
    expect(formatTimestamp(4500)).toBe("0:00:04");
    expect(formatTimestamp(62000)).toBe("0:01:02");
  });

  it("formats durations over an hour", () => {
    expect(formatTimestamp(3661000)).toBe("1:01:01");
  });
});

describe("cuesToText", () => {
  it("joins cues into one timestamped line each", () => {
    const { cues } = parseCaptions(WEBVTT_SAMPLE);
    const text = cuesToText(cues);
    expect(text).toBe(
      "[0:00:01] Hello and welcome to lecture seven.\n" +
        "[0:00:04] Today we'll cover pinch-off in a MOSFET.\n" +
        "[0:01:02] Any questions so far?"
    );
  });
});

describe("paginateText", () => {
  const text = "0123456789";

  it.each([
    ["returns the whole text untruncated when it fits", 0, 100, text, false, null],
    ["truncates and reports the next offset when it doesn't fit", 0, 4, "0123", true, 4],
    ["resumes from a given offset", 4, 4, "4567", true, 8],
    ["reaches the end with no next offset", 8, 4, "89", false, null],
  ])("%s", (_, offset, limit, window, truncated, nextOffset) => {
    expect(paginateText(text, offset, limit)).toEqual({ window, truncated, nextOffset, totalChars: 10 });
  });
});

describe("caption named references", () => {
  function readFormats(body: string) {
    const inputs = [
      ["vtt", "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n" + body + "\n"],
      ["srt", "1\n00:00:01,000 --> 00:00:02,000\n" + body + "\n"],
      ["timedtext", '<timedtext><text start="1" dur="1">' + body + "</text></timedtext>"],
    ] as const;
    return inputs.map(([format, raw]) => {
      const parsed = parseCaptions(raw);
      expect(parsed.format).toBe(format);
      expect(parsed.cues).toHaveLength(1);
      const cue = parsed.cues[0];
      expect([cue.startMs, cue.endMs]).toEqual([1000, 2000]);
      return cue.text;
    });
  }

  it("keeps unsupported named references as written in every format", () => {
    const literal = "Literal: &constructor; &CONSTRUCTOR; &unlisted;";
    const inherited = ("Literal: " + String(Object) + " " + String(Object) + " &unlisted;").replace(/\s+/g, " ");
    const observed = readFormats(literal).map(text =>
      text === literal ? "preserved" : text === inherited ? "inherited" : "unexpected");
    expect(observed.join("|")).toBe("preserved|preserved|preserved");
  });

  it("retains supported names, numeric references and single-pass decoding", () => {
    const body = "A &amp; &LT; &gt; &quot; &apos; &nbsp; &#39; &#x41; &unlisted; &amp;lt;";
    const expected = "A & < > \" ' ' A &unlisted; &lt;";
    expect(readFormats(body)).toEqual([expected, expected, expected]);
  });
});
