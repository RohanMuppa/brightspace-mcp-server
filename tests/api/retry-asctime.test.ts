import { describe, expect, it, vi } from "vitest";
import { isRetryableFailure, parseRetryAfter, retryAfterMsFrom, withRetry } from "../../src/api/retry.js";
import { RateLimitError } from "../../src/api/errors.js";

const now = Date.UTC(2026, 8, 30, 13, 45, 0);
const legacy = "Wed Sep 30 13:45:30 2026";

describe("legacy Retry-After HTTP dates", () => {
  it("treats a two-digit asctime day as UTC and rounds up", () => {
    expect(parseRetryAfter(legacy, now)).toBe(30);
    expect(parseRetryAfter(legacy, now + 500)).toBe(30);
  });

  it("treats a space-padded or two-digit single day as UTC", () => {
    const earlier = Date.UTC(2026, 9, 2, 13, 45, 0);
    expect(parseRetryAfter("Fri Oct  2 13:45:30 2026", earlier)).toBe(30);
    expect(parseRetryAfter("Fri Oct 02 13:45:30 2026", earlier)).toBe(30);
  });

  it("treats current and past asctime instants as no wait", () => {
    expect(parseRetryAfter("Wed Sep 30 13:45:00 2026", now)).toBeUndefined();
    expect(parseRetryAfter("Wed Sep 30 13:44:59 2026", now)).toBeUndefined();
  });

  it("uses the UTC date's 30-second retry rather than the local timezone", async () => {
    const error = new RateLimitError("/fixture", parseRetryAfter(legacy, now));
    const send = vi.fn(async () => "fixture payload").mockRejectedValueOnce(error);
    const sleep = vi.fn(async (_ms: number) => {});
    const jitter = vi.fn(() => 0.5);
    await expect(withRetry(send, { sleep, jitter, shouldRetry: isRetryableFailure, retryAfterMs: retryAfterMsFrom })).resolves.toBe("fixture payload");
    expect(send).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls).toEqual([[30_000]]);
    expect(jitter).not.toHaveBeenCalled();
  });

  it("keeps the existing fallback for noncanonical and invalid date forms", () => {
    // These are not valid asctime HTTP dates. This change must not tighten,
    // reinterpret or otherwise alter what Date.parse already did with them.
    for (const input of [
      "wed Sep 30 13:45:30 2026",
      "Wed  Sep 30 13:45:30 2026",
      "Fri Oct 2 13:45:30 2026",
      "Wed Sep 31 13:45:30 2026",
      "Thu Sep 30 13:45:30 2026",
      "Wed Sep 30 24:00:00 2026",
      "Wed Sep 30 13:45:30 2026 GMT",
      "2026-09-30T13:45:30Z",
    ]) {
      const seconds = Math.ceil((Date.parse(input) - now) / 1000);
      expect(parseRetryAfter(input, now)).toBe(seconds > 0 ? seconds : undefined);
    }
  });

  it("preserves GMT date and delta-seconds controls", () => {
    expect(parseRetryAfter("Wed, 30 Sep 2026 13:45:30 GMT", now)).toBe(30);
    expect(parseRetryAfter("Wednesday, 30-Sep-26 13:45:30 GMT", now)).toBe(30);
    expect(parseRetryAfter(" 120 ", now)).toBe(120);
    expect(parseRetryAfter("0", now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
    expect(parseRetryAfter("soon", now)).toBeUndefined();
  });
});
