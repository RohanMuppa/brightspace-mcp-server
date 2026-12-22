import { describe, expect, it } from "vitest";
import { buildIcs, escapeIcsText, foldIcsLine, icsUid, type IcsEvent } from "../../src/utils/ics.js";

const NOW = new Date("2026-09-02T12:00:00.000Z");

const event = (overrides: Partial<IcsEvent> = {}): IcsEvent => ({
  uid: "assignment-101-9@brightspace.example.edu",
  summary: "Homework 1 (CS 180)",
  start: new Date("2026-09-05T03:59:00.000Z"),
  description: "Course: CS 180",
  url: "https://brightspace.example.edu/d2l/lms/dropbox/user/folder_submit_files.d2l?db=9&grpid=0&ou=101",
  ...overrides,
});

const build = (events: IcsEvent[], options: Partial<Parameters<typeof buildIcs>[1]> = {}) =>
  buildIcs(events, { now: NOW, calendarName: "Brightspace due dates", ...options });

/** RFC 5545 section 3.1: a CRLF followed by one space or tab is a fold, not a line break. */
const unfold = (ics: string): string[] => ics.replace(/\r\n[ \t]/g, "").split("\r\n").filter((line) => line !== "");

describe("escapeIcsText", () => {
  it("escapes backslash, semicolon, comma and newlines (RFC 5545 3.3.11)", () => {
    expect(escapeIcsText("a\\b;c,d\ne")).toBe("a\\\\b\\;c\\,d\\ne");
    expect(escapeIcsText("one\r\ntwo\rthree")).toBe("one\\ntwo\\nthree");
  });

  it("drops control characters that cannot appear in a text value", () => {
    expect(escapeIcsText("a\u0000b\u0007c\u007fd")).toBe("abcd");
  });

  it("keeps tabs and non-ASCII text as they are", () => {
    expect(escapeIcsText("tab\there é中")).toBe("tab\there é中");
  });
});

describe("foldIcsLine", () => {
  it("leaves a short line alone", () => {
    expect(foldIcsLine("SUMMARY:short")).toBe("SUMMARY:short");
  });

  it("keeps exact fold positions and UTF-8 bytes across mixed text and lone surrogates", () => {
    const first = `SUMMARY:${"x".repeat(61)}é中`; // 74 bytes; the next emoji needs four.
    const middle = `😀${"y".repeat(67)}`;
    const folded = foldIcsLine(`${first}${middle}\ud800z\udc00 tail`);
    expect(folded).toBe(`${first}\r\n ${middle}\ud800\r\n z\udc00 tail`);
    expect(Buffer.from(folded, "utf8")).toEqual(
      Buffer.from(`${first}\r\n ${middle}\ufffd\r\n z\ufffd tail`, "utf8")
    );
  });

  it("folds at 75 octets, continuing each line with one space", () => {
    const folded = foldIcsLine(`SUMMARY:${"x".repeat(200)}`);
    const lines = folded.split("\r\n");
    expect(lines.length).toBeGreaterThan(2);
    for (const line of lines) expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
    for (const line of lines.slice(1)) expect(line.startsWith(" ")).toBe(true);
    expect(folded.replace(/\r\n /g, "")).toBe(`SUMMARY:${"x".repeat(200)}`);
  });

  it("counts octets, not characters, and never splits a multi-byte character", () => {
    const text = `SUMMARY:${"中文\u{1f600}".repeat(40)}`;
    const folded = foldIcsLine(text);
    const lines = folded.split("\r\n");
    for (const line of lines) {
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
      expect(line).not.toContain("�");
    }
    expect(folded.replace(/\r\n /g, "")).toBe(text);
  });
});

describe("icsUid", () => {
  it("is the same for the same item and differs by type, course, item and school", () => {
    const base = icsUid("https://brightspace.example.edu", "assignment", 101, 9);
    expect(icsUid("https://brightspace.example.edu/", "assignment", 101, 9)).toBe(base);
    expect(base).toBe("assignment-101-9@brightspace.example.edu");
    expect(icsUid("https://brightspace.example.edu", "quiz", 101, 9)).not.toBe(base);
    expect(icsUid("https://brightspace.example.edu", "assignment", 102, 9)).not.toBe(base);
    expect(icsUid("https://brightspace.example.edu", "assignment", 101, 10)).not.toBe(base);
    expect(icsUid("https://other.example.edu", "assignment", 101, 9)).not.toBe(base);
  });

  it("falls back to a fixed host for a base URL that does not parse", () => {
    expect(icsUid("not a url", "quiz", 1, 2)).toBe("quiz-1-2@brightspace.invalid");
  });
});

describe("buildIcs", () => {
  it("is a CRLF-terminated VCALENDAR with the required properties", () => {
    const ics = build([event()]);
    expect(ics.endsWith("\r\n")).toBe(true);
    expect(ics).not.toMatch(/[^\r]\n/);
    const lines = unfold(ics);
    expect(lines[0]).toBe("BEGIN:VCALENDAR");
    expect(lines.at(-1)).toBe("END:VCALENDAR");
    expect(lines).toContain("VERSION:2.0");
    expect(lines.some((line) => /^PRODID:-\/\/brightspace-mcp-server\/\//.test(line))).toBe(true);
    expect(lines).toContain("CALSCALE:GREGORIAN");
    expect(lines).toContain("METHOD:PUBLISH");
    expect(lines).toContain("X-WR-CALNAME:Brightspace due dates");
  });

  it("writes one VEVENT per item with a UTC start, the stable UID, a stamp and a link", () => {
    const lines = unfold(build([event(), event({ uid: "quiz-101-4@brightspace.example.edu", summary: "Quiz (CS 180)" })]));
    expect(lines.filter((line) => line === "BEGIN:VEVENT")).toHaveLength(2);
    expect(lines.filter((line) => line === "END:VEVENT")).toHaveLength(2);
    expect(lines).toContain("UID:assignment-101-9@brightspace.example.edu");
    expect(lines).toContain("UID:quiz-101-4@brightspace.example.edu");
    expect(lines).toContain("DTSTAMP:20260902T120000Z");
    expect(lines).toContain("DTSTART:20260905T035900Z");
    // RFC 5545 requires DTEND to be later than DTSTART; with none, the event ends when it starts.
    expect(lines.some((line) => line.startsWith("DTEND"))).toBe(false);
    expect(lines).toContain("SUMMARY:Homework 1 (CS 180)");
    expect(lines).toContain("URL:https://brightspace.example.edu/d2l/lms/dropbox/user/folder_submit_files.d2l?db=9&grpid=0&ou=101");
    expect(lines).toContain("TRANSP:TRANSPARENT");
  });

  it("gives the same event the same UID and start on every export, with only the stamp moving", () => {
    const first = unfold(build([event()], { now: new Date("2026-09-02T12:00:00Z") }));
    const second = unfold(build([event()], { now: new Date("2026-09-03T08:30:00Z") }));
    const without = (lines: string[]) => lines.filter((line) => !line.startsWith("DTSTAMP"));
    expect(without(second)).toEqual(without(first));
    expect(second).toContain("DTSTAMP:20260903T083000Z");
  });

  it("escapes the summary and description, and folds long lines", () => {
    const ics = build([event({
      summary: "Lab; part 1, 2\\3",
      description: `Line one\nLine two, with a comma; and ${"long ".repeat(40)}`,
    })]);
    for (const physical of ics.split("\r\n")) expect(Buffer.byteLength(physical, "utf8")).toBeLessThanOrEqual(75);
    const lines = unfold(ics);
    expect(lines).toContain("SUMMARY:Lab\\; part 1\\, 2\\\\3");
    const description = lines.find((line) => line.startsWith("DESCRIPTION:"))!;
    expect(description).toContain("Line one\\nLine two\\, with a comma\\; and long long");
  });

  it("cannot be made to inject a property through a title with line breaks", () => {
    const lines = unfold(build([event({ summary: "Hi\r\nATTENDEE:mailto:evil@example.com\r\nEND:VEVENT" })]));
    expect(lines.filter((line) => line.startsWith("ATTENDEE"))).toEqual([]);
    expect(lines.filter((line) => line === "END:VEVENT")).toHaveLength(1);
    expect(lines).toContain("SUMMARY:Hi\\nATTENDEE:mailto:evil@example.com\\nEND:VEVENT");
  });

  it("leaves the URL out when it is not an http or https address", () => {
    expect(unfold(build([event({ url: "javascript:alert(1)" })])).some((line) => line.startsWith("URL:"))).toBe(false);
    expect(unfold(build([event({ url: "https://a.example.edu/x\r\nEND:VEVENT" })])).some((line) => line.startsWith("URL:"))).toBe(false);
  });

  it("adds a display reminder before the due time only when asked", () => {
    expect(build([event()])).not.toContain("VALARM");

    const lines = unfold(build([event({ reminderMinutesBefore: 90 })]));
    const at = lines.indexOf("BEGIN:VALARM");
    expect(at).toBeGreaterThan(lines.indexOf("BEGIN:VEVENT"));
    expect(lines.slice(at, at + 5)).toEqual([
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "DESCRIPTION:Homework 1 (CS 180)",
      "TRIGGER:-PT90M",
      "END:VALARM",
    ]);
    expect(lines.indexOf("END:VALARM")).toBeLessThan(lines.indexOf("END:VEVENT"));
  });

  it("supports a reminder at the due time itself", () => {
    expect(unfold(build([event({ reminderMinutesBefore: 0 })]))).toContain("TRIGGER:PT0S");
  });

  it("marks a partial calendar so the file says so on its own", () => {
    expect(unfold(build([event()], { complete: false }))).toContain("X-BRIGHTSPACE-COMPLETE:FALSE");
    expect(unfold(build([event()], { complete: true }))).toContain("X-BRIGHTSPACE-COMPLETE:TRUE");
  });

  it("refuses to build a calendar with no events, which RFC 5545 does not allow", () => {
    expect(() => build([])).toThrow(/at least one event/i);
  });

  it("refuses an event whose time is not a real instant", () => {
    expect(() => build([event({ start: new Date("nope") })])).toThrow(/start/i);
  });
});
