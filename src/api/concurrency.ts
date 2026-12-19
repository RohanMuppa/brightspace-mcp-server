/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

/**
 * Marks a job as background work: it waits behind every normal job until
 * someone starts waiting for its result and calls `raise()`, which moves it to
 * the normal queue (at the back, behind what already asked). A job that is
 * running or has run is unaffected, so `raise()` is always safe to call.
 */
export class BackgroundJob {
  private raised = false;
  private onRaise: (() => void) | undefined;

  raise(): void {
    if (this.raised) return;
    this.raised = true;
    this.onRaise?.();
  }

  /** The limiter's hook while the job waits. False when the job was raised already. */
  attach(onRaise: () => void): boolean {
    if (this.raised) return false;
    this.onRaise = onRaise;
    return true;
  }
}

/**
 * Caps how many async jobs are in flight at once. Waiting jobs start in the
 * order they asked, each as soon as a slot frees, except that background jobs
 * (see BackgroundJob) go after every normal one until they are raised.
 *
 * The API client puts every Brightspace request behind one of these, so a tool
 * can start all of its requests at once with `Promise.all` and the client
 * spreads them out. A tool never needs its own pool to stay polite.
 */
export class ConcurrencyLimiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly waitingInBackground: Array<() => void> = [];

  constructor(private readonly max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new RangeError(`ConcurrencyLimiter needs a whole number of at least 1, got ${max}`);
    }
  }

  /**
   * Run `fn` when a slot is free. The slot is released when `fn` settles,
   * however it ends. A caller whose `signal` aborts while it waits leaves the
   * queue and rejects with the signal's reason at once; it never takes a slot.
   */
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal, background?: BackgroundJob): Promise<T> {
    signal?.throwIfAborted();
    if (this.active >= this.max) await this.waitForSlot(signal, background);
    else this.active++;
    try {
      // A grant removes the waiting abort listener before this continuation runs.
      // Skip cancelled work here, but let finally release the reserved slot.
      signal?.throwIfAborted();
      return await fn();
    } finally {
      const next = this.waiting.shift() ?? this.waitingInBackground.shift();
      // A waiter inherits this slot, so `active` stays put; otherwise the slot is freed.
      if (next) next();
      else this.active--;
    }
  }

  private waitForSlot(signal?: AbortSignal, background?: BackgroundJob): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        // Granted already: the slot is this caller's, and its own code sees the abort.
        for (const queue of [this.waiting, this.waitingInBackground]) {
          const at = queue.indexOf(grant);
          if (at === -1) continue;
          queue.splice(at, 1);
          reject(signal!.reason);
          return;
        }
      };
      const inBackground = background?.attach(() => {
        const at = this.waitingInBackground.indexOf(grant);
        if (at === -1) return;
        this.waitingInBackground.splice(at, 1);
        this.waiting.push(grant);
      });
      (inBackground ? this.waitingInBackground : this.waiting).push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Jobs running now. */
  get inFlight(): number {
    return this.active;
  }

  /** Jobs waiting for a slot. */
  get queued(): number {
    return this.waiting.length + this.waitingInBackground.length;
  }
}
