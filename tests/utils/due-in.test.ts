import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { dueIn } from "../../src/utils/due-in.js";

const NOW = new Date("2026-09-02T12:00:00.000Z");

describe("dueIn", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null for a missing due date", () => {
    expect(dueIn(null)).toBeNull();
    expect(dueIn(undefined)).toBeNull();
    expect(dueIn("")).toBeNull();
  });

  it("returns null for an unparseable due date instead of throwing", () => {
    expect(() => dueIn("not-a-date")).not.toThrow();
    expect(dueIn("not-a-date")).toBeNull();
  });

  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

  it.each([
    ["renders a future date under an hour away in minutes", 15 * minute, "in 15 minutes"],
    ["renders a past date under an hour away in minutes", -5 * minute, "5 minutes ago"],
    ["renders a future date under a day away in hours", 2 * hour, "in 2 hours"],
    ["renders a future date under a week away in days", 3 * day, "in 3 days"],
    ["renders a date a week or more away in weeks", 14 * day, "in 2 weeks"],
  ])("%s", (_, offset, expected) => {
    expect(dueIn(at(offset))).toBe(expected);
  });

  it("renders yesterday and tomorrow using Intl's special-cased day wording", () => {
    expect(dueIn(at(-day))).toBe("yesterday");
    expect(dueIn(at(day))).toBe("tomorrow");
  });

  it("moves up a unit when rounding reaches the next unit's size", () => {
    expect(dueIn(at(59.6 * minute))).toBe("in 1 hour");
    expect(dueIn(at(23.6 * hour))).toBe("tomorrow");
    expect(dueIn(at(6.6 * day))).toBe("next week");
    expect(dueIn(at(-59.6 * minute))).toBe("1 hour ago");
    expect(dueIn(at(-23.6 * hour))).toBe("yesterday");
    expect(dueIn(at(-6.6 * day))).toBe("last week");
  });

  it("keeps the smaller unit just below a boundary", () => {
    expect(dueIn(at(59.4 * minute))).toBe("in 59 minutes");
    expect(dueIn(at(23.4 * hour))).toBe("in 23 hours");
    expect(dueIn(at(6.4 * day))).toBe("in 6 days");
  });

  it("renders a due date at the current instant as this minute", () => {
    expect(dueIn(NOW.toISOString())).toBe("this minute");
  });

  it("accepts an explicit now instead of the system clock", () => {
    const explicitNow = NOW.getTime() - hour;
    expect(dueIn(NOW.toISOString(), explicitNow)).toBe("in 1 hour");
  });
});

