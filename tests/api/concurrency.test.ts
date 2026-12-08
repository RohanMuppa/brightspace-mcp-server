import { describe, it, expect, vi } from "vitest";
import { ConcurrencyLimiter } from "../../src/api/concurrency.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ConcurrencyLimiter", () => {
  it("never runs more than max jobs at once", async () => {
    const limiter = new ConcurrencyLimiter(3);
    let running = 0;
    let peak = 0;
    const gates = Array.from({ length: 10 }, () => deferred());
    const jobs = gates.map((gate) =>
      limiter.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await gate.promise;
        running--;
      }),
    );
    await Promise.resolve();
    expect(limiter.inFlight).toBe(3);
    expect(limiter.queued).toBe(7);
    for (const gate of gates) {
      gate.resolve();
      await Promise.resolve();
    }
    await Promise.all(jobs);
    expect(peak).toBe(3);
    expect(limiter.inFlight).toBe(0);
    expect(limiter.queued).toBe(0);
  });

  it("starts waiting jobs in the order they asked", async () => {
    const limiter = new ConcurrencyLimiter(1);
    const order: number[] = [];
    const first = deferred();
    const jobs = [
      limiter.run(async () => { await first.promise; order.push(0); }),
      limiter.run(async () => { order.push(1); }),
      limiter.run(async () => { order.push(2); }),
    ];
    first.resolve();
    await Promise.all(jobs);
    expect(order).toEqual([0, 1, 2]);
  });

  it("frees the slot when a job throws, and passes the error on", async () => {
    const limiter = new ConcurrencyLimiter(1);
    await expect(limiter.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(limiter.run(async () => "after")).resolves.toBe("after");
    expect(limiter.inFlight).toBe(0);
  });

  it("lets a waiting job leave the queue when its signal aborts, without taking a slot", async () => {
    const limiter = new ConcurrencyLimiter(1);
    const gate = deferred();
    const running = limiter.run(() => gate.promise);
    const controller = new AbortController();
    const order: string[] = [];
    const aborted = limiter.run(async () => { order.push("aborted"); }, controller.signal);
    const next = limiter.run(async () => { order.push("next"); });
    expect(limiter.queued).toBe(2);

    controller.abort(new Error("cancelled"));

    await expect(aborted).rejects.toThrow("cancelled");
    expect(limiter.queued).toBe(1);
    gate.resolve();
    await Promise.all([running, next]);
    expect(order).toEqual(["next"]);
    expect(limiter.inFlight).toBe(0);
  });

  it("does not start a job whose signal is already aborted", async () => {
    const limiter = new ConcurrencyLimiter(2);
    const job = vi.fn(async () => "ran");
    const controller = new AbortController();
    controller.abort(new Error("already"));

    await expect(limiter.run(job, controller.signal)).rejects.toThrow("already");

    expect(job).not.toHaveBeenCalled();
    expect(limiter.inFlight).toBe(0);
  });

  it("ignores an abort that comes after the job has its slot", async () => {
    const limiter = new ConcurrencyLimiter(1);
    const controller = new AbortController();
    const gate = deferred();
    const job = limiter.run(async () => { await gate.promise; return "done"; }, controller.signal);
    controller.abort(new Error("late"));
    gate.resolve();
    await expect(job).resolves.toBe("done");
    expect(limiter.inFlight).toBe(0);
  });

  it("returns what the job returns", async () => {
    await expect(new ConcurrencyLimiter(2).run(async () => 42)).resolves.toBe(42);
  });

  it("rejects a max that is not a whole number of at least 1", () => {
    expect(() => new ConcurrencyLimiter(0)).toThrow(RangeError);
    expect(() => new ConcurrencyLimiter(1.5)).toThrow(RangeError);
  });
});
