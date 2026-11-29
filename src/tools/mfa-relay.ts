/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ClientCapabilities } from "@modelcontextprotocol/server";
import { APPROVAL_SCHEMA, approvalMessage, supportsFormElicitation, type ApprovalPrompt } from "./mfa-prompt.js";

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

export interface RelayMfaOptions {
  /**
   * What the calling client declared, when this server never saw it connect:
   * the shared runtime builds a server per request and learns the client's
   * capabilities from the relay's header instead.
   */
  clientCapabilities?: ClientCapabilities;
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
    register(name, config as never, ((...args: any[]) => {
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
      const prompt = approvalPromptFor(server, options, ctx, Date.now());
      return prompts.run(prompt, () => announcers.run(announce, () => callback(...args)));
    }) as never)) as typeof server.registerTool;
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
