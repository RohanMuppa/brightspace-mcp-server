/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

import { createRequire } from "node:module";
import type { Agent as UndiciAgent, EnvHttpProxyAgent as UndiciEnvHttpProxyAgent, Dispatcher } from "undici";

// The plain agent comes from its own file, not from undici's index. The index
// loads all of undici (its own fetch, WebSocket, cookies, cache and mock
// layers: 110 files, about 80 ms of the runtime's startup), and this pool
// sends only through `dispatch`. The package has no `exports` map and its
// version is pinned, and tests/api/http-agent.test.ts fails if the path moves.
// Behind an environment proxy the whole package is loaded instead, because
// the proxy agent calls methods that the index adds to Dispatcher.
const require = createRequire(import.meta.url);

/**
 * How long an idle connection to Brightspace is kept. Node's own fetch drops
 * one after 4 s, and an AI app's turns are further apart than that, so nearly
 * every tool call opened a new connection: 100 to 115 ms of TCP and TLS before
 * the first byte, measured against a Purdue tenant on 2026-12-07 (Node 22 and
 * 26 alike). Kept 2 minutes, the connection outlives the pauses in one chat.
 */
export const KEEP_ALIVE_MS = 120_000;

let enabled = false;
let dispatcher: Dispatcher | undefined;

/**
 * Turn the shared pool on. Only a long-running server calls this (the shared
 * runtime and the HTTP server). A command that finishes and exits (`sync`,
 * `doctor`, `setup`) leaves it off and uses Node's own fetch, because an idle
 * connection held for 2 minutes keeps the process alive that long after its
 * work is done.
 */
export function enableBrightspacePool(): void {
  enabled = true;
}

/** True when Node itself would send fetch through an environment proxy. */
export function envProxyInUse(env: NodeJS.ProcessEnv = process.env, execArgv: readonly string[] = process.execArgv): boolean {
  const flag = /^(1|true)$/i.test(env.NODE_USE_ENV_PROXY ?? "")
    || execArgv.includes("--use-env-proxy")
    || /(^|\s)--use-env-proxy(\s|$)/.test(env.NODE_OPTIONS ?? "");
  if (!flag) return false;
  return ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].some((name) => Boolean(env[name]));
}

/**
 * The one connection pool every request to Brightspace uses, so a version
 * discovery, an API call and a file download share a warm connection.
 * HTTP/1.1 only, as Node's own fetch speaks it. HTTP/2 was tried (2026-12-07,
 * Purdue): undici opened as many HTTP/2 connections as HTTP/1.1 ones for a
 * burst of 8, so it saved nothing, and a Node 22 burst of 8 took 1.7 s once.
 *
 * A custom dispatcher replaces the one Node installs for the environment
 * proxy, so a user who set NODE_USE_ENV_PROXY and a proxy variable gets the
 * same pool with undici's environment-proxy agent: their requests keep going
 * through the proxy, which a bare `Agent` would skip.
 */
function brightspaceDispatcher(): Dispatcher {
  if (!dispatcher) {
    const options = { keepAliveTimeout: KEEP_ALIVE_MS, keepAliveMaxTimeout: KEEP_ALIVE_MS };
    if (envProxyInUse()) {
      const { EnvHttpProxyAgent } = require("undici") as { EnvHttpProxyAgent: typeof UndiciEnvHttpProxyAgent };
      dispatcher = new EnvHttpProxyAgent(options);
    } else {
      const Agent = require("undici/lib/dispatcher/agent") as typeof UndiciAgent;
      dispatcher = new Agent(options);
    }
  }
  return dispatcher;
}

/**
 * Spread into a `fetch` init to send the request through that pool, once a
 * server has turned it on; otherwise nothing is added and Node's own fetch
 * runs. The global `fetch` is still the one called, so a test that stubs it
 * sees every request. `dispatcher` is undici's option; the DOM `RequestInit`
 * type does not list it.
 */
export function viaBrightspacePool(): RequestInit {
  return enabled ? ({ dispatcher: brightspaceDispatcher() } as RequestInit) : {};
}
