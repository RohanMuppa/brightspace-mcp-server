import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { TokenBucket } from "../../src/api/rate-limiter.js";

describe("TokenBucket", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should consume tokens when bucket has capacity", async () => {
    const bucket = new TokenBucket(10, 3);

    // Should consume immediately without waiting
    await bucket.consume(1);
    expect(bucket.availableTokens).toBe(9);

    await bucket.consume(3);
    expect(bucket.availableTokens).toBe(6);
  });

  it("should allow bursts up to capacity", async () => {
    const bucket = new TokenBucket(10, 3);

    // Consume entire burst capacity
    await bucket.consume(10);
    expect(bucket.availableTokens).toBe(0);
  });

  it("should tryConsume return true when tokens available", () => {
    const bucket = new TokenBucket(10, 3);

    expect(bucket.tryConsume(5)).toBe(true);
    expect(bucket.availableTokens).toBe(5);

    expect(bucket.tryConsume(3)).toBe(true);
    expect(bucket.availableTokens).toBe(2);
  });

  it("should tryConsume return false when bucket empty", () => {
    const bucket = new TokenBucket(10, 3);

    // Drain bucket
    bucket.tryConsume(10);
    expect(bucket.availableTokens).toBe(0);

    // Try to consume more - should fail
    expect(bucket.tryConsume(1)).toBe(false);
    expect(bucket.availableTokens).toBe(0);
  });

  it("should refill tokens over time", () => {
    const bucket = new TokenBucket(10, 3); // 3 tokens per second

    // Drain bucket
    bucket.tryConsume(10);
    expect(bucket.availableTokens).toBe(0);

    // Advance 1 second - should add 3 tokens
    vi.advanceTimersByTime(1000);
    expect(bucket.availableTokens).toBe(3);

    // Advance another 2 seconds - should add 6 more tokens (total 9)
    vi.advanceTimersByTime(2000);
    expect(bucket.availableTokens).toBe(9);

    // Advance another 1 second - should cap at capacity (10)
    vi.advanceTimersByTime(1000);
    expect(bucket.availableTokens).toBe(10);
  });

  it("keeps banked tokens when the system clock moves backwards", () => {
    const bucket = new TokenBucket(2, 1);
    const elapsed = performance.now();
    vi.setSystemTime(Date.now() - 60_000);
    expect(performance.now()).toBe(elapsed);

    expect(bucket.tryConsume(2)).toBe(true);
    vi.advanceTimersByTime(999);
    expect(bucket.tryConsume()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(bucket.tryConsume()).toBe(true);
  });

  it("does not refill early or reschedule a waiter when the system clock moves forwards", async () => {
    const bucket = new TokenBucket(2, 1);
    await bucket.consume(2);
    let ready = false;
    const pending = bucket.consume().then(() => { ready = true; });

    await vi.advanceTimersByTimeAsync(250);
    const elapsed = performance.now();
    vi.setSystemTime(Date.now() + 60_000);
    expect(performance.now()).toBe(elapsed);
    expect(bucket.tryConsume()).toBe(false);

    await vi.advanceTimersByTimeAsync(749);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toBe(true);
    await pending;
    expect(bucket.availableTokens).toBe(0);
  });

  it("should not exceed capacity after refill", () => {
    const bucket = new TokenBucket(10, 5);

    // Consume some tokens
    bucket.tryConsume(5);
    expect(bucket.availableTokens).toBe(5);

    // Advance time far into future - should cap at capacity
    vi.advanceTimersByTime(10000);
    expect(bucket.availableTokens).toBe(10);
  });

  // At each refill rate, check the waiter before and exactly when it has enough tokens.
  for (const { name, rate, drain, left, need, checkAt, readyAt } of [
    { name: "wait when bucket is empty", rate: 2, drain: 10, left: 0, need: 1, checkAt: 0, readyAt: 500 },
    { name: "calculate correct wait time for multiple tokens", rate: 4, drain: 10, left: 0, need: 8, checkAt: 1000, readyAt: 2000 },
    { name: "handle partial token availability correctly", rate: 5, drain: 8, left: 2, need: 5, checkAt: 0, readyAt: 600 },
  ]) {
    it(`should ${name}`, async () => {
      const bucket = new TokenBucket(10, rate);
      await bucket.consume(drain);
      expect(bucket.availableTokens).toBe(left);

      const pending = bucket.consume(need);
      let resolved = false;
      pending.then(() => { resolved = true; });
      await vi.advanceTimersByTimeAsync(checkAt);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(readyAt - checkAt);
      await pending;
      expect(resolved).toBe(true);
    });
  }

  it("paces concurrent waiters instead of releasing them all on one refill", async () => {
    const bucket = new TokenBucket(10, 2); // 2 tokens per second

    const released: number[] = [];
    const all = Promise.all(
      Array.from({ length: 14 }, (_, i) =>
        bucket.consume(1).then(() => {
          released.push(i);
        })
      )
    );

    // The burst goes out at once, then one token accrues every 500 ms.
    for (const [elapsed, count] of [[0, 10], [500, 11], [500, 12], [1000, 14]]) {
      await vi.advanceTimersByTimeAsync(elapsed);
      expect(released).toHaveLength(count);
    }

    await all;
    // Fourteen tokens taken, four accrued during the two seconds of waiting.
    expect(bucket.availableTokens).toBe(0);
  });

  it("never reports a negative balance while waiters are still queued", async () => {
    const bucket = new TokenBucket(2, 1);

    await bucket.consume(2);
    const pending = bucket.consume(2);

    expect(bucket.availableTokens).toBe(0);

    await vi.advanceTimersByTimeAsync(2000);
    await pending;
  });
});
