/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import type { ClientCapabilities } from "@modelcontextprotocol/server";
import { AuthProcessError } from "../auth/auth-runner.js";
import { log } from "../utils/logger.js";

/** A way to ask the user, in the chat, to approve a sign-in on their phone. */
export interface ApprovalPrompt {
  /** When the tool call that may need it began (epoch ms): the budget counts from here. */
  startedAt: number;
  /**
   * Resolves true only when the user accepted the prompt. A prompt that is
   * declined, cancelled, aborted or fails resolves false (or rejects, which
   * callers treat the same).
   */
  ask(numberMatch: string | undefined, signal: AbortSignal): Promise<boolean>;
  /**
   * Set instead of relying on `ask` when the client is on protocol revision
   * 2026-07-28, which has no question sent mid-call: the call stops and
   * answers "input required", and the client's retry carries the answer.
   */
  roundTrip?: ApprovalRoundTrip;
}

/** The two halves of the "input required" way to show the approval prompt. */
export interface ApprovalRoundTrip {
  /**
   * Set when this call is the retry of one that asked: the wait it parked, and
   * whether the user accepted. The original call's deadline still applies.
   */
  resume?: { first: AuthProcessError; deadline: number; accepted: boolean; signal: AbortSignal };
  /**
   * Stop this call to ask the client. Records `first` and `deadline`, and
   * returns the error to throw (the tool's wrapper then answers "input
   * required" whatever the tool does with it).
   */
  park(first: AuthProcessError, deadline: number): Error;
}

/**
 * Keeps waiting on the sign-in that is already running, never starting one
 * (AuthRunner.joinApproval). Resolves true when it finishes; rejects when the
 * deadline passes, the signal aborts, or it fails.
 */
export type JoinSignIn = (first: AuthProcessError, options: { deadline: number; signal: AbortSignal }) => Promise<boolean>;

/**
 * The longest one tool call is held open, counted from when the call began,
 * prompt or not. Equal to AuthRunner's CALL_BUDGET_MS: clients commonly time
 * a tool call out at 60 seconds, and a call that prompts is never held longer
 * than one that does not.
 */
export const PROMPT_BUDGET_MS = 55_000;

/**
 * Below this much of the budget left, the prompt is not worth opening: the
 * user could not read it, approve and accept in time. The call is answered
 * with the number, as without a prompt.
 */
export const MIN_PROMPT_MS = 10_000;

/** The prompt text. The number is 1-3 digits, parsed by AuthRunner from a strict marker. */
export function approvalMessage(numberMatch: string | undefined): string {
  const step = numberMatch
    ? `Open Microsoft Authenticator and enter ${numberMatch}`
    : "Approve the sign-in request on your phone (Microsoft Authenticator or Duo)";
  return `${step}, then accept this prompt to continue.`;
}

/**
 * The schema of the prompt: no fields at all. MCP forbids collecting
 * sensitive data in form mode, and this server never asks for a password,
 * authenticator key or code this way (tests/tools/mfa-prompt.test.ts pins it).
 */
export const APPROVAL_SCHEMA = { type: "object" as const, properties: {} };

/**
 * Whether a client can show a form-mode elicitation. An empty `elicitation`
 * object means form mode (a client that supports only URL mode says
 * `{ url: {} }`).
 */
export function supportsFormElicitation(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  if (!elicitation || typeof elicitation !== "object") return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/**
 * The `elicitation` capability from a relay's header, cut down to the two
 * keys that matter, or undefined for anything else. The header comes from a
 * local process holding the bearer token, but is still parsed defensively.
 */
export function parseElicitationHeader(value: string | string[] | undefined): ClientCapabilities | undefined {
  if (typeof value !== "string" || value.length > 200) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const declared = parsed as Record<string, unknown>;
    const elicitation: NonNullable<ClientCapabilities["elicitation"]> = {};
    if (declared.form !== undefined) elicitation.form = {};
    if (declared.url !== undefined) elicitation.url = {};
    return { elicitation };
  } catch {
    return undefined;
  }
}

type Outcome =
  | { from: "retry"; error?: unknown }
  | { from: "prompt"; accepted: boolean }
  | { from: "budget" };

/**
 * Answers the number a call's sign-in was told before, if any (see
 * AuthRunner.toldApproval): the call is a retry of one that carried it.
 */
export type ToldApproval = () => AuthProcessError | undefined;

/**
 * Run a sign-in, and show the in-chat approval prompt on a retry, never on
 * the call that first carries the number.
 *
 * The call that first meets an approval number answers with it at once, as
 * `run` (AuthRunner.run) always has, whether or not its client can show a
 * prompt. **Why:** a client that holds a parallel batch until every call
 * answers kept the number out of the chat for the whole hold, about 50
 * seconds (T3 Code, 2026-11-30), and a 2026-07-28 client kept it until the
 * user answered the prompt.
 *
 * A call made after that number was told (`told` answers it) is the retry the
 * answer asked for. When its client can show a prompt, the prompt opens at
 * once and `join` (AuthRunner.joinApproval) waits on the same background
 * sign-in. It never starts a new one. The call then ends one of four ways:
 *
 * - The sign-in finishes (the user approved, whether or not they touched
 *   the prompt): the prompt is withdrawn and the call succeeds.
 * - The user accepts the prompt: the call keeps waiting on the join.
 * - The user declines or cancels, the prompt fails, or the client never
 *   answers it: the call is answered with the number, exactly as it would
 *   be with no prompt.
 * - The deadline passes: same as above.
 *
 * There is one deadline, PROMPT_BUDGET_MS from the start of the tool call,
 * shared by the prompt and the join. With less than MIN_PROMPT_MS left no
 * prompt opens. Returning aborts the join, and nothing here rejects unhandled.
 */
export async function signInWithApprovalPrompt(
  run: () => Promise<boolean>,
  prompt: ApprovalPrompt | undefined,
  join: JoinSignIn | undefined,
  told?: ToldApproval,
): Promise<boolean> {
  const trip = prompt?.roundTrip;
  if (trip?.resume && join) return resumeApproval(trip.resume, run, join);
  const first = prompt && join ? told?.() : undefined;
  if (!prompt || !join || !first) return run();
  const deadline = prompt.startedAt + PROMPT_BUDGET_MS;
  if (deadline - Date.now() < MIN_PROMPT_MS) return run();
  // 2026-07-28: nothing can be sent mid-call, so stop here and let the
  // client ask. The sign-in carries on in the background.
  if (trip) throw trip.park(first, deadline);
  return awaitApproval(first, prompt, join, deadline);
}

/**
 * The retry of a call that stopped to ask (see ApprovalRoundTrip). The user
 * declined or cancelled: answer with the number, as without a prompt. The user
 * accepted: keep waiting on the same sign-in until the original deadline. When
 * there is nothing left to wait on before then (the sign-in ended, or was
 * given up on while the client was asking), fall back to `run`, which either
 * finds the session signed in or answers as an ordinary call would.
 */
async function resumeApproval(
  resume: NonNullable<ApprovalRoundTrip["resume"]>,
  run: () => Promise<boolean>,
  join: JoinSignIn,
): Promise<boolean> {
  const { first, deadline, accepted, signal } = resume;
  if (!accepted) {
    log("INFO", "The sign-in approval prompt was not accepted; answering with the number in the chat");
    throw first;
  }
  try {
    return await joined(join, first, deadline, signal);
  } catch (error) {
    if (error !== first || signal.aborted || Date.now() >= deadline) throw error;
    return run();
  }
}

async function awaitApproval(first: AuthProcessError, prompt: ApprovalPrompt, join: JoinSignIn, deadline: number): Promise<boolean> {
  const withdrawn = new AbortController();
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<Outcome>((resolve) => {
    budgetTimer = setTimeout(() => resolve({ from: "budget" }), Math.max(0, deadline - Date.now()));
  });
  const retry: Promise<Outcome> = joined(join, first, deadline, withdrawn.signal).then(
    (): Outcome => ({ from: "retry" }),
    (error: unknown): Outcome => ({ from: "retry", error: error ?? new Error("sign-in failed") }),
  );
  let asked: Promise<Outcome>;
  try {
    asked = prompt.ask(first.numberMatch, withdrawn.signal).then(
      (accepted): Outcome => ({ from: "prompt", accepted }),
      (): Outcome => ({ from: "prompt", accepted: false }),
    );
  } catch {
    asked = Promise.resolve<Outcome>({ from: "prompt", accepted: false });
  }
  try {
    let outcome = await Promise.race([retry, asked, budget]);
    if (outcome.from === "prompt" && outcome.accepted) outcome = await Promise.race([retry, budget]);
    if (outcome.from === "retry") {
      if (outcome.error !== undefined) throw outcome.error;
      return true;
    }
    log("INFO", "The sign-in approval prompt was not accepted; answering with the number in the chat");
    throw first;
  } finally {
    clearTimeout(budgetTimer);
    withdrawn.abort();
  }
}

/** `join`, with a synchronous throw turned into a rejection. */
async function joined(join: JoinSignIn, first: AuthProcessError, deadline: number, signal: AbortSignal): Promise<boolean> {
  return join(first, { deadline, signal });
}
