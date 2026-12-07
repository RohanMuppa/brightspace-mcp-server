/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

/**
 * Caps how many async jobs are in flight at once. Waiting jobs start in the
 * order they asked, each as soon as a slot frees.
 *
 * The API client puts every Brightspace request behind one of these, so a tool
 * can start all of its requests at once with `Promise.all` and the client
 * spreads them out. A tool never needs its own pool to stay polite.
 */
export class ConcurrencyLimiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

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
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.active >= this.max) await this.waitForSlot(signal);
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      // A waiter inherits this slot, so `active` stays put; otherwise the slot is freed.
      if (next) next();
      else this.active--;
    }
  }

  private waitForSlot(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        // Granted already: the slot is this caller's, and its own code sees the abort.
        const at = this.waiting.indexOf(grant);
        if (at === -1) return;
        this.waiting.splice(at, 1);
        reject(signal!.reason);
      };
      this.waiting.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Jobs running now. */
  get inFlight(): number {
    return this.active;
  }

  /** Jobs waiting for a slot. */
  get queued(): number {
    return this.waiting.length;
  }
}
