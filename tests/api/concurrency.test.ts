import { describe, it, expect, vi } from "vitest";
import { BackgroundJob, ConcurrencyLimiter } from "../../src/api/concurrency.js";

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

  it("skips work cancelled during slot handoff and lets the next waiter run", async () => {
    const limiter = new ConcurrencyLimiter(1);
    const gate = deferred();
    const holder = limiter.run(() => gate.promise);
    const controller = new AbortController();
    const reason = new Error("cancelled during handoff");
    const cancelledJob = vi.fn(async () => "ran the cancelled job");
    const nextJob = vi.fn(async () => "next");
    const cancelled = limiter.run(cancelledJob, controller.signal);
    const next = limiter.run(nextJob);
    const settled = Promise.allSettled([holder, cancelled, next]);
    expect(limiter.queued).toBe(2);

    let queuedAtAbort: number | undefined;
    let cancelledCallsAtAbort: number | undefined;
    gate.resolve();
    // The holder's continuation grants the slot first, queuing the cancelled
    // job's continuation after this microtask.
    queueMicrotask(() => {
      queuedAtAbort = limiter.queued;
      cancelledCallsAtAbort = cancelledJob.mock.calls.length;
      controller.abort(reason);
    });

    const [holderResult, , nextResult] = await settled;
    expect(queuedAtAbort).toBe(1);
    expect(cancelledCallsAtAbort).toBe(0);
    await expect(cancelled).rejects.toBe(reason);
    expect(cancelledJob).not.toHaveBeenCalled();
    expect(holderResult).toEqual({ status: "fulfilled", value: undefined });
    expect(nextResult).toEqual({ status: "fulfilled", value: "next" });
    expect(nextJob).toHaveBeenCalledOnce();
    expect(limiter.queued).toBe(0);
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

describe("ConcurrencyLimiter background jobs", () => {
  /** A limiter of one whose only slot is held until `release()`. */
  function held() {
    const limiter = new ConcurrencyLimiter(1);
    const gate = deferred();
    const holder = limiter.run(async () => { await gate.promise; });
    return { limiter, release: async () => { gate.resolve(); await holder; } };
  }

  it("starts every normal job before any background one, whoever asked first", async () => {
    const { limiter, release } = held();
    const order: string[] = [];
    const jobs = [
      limiter.run(async () => { order.push("background-1"); }, undefined, new BackgroundJob()),
      limiter.run(async () => { order.push("normal-1"); }),
      limiter.run(async () => { order.push("background-2"); }, undefined, new BackgroundJob()),
      limiter.run(async () => { order.push("normal-2"); }),
    ];
    expect(limiter.queued).toBe(4);

    await release();
    await Promise.all(jobs);

    expect(order).toEqual(["normal-1", "normal-2", "background-1", "background-2"]);
  });

  it("moves a background job to the normal queue, behind what already asked, when it is raised", async () => {
    const { limiter, release } = held();
    const order: string[] = [];
    const wanted = new BackgroundJob();
    const jobs = [
      limiter.run(async () => { order.push("background"); }, undefined, new BackgroundJob()),
      limiter.run(async () => { order.push("wanted"); }, undefined, wanted),
      limiter.run(async () => { order.push("normal"); }),
    ];

    wanted.raise();
    await release();
    await Promise.all(jobs);

    expect(order).toEqual(["normal", "wanted", "background"]);
  });

  it("runs a job raised before it asked as a normal one", async () => {
    const { limiter, release } = held();
    const order: string[] = [];
    const early = new BackgroundJob();
    early.raise();
    const jobs = [
      limiter.run(async () => { order.push("other"); }, undefined, new BackgroundJob()),
      limiter.run(async () => { order.push("early"); }, undefined, early),
    ];

    await release();
    await Promise.all(jobs);

    expect(order).toEqual(["early", "other"]);
  });

  it("starts a background job at once when a slot is free, and ignores a raise once it has run", async () => {
    const limiter = new ConcurrencyLimiter(2);
    const job = new BackgroundJob();

    await expect(limiter.run(async () => "ran", undefined, job)).resolves.toBe("ran");

    expect(() => job.raise()).not.toThrow();
    expect(limiter.inFlight).toBe(0);
  });

  it("never runs more than max jobs at once, background or not", async () => {
    const limiter = new ConcurrencyLimiter(3);
    let running = 0;
    let peak = 0;
    const gates = Array.from({ length: 9 }, () => deferred());
    const jobs = gates.map((gate, i) =>
      limiter.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await gate.promise;
        running--;
      }, undefined, i % 2 ? new BackgroundJob() : undefined),
    );
    for (const gate of gates) {
      await Promise.resolve();
      gate.resolve();
    }
    await Promise.all(jobs);

    expect(peak).toBe(3);
    expect(limiter.inFlight).toBe(0);
    expect(limiter.queued).toBe(0);
  });

  it("lets a waiting background job leave the queue when its caller aborts", async () => {
    const { limiter, release } = held();
    const controller = new AbortController();
    const job = vi.fn(async () => "ran");
    const waiting = limiter.run(job, controller.signal, new BackgroundJob());
    expect(limiter.queued).toBe(1);

    controller.abort(new Error("gone"));

    await expect(waiting).rejects.toThrow("gone");
    expect(limiter.queued).toBe(0);
    await release();
    expect(job).not.toHaveBeenCalled();
    expect(limiter.inFlight).toBe(0);
  });

  it("lets a raised job leave the queue when its caller aborts", async () => {
    const { limiter, release } = held();
    const controller = new AbortController();
    const wanted = new BackgroundJob();
    const waiting = limiter.run(async () => "ran", controller.signal, wanted);
    wanted.raise();

    controller.abort(new Error("gone"));

    await expect(waiting).rejects.toThrow("gone");
    expect(limiter.queued).toBe(0);
    await release();
  });
});
