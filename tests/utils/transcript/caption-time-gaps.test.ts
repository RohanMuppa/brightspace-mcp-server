import { describe, expect, it, vi } from "vitest";
import { parseCaptions } from "../../../src/utils/transcript/captions.js";
import type { CaptionFormat, TranscriptCue } from "../../../src/utils/transcript/captions.js";
import { registerGetVideoTranscript } from "../../../src/tools/get-video-transcript.js";
import type { FetchLike } from "../../../src/utils/transcript/types.js";
import { parse, toolHandler } from "../../tools/tool-fixtures.js";

const cue = (startMs: number, endMs: number, text: string): TranscriptCue => ({ startMs, endMs, text });
const rendered = (format: CaptionFormat, ...cues: TranscriptCue[]) => JSON.stringify({ format, cues });
const snapshot = (raw: string) => JSON.stringify(parseCaptions(raw));

const gapVtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSynthetic phrase\n\n"
  + "00:00:03.000 --> 00:00:04.000\nSynthetic phrase\n";
const gapSrt = "1\n00:00:01,000 --> 00:00:02,000\nSynthetic suffix\n\n"
  + "2\n00:00:08,000 --> 00:00:09,000\nsuffix\n";
const gapTimed = '<timedtext><p t="1000" d="1000">Synthetic</p>'
  + '<p t="5000" d="1000">Synthetic extension</p></timedtext>';
const reverseVtt = "WEBVTT\n\n00:00:04.000 --> 00:00:05.000\nSynthetic phrase\n\n"
  + "00:00:01.000 --> 00:00:02.000\nSynthetic phrase\n";
const rollingVtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSynthetic\n\n"
  + "00:00:02.000 --> 00:00:03.000\nSynthetic extension\n\n"
  + "00:00:02.500 --> 00:00:03.500\nextension\n\n"
  + "00:00:03.000 --> 00:00:04.000\nNext cue\n";

const directUrl = "https://fixture.kaltura.invalid/watch?wid=_123&entry_id=fixture_entry";
const api = "https://cdnapisec.kaltura.com/api_v3/service";
const routes = [
  api + "/session/action/startWidgetSession?widgetId=_123&format=1",
  api + "/caption_captionasset/action/list?format=1&ks=fixture-ks&filter:entryIdEqual=fixture_entry",
  api + "/caption_captionasset/action/serve?ks=fixture-ks&captionAssetId=fixture-cap",
  api + "/media/action/get?ks=fixture-ks&entryId=fixture_entry",
];

async function readTranscript(caption: string, offset = 0, maxChars = 12000) {
  const replies = [
    { ks: "fixture-ks" },
    { objects: [{ id: "fixture-cap", languageCode: "en", isDefault: true }] },
    caption,
    { name: "Synthetic caption fixture", duration: 20 },
  ];
  const fetcher = vi.fn(async (url: string) => {
    const index = routes.indexOf(url);
    if (index < 0) throw new Error("Unexpected synthetic provider request");
    const value = replies[index];
    return {
      ok: true, status: 200, json: async () => value,
      text: async () => typeof value === "string" ? value : JSON.stringify(value),
    };
  });
  const get = vi.fn(async () => { throw new Error("Unexpected Brightspace read"); });
  const call = toolHandler(registerGetVideoTranscript, { origin: "https://fixture.invalid", get }, fetcher as FetchLike);
  const result = await call({ videoUrl: directUrl, offset, maxChars });
  expect(result.isError).not.toBe(true);
  expect(get.mock.calls).toEqual([]);
  expect(fetcher.mock.calls).toEqual(routes.map(url => [url]));
  return parse(result);
}

const gapText = "[0:00:01] Synthetic phrase\n[0:00:03] Synthetic phrase";
const rolledText = "[0:00:01] Synthetic extension\n[0:00:03] Next cue";
function toolPage(text: string, cueCount: number, offset = 0, maxChars = 12000) {
  const truncated = offset + maxChars < text.length;
  return {
    videoUrl: directUrl, platform: "kaltura", hasTranscript: true,
    title: "Synthetic caption fixture", durationSeconds: 20,
    language: "en", captionFormat: "vtt", cueCount,
    transcript: text.slice(offset, offset + maxChars), truncated,
    nextOffset: truncated ? offset + maxChars : null, totalChars: text.length,
  };
}

describe("caption repeats with known separate intervals", () => {
  it("retains identical WebVTT text after a pause", () => {
    expect(snapshot(gapVtt)).toBe(rendered("vtt", cue(1000, 2000, "Synthetic phrase"), cue(3000, 4000, "Synthetic phrase")));
  });
  it("retains an SRT suffix spoken in a separate cue window", () => {
    expect(snapshot(gapSrt)).toBe(rendered("srt", cue(1000, 2000, "Synthetic suffix"), cue(8000, 9000, "suffix")));
  });
  it("does not merge a later timed-text extension back to an earlier timestamp", () => {
    expect(snapshot(gapTimed)).toBe(rendered("timedtext", cue(1000, 2000, "Synthetic"), cue(5000, 6000, "Synthetic extension")));
  });
  it("retains reverse-ordered disjoint cues in file order", () => {
    expect(snapshot(reverseVtt)).toBe(rendered("vtt", cue(4000, 5000, "Synthetic phrase"), cue(1000, 2000, "Synthetic phrase")));
  });
  it("returns separate timestamped repeated text through the registered transcript tool", async () => {
    expect(JSON.stringify(await readTranscript(gapVtt))).toBe(JSON.stringify(toolPage(gapText, 2)));
  });
  it("retains exact contiguous and overlapping rolling normalization", () => {
    expect(snapshot(rollingVtt)).toBe(rendered("vtt", cue(1000, 3000, "Synthetic extension"), cue(3000, 4000, "Next cue")));
  });
  it("takes a gap of a millisecond for rounding, not for a pause", () => {
    const raw = "1\n00:00:01,000 --> 00:00:02,000\nSynthetic phrase\n\n2\n00:00:02,001 --> 00:00:03,000\nSynthetic phrase\n";
    expect(snapshot(raw)).toBe(rendered("srt", cue(1000, 2000, "Synthetic phrase")));
  });
  it("merges a line that rolls on after a short hold of the same line", () => {
    const raw = "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nFirst line\n\n"
      + "00:00:03.000 --> 00:00:03.010\nFirst line\n\n00:00:03.010 --> 00:00:05.000\nFirst line\nsecond line\n";
    expect(snapshot(raw)).toBe(rendered("vtt", cue(1000, 5000, "First line second line")));
  });
  it("keeps one of three equal cues that touch each other", () => {
    const raw = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSynthetic\n\n"
      + "00:00:02.000 --> 00:00:03.000\nSynthetic\n\n00:00:03.000 --> 00:00:04.000\nSynthetic\n";
    expect(snapshot(raw)).toBe(rendered("vtt", cue(1000, 2000, "Synthetic")));
  });
  it("does not infer a gap from a missing or zero timed-text duration", () => {
    const raw = '<timedtext><p t="1000">Synthetic</p><p t="5000" d="0">Synthetic extension</p>'
      + '<p t="6000" d="1000">Next cue</p></timedtext>';
    expect(snapshot(raw)).toBe(rendered("timedtext", cue(1000, 5000, "Synthetic extension"), cue(6000, 7000, "Next cue")));
  });
  it("does not take a repeat without a duration for proof of when the line ended", () => {
    const raw = '<timedtext><p t="1000">A line</p><p t="5000">A line</p><p t="9000" d="1000">A line</p></timedtext>';
    expect(snapshot(raw)).toBe(rendered("timedtext", cue(1000, 1000, "A line")));
  });
  it("retains existing normalization for inverted or nonfinite parser times", () => {
    const inverted = "WEBVTT\n\n00:00:04.000 --> 00:00:02.000\nSynthetic\n\n"
      + "00:00:06.000 --> 00:00:07.000\nSynthetic extension\n";
    expect(snapshot(inverted)).toBe(rendered("vtt", cue(4000, 7000, "Synthetic extension")));
    const hours = "9".repeat(310);
    const unrepresentable = "WEBVTT\n\n" + hours + ":00:00.000 --> " + hours + ":00:01.000\nSynthetic\n\n"
      + "00:00:06.000 --> 00:00:07.000\nSynthetic extension\n";
    expect(parseCaptions(unrepresentable).cues).toEqual([cue(Infinity, 7000, "Synthetic extension")]);
  });
  it("retains exact registered tool metadata and pagination for rolling cues", async () => {
    const first = await readTranscript(rollingVtt, 0, 24);
    expect(first).toStrictEqual(toolPage(rolledText, 2, 0, 24));
    const second = await readTranscript(rollingVtt, first.nextOffset, 100);
    expect(second).toStrictEqual(toolPage(rolledText, 2, 24, 100));
    expect(first.transcript + second.transcript).toBe(rolledText);
  });
});
