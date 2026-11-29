/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { randomBytes } from "node:crypto";
import type { AuthProcessError } from "../auth/auth-runner.js";
import { log } from "../utils/logger.js";

/** How many approval waits can be parked at once. The oldest is dropped past this. */
export const MAX_PARKED_APPROVALS = 32;

/** A sign-in approval that a 2026-07-28 tool call stopped to ask the client about. */
export interface ParkedApproval {
  /**
   * The tool call that parked it, as its name and arguments (see callKey): a
   * retry for another tool, or the same tool with other arguments, cannot take it.
   */
  call: string;
  /** What that call was answered with: the one that carries the approval number. */
  first: AuthProcessError;
  /** When the original call's single budget ends (epoch ms). */
  deadline: number;
  /**
   * Ends the hold that keeps the sign-in alive while the client is asked
   * (AuthRunner.holdApproval). Called when the entry is taken, expires or is dropped.
   */
  release?: () => void;
}

const PREFIX = "bsa1.";

/**
 * Remembers, in the long-lived runtime, the sign-in approvals that 2026-07-28
 * tool calls stopped on.
 *
 * On that revision a server cannot ask its client a question mid-call. The
 * tool answers "input required" instead and the client calls it again with
 * the user's answer. The runtime builds a new server for every request, so
 * what the retry needs (the sign-in error that carries the number, and when
 * the original call's budget ends) is kept here, under a random id the client
 * echoes back as the round's `requestState`.
 *
 * - **The id is a key, not state.** It is 192 random bits and means nothing
 *   without this map, so a client that edits it gets "unknown", never
 *   someone else's wait.
 * - **One use.** `take` removes the entry, so a replayed retry finds nothing.
 * - **Bounded and expiring.** An entry ends with the original call's budget,
 *   and at most MAX_PARKED_APPROVALS are held.
 * - **Holds no credential.** The error text is the approval number and plain words.
 *
 * Why: #498, phase 2 step 3.
 */
export class ApprovalRounds {
  private readonly parked = new Map<string, ParkedApproval>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly max: number = MAX_PARKED_APPROVALS,
  ) {}

  /** Park a wait. Returns the id to hand the client as `requestState`. */
  park(approval: ParkedApproval): string {
    this.prune();
    while (this.parked.size >= this.max) {
      const oldest = this.parked.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
      // Neither an id nor a number: only that a wait was given up for room.
      log("WARN", `Too many sign-in approvals are waiting on their clients (${this.max}); dropped the oldest. Its retry will start over.`);
    }
    const id = `${PREFIX}${randomBytes(24).toString("base64url")}`;
    this.parked.set(id, approval);
    return id;
  }

  /**
   * The wait parked under `id` by `call`, removed, or undefined when the id
   * is unknown, already used, expired, or was parked by a different call.
   */
  take(id: unknown, call: string): ParkedApproval | undefined {
    this.prune();
    if (typeof id !== "string") return undefined;
    const approval = this.parked.get(id);
    if (!approval || approval.call !== call) return undefined;
    this.parked.delete(id);
    approval.release?.();
    return approval;
  }

  /** How many waits are parked (tests). */
  get size(): number {
    this.prune();
    return this.parked.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [id, approval] of this.parked) if (approval.deadline <= now) this.drop(id);
  }

  private drop(id: string): void {
    this.parked.get(id)?.release?.();
    this.parked.delete(id);
  }
}

/**
 * What identifies a tool call across its rounds: the tool's name and its
 * arguments, which a retry repeats unchanged. A retry that names another tool
 * or other arguments is not the call that parked the wait, so it starts over.
 * Keys are sorted, so the order a client writes them in does not matter.
 */
export function callKey(tool: string, args: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
    }
    return value;
  };
  return `${tool}\0${JSON.stringify(canonical(args ?? {}))}`;
}
