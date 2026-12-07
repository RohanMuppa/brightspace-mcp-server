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

  /** Run `fn` when a slot is free. The slot is released when `fn` settles, however it ends. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.waiting.push(resolve));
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

  /** Jobs running now. */
  get inFlight(): number {
    return this.active;
  }

  /** Jobs waiting for a slot. */
  get queued(): number {
    return this.waiting.length;
  }
}
