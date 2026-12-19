import { describe, it, expect } from "vitest";
import { matchesModifiedSince } from "../../src/utils/modified-since.js";

describe("matchesModifiedSince", () => {
  const cutoff = new Date("2026-09-15T00:00:00.000Z");

  it.each([
    ["matches a timestamp at exactly the cutoff", "2026-09-15T00:00:00.000Z", true],
    ["matches a timestamp after the cutoff", "2026-09-20T00:00:00.000Z", true],
    ["excludes a timestamp before the cutoff", "2026-09-01T00:00:00.000Z", false],
    ["includes a null timestamp rather than dropping it", null, true],
    ["includes an undefined timestamp rather than dropping it", undefined, true],
    ["includes an unparseable timestamp rather than dropping it", "not-a-date", true],
  ])("%s", (_, timestamp, expected) => {
    expect(matchesModifiedSince(timestamp, cutoff)).toBe(expected);
  });

  it.each([true, 42])("keeps a non-string timestamp (%s) rather than interpreting it as epoch time", (timestamp) => {
    expect(matchesModifiedSince(timestamp, cutoff)).toBe(true);
  });

  it("compares across timezone offsets correctly", () => {
    // 2026-09-15T02:00:00+02:00 is 2026-09-15T00:00:00Z — exactly the cutoff.
    expect(matchesModifiedSince("2026-09-15T02:00:00+02:00", cutoff)).toBe(true);
    // One second earlier in UTC terms should not match.
    expect(matchesModifiedSince("2026-09-15T01:59:59+02:00", cutoff)).toBe(false);
  });
});
