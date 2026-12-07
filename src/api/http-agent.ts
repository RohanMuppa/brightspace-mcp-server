/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

import { Agent } from "undici";

/**
 * How long an idle connection to Brightspace is kept. Node's own fetch drops
 * one after 4 s, and an AI app's turns are further apart than that, so nearly
 * every tool call opened a new connection: 100 to 115 ms of TCP and TLS before
 * the first byte, measured against a Purdue tenant on 2026-12-07 (Node 22 and
 * 26 alike). Kept 2 minutes, the connection outlives the pauses in one chat.
 */
export const KEEP_ALIVE_MS = 120_000;

let agent: Agent | undefined;

/**
 * The one connection pool every request to Brightspace uses, so a version
 * discovery, an API call and a file download share a warm connection.
 * HTTP/1.1 only, as Node's own fetch speaks it. HTTP/2 was tried (2026-12-07,
 * Purdue): undici opened as many HTTP/2 connections as HTTP/1.1 ones for a
 * burst of 8, so it saved nothing, and a Node 22 burst of 8 took 1.7 s once.
 */
function brightspaceDispatcher(): Agent {
  agent ??= new Agent({ keepAliveTimeout: KEEP_ALIVE_MS, keepAliveMaxTimeout: KEEP_ALIVE_MS });
  return agent;
}

/**
 * Spread into a `fetch` init to send the request through that pool. The
 * global `fetch` is still the one called, so a test that stubs it sees every
 * request. `dispatcher` is undici's option; the DOM `RequestInit` type does
 * not list it.
 */
export function viaBrightspacePool(): RequestInit {
  return { dispatcher: brightspaceDispatcher() } as RequestInit;
}
