/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { randomUUID } from "node:crypto";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";

const PREFIX = "bs-";

/**
 * Routes a client's answer to a question the server asked it mid-call back to
 * the call that asked.
 *
 * The shared HTTP server builds one stateless server per POST. A question the
 * server asks (an elicitation) goes out on that POST's stream, but the
 * client's answer comes in as a POST of its own, to a different server that
 * never asked anything. Two things stop it finding its way back:
 *
 * - Every server numbers its questions from 0, so two calls (from two chats)
 *   asking at once would both be waiting for "0".
 * - Nothing connects the answer's POST to the call's.
 *
 * So each outgoing question is renumbered to a random id that is unique across
 * the whole runtime, and the answer, which carries that id, is renumbered back
 * and handed to the transport of the call that asked. A chat can therefore
 * only answer a question that was asked on its own call's stream: the id is
 * visible nowhere else.
 */
export class ServerRequestRouter {
  private readonly waiting = new Map<string, { transport: Transport; id: RequestId }>();

  /** Start renumbering `transport`'s outgoing questions. Returns what to call when it closes. */
  attach(transport: Transport): () => void {
    const send = transport.send.bind(transport);
    const mine = new Map<RequestId, string>();
    transport.send = (message, options) => {
      if ("method" in message && "id" in message) {
        const routed = `${PREFIX}${randomUUID()}`;
        mine.set(message.id, routed);
        this.waiting.set(routed, { transport, id: message.id });
        return send({ ...message, id: routed }, options);
      }
      if ("method" in message && message.method === "notifications/cancelled") {
        const params = message.params as { requestId?: RequestId } | undefined;
        const routed = params?.requestId === undefined ? undefined : mine.get(params.requestId);
        if (routed !== undefined) {
          // Withdrawn: a late answer has nobody to go to.
          this.waiting.delete(routed);
          return send({ ...message, params: { ...params, requestId: routed } }, options);
        }
      }
      return send(message, options);
    };
    return () => {
      for (const routed of mine.values()) this.waiting.delete(routed);
    };
  }

  /**
   * Whether `body` is an answer to one of this router's questions, whether or
   * not anything is still waiting for it. The caller must not treat such a
   * body as a new request.
   */
  static isRoutedAnswer(body: unknown): boolean {
    if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
    const message = body as { id?: unknown; method?: unknown; result?: unknown; error?: unknown };
    return typeof message.id === "string" && message.id.startsWith(PREFIX) && !("method" in message)
      && (message.result !== undefined || message.error !== undefined);
  }

  /**
   * Hand `body` to the call it answers. False when it answers nothing this
   * router is waiting on (the call has ended, or it is not an answer).
   */
  deliver(body: unknown): boolean {
    if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
    const message = body as { id?: unknown; method?: unknown; result?: unknown; error?: unknown };
    if (typeof message.id !== "string" || "method" in message) return false;
    if (message.result === undefined && message.error === undefined) return false;
    const target = this.waiting.get(message.id);
    if (!target) return false;
    this.waiting.delete(message.id);
    target.transport.onmessage?.({ ...message, id: target.id } as JSONRPCMessage);
    return true;
  }
}
