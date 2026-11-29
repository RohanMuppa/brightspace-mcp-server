/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { AuthProcessError } from "../auth/auth-runner.js";
import { callKey, type ApprovalRounds } from "./approval-rounds.js";
import { APPROVAL_SCHEMA, approvalMessage, supportsFormElicitation, type ApprovalPrompt } from "./mfa-prompt.js";

/** The key of the one question a round of "input required" asks. */
export const APPROVAL_INPUT_KEY = "approval";

/** Tells the user, mid-call, which MFA challenge to complete. */
export type MfaAnnouncer = (numberMatch: string | undefined) => void;

const announcers = new AsyncLocalStorage<MfaAnnouncer | undefined>();
const prompts = new AsyncLocalStorage<ApprovalPrompt | undefined>();

/**
 * The prompt for the tool call currently running, if its client declared it
 * can show an elicitation (see signInWithApprovalPrompt). It asks only the
 * client that made this call.
 */
export function currentApprovalPrompt(): ApprovalPrompt | undefined {
  return prompts.getStore();
}

/**
 * Run `work` as no request's: with no approval prompt and no announcer.
 * A background task outlives the tool call that started it, so a question or
 * a progress message sent on that call's stream would go nowhere (and a parked
 * approval would never be taken). A sign-in that hits the phone mid-task is
 * answered the way it is for a client that cannot be told: with the approval
 * number in the answer (see AGENTS.md, "could not read it is never none").
 */
export function outsideRequest<T>(work: () => T): T {
  return prompts.run(undefined, () => announcers.run(undefined, work));
}

export interface RelayMfaOptions {
  /**
   * What the calling client declared, when this server never saw it connect:
   * the shared runtime builds a server per request and learns the client's
   * capabilities from the relay's header instead.
   */
  clientCapabilities?: ClientCapabilities;
  /**
   * Where a 2026-07-28 call parks the sign-in approval it stopped to ask
   * about (see ApprovalRounds). Without it, such a call gets no prompt.
   */
  approvalRounds?: ApprovalRounds;
  /**
   * Keeps the running sign-in alive until a deadline while a parked prompt
   * waits for its client (AuthRunner.holdApproval). Returns the release.
   */
  holdApproval?: (deadline: number) => () => void;
}

/**
 * The announcer for the tool call currently running, if its client can be
 * told about an MFA challenge before the call returns. The API client's
 * re-auth hook hands this to AuthRunner.run(), which then keeps the call
 * waiting on the sign-in instead of answering "call this tool again".
 */
export function currentMfaAnnouncer(): MfaAnnouncer | undefined {
  return announcers.getStore();
}

/**
 * The text of the mid-call notice. numberMatch is the 1-3 digit value
 * AuthRunner parsed from a strictly matched marker, never free child output.
 */
function challengeNotice(numberMatch: string | undefined): string {
  const step = numberMatch
    ? `Open Microsoft Authenticator and enter ${numberMatch} within 5 minutes.`
    : "Approve the sign-in request on your phone (Microsoft Authenticator or Duo).";
  return `${step} Waiting for the sign-in to finish…`;
}

/**
 * Make every tool registered on this server from here on announce MFA
 * challenges mid-call.
 *
 * A client that sends a progress token with tools/call can show progress
 * messages while the call is still open, so the challenge goes out as a
 * progress notification on that call. A client that sends none gets no
 * announcer, and its calls keep answering the moment a challenge appears.
 */
export function relayMfaChallenges(server: McpServer, options: RelayMfaOptions = {}): void {
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, callback: (...args: any[]) => unknown) =>
    register(name, config as never, (async (...args: any[]) => {
      // The request context (SDK v2's `ctx`) is always the handler's last argument.
      const ctx = args[args.length - 1];
      const progressToken = ctx?.mcpReq?._meta?.progressToken;
      let progress = 0;
      const announce: MfaAnnouncer | undefined = progressToken === undefined
        ? undefined
        : (numberMatch) => {
            progress += 1;
            void ctx.mcpReq.notify({
              method: "notifications/progress",
              params: { progressToken, progress, message: challengeNotice(numberMatch) },
            }).catch(() => {});
          };
      const modern = ctx?.mcpReq?.envelope?.[PROTOCOL_VERSION_META_KEY] !== undefined;
      const parking: Parking = {};
      const prompt = modern
        // Handlers are (args, ctx) for a tool with an input schema, and (ctx) for one without.
        ? roundTripPromptFor(options, ctx, callKey(name, args.length > 1 ? args[0] : {}), parking, Date.now())
        : approvalPromptFor(server, options, ctx, Date.now());
      let outcome: { value: unknown } | { error: unknown };
      try {
        outcome = { value: await prompts.run(prompt, () => announcers.run(announce, () => callback(...args))) };
      } catch (error) {
        outcome = { error };
      }
      // The call stopped to ask the client (2026-07-28). Whatever the tool made
      // of the sign-in error on its way out, the answer is the question.
      if (parking.requestState !== undefined) {
        return inputRequired({
          inputRequests: {
            [APPROVAL_INPUT_KEY]: inputRequired.elicit({
              message: approvalMessage(parking.first?.numberMatch),
              requestedSchema: APPROVAL_SCHEMA,
            }),
          },
          requestState: parking.requestState,
        });
      }
      if ("error" in outcome) throw outcome.error;
      return outcome.value;
    }) as never)) as typeof server.registerTool;
}

/** What a 2026-07-28 call recorded when its sign-in stopped to ask the client. */
interface Parking {
  first?: AuthProcessError;
  requestState?: string;
}

/**
 * The approval prompt for a 2026-07-28 call: "input required" instead of a
 * question sent mid-call, which that revision does not have. Undefined when
 * the client did not declare form-mode elicitation on this request (read from
 * the request's own `_meta`, never from the relay's header or an initialize
 * this server never saw), or when there is nowhere to park the wait.
 *
 * On a retry, `resume` carries the parked wait back: found by the id the
 * client echoed as `requestState`, only for the tool that parked it, and used
 * once. An unknown or expired id gives a plain first call.
 */
function roundTripPromptFor(
  options: RelayMfaOptions,
  ctx: any,
  call: string,
  parking: Parking,
  startedAt: number,
): ApprovalPrompt | undefined {
  const rounds = options.approvalRounds;
  const capabilities: ClientCapabilities | undefined = ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY];
  if (!rounds || !supportsFormElicitation(capabilities)) return undefined;
  const taken = rounds.take(ctx.mcpReq.requestState(), call);
  const answer = inputResponse(ctx.mcpReq.inputResponses, APPROVAL_INPUT_KEY);
  const resume = taken
    ? {
        first: taken.first,
        deadline: taken.deadline,
        accepted: answer.kind === "elicit" && answer.action === "accept",
        signal: ctx.mcpReq.signal as AbortSignal,
      }
    : undefined;
  return {
    startedAt,
    ask: async () => false,
    roundTrip: {
      resume,
      park: (first, deadline) => {
        // One question per call, whichever of its parallel reads asked first.
        if (parking.requestState === undefined) {
          parking.first = first;
          parking.requestState = rounds.park({ call, first, deadline, release: options.holdApproval?.(deadline) });
        }
        return first;
      },
    },
  };
}

/**
 * A form-mode elicitation that shows the approval number, or undefined when
 * the calling client did not declare it can.
 *
 * It is sent on the tool call's own request, so it reaches the client that
 * made the call and no other, and it is withdrawn when the call is cancelled.
 * The SDK's elicitInput is not used: it checks capabilities this server may
 * not have (see RelayMfaOptions), and the capability test is made here.
 * `ctx.mcpReq.send` skips that check and is tied to this call's request, so
 * the question goes out on this call's own stream.
 */
function approvalPromptFor(server: McpServer, options: RelayMfaOptions, ctx: any, startedAt: number): ApprovalPrompt | undefined {
  const capabilities = options.clientCapabilities ?? server.server.getClientCapabilities();
  if (!supportsFormElicitation(capabilities)) return undefined;
  const ask: ApprovalPrompt["ask"] = async (numberMatch, withdrawn) => {
    const signal: AbortSignal = ctx?.mcpReq?.signal ? AbortSignal.any([withdrawn, ctx.mcpReq.signal]) : withdrawn;
    const answer = await ctx.mcpReq.send(
      {
        method: "elicitation/create",
        params: { mode: "form", message: approvalMessage(numberMatch), requestedSchema: APPROVAL_SCHEMA },
      },
      { signal },
    );
    return answer.action === "accept";
  };
  return { startedAt, ask };
}
