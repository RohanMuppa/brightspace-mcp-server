/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  createMcpHandler,
  isLegacyRequest,
} from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { createMcpServer, type ServerRuntime } from "./server.js";
import { ApprovalRounds } from "./tools/approval-rounds.js";
import { CLIENT_ELICITATION_HEADER } from "./shared-runtime.js";
import { parseElicitationHeader } from "./tools/mfa-prompt.js";
import { ServerRequestRouter } from "./utils/server-request-router.js";
import type { HttpOAuth } from "./http-oauth.js";
import { readEnvSecret } from "./utils/config.js";
import { log } from "./utils/logger.js";
import { clientLabel, CLIENT_LABEL_HEADER } from "./utils/telemetry-settings.js";

const ENVELOPE_KEYS: string[] = [PROTOCOL_VERSION_META_KEY, CLIENT_INFO_META_KEY, CLIENT_CAPABILITIES_META_KEY];

/**
 * The address the shared server listens on unless D2L_HTTP_HOST says
 * otherwise. Never a LAN interface by default.
 */
export const HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 18765;
export const MCP_PATH = "/mcp";
/** A tools/call body is a few hundred bytes; this leaves ample room. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** 32 characters of hex is 128 bits, which no one guesses. */
export const MIN_TOKEN_LENGTH = 32;

const TOKEN_HINT =
  `Set D2L_HTTP_TOKEN to a random secret of at least ${MIN_TOKEN_LENGTH} characters, for example the output of ` +
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`;

/**
 * The bearer token every request must carry. Required: this server answers
 * with private grades and rosters, and any local program (or web page that
 * got past the Host and Origin checks) could otherwise read them.
 */
export function resolveHttpToken(env: NodeJS.ProcessEnv = process.env): string {
  const token = readEnvSecret(env.D2L_HTTP_TOKEN, "D2L_HTTP_TOKEN");
  if (!token) throw new Error(`D2L_HTTP_TOKEN is not set. ${TOKEN_HINT}`);
  if (token.length < MIN_TOKEN_LENGTH) throw new Error(`D2L_HTTP_TOKEN is too short. ${TOKEN_HINT}`);
  return token;
}

/** `--port N` or `--port=N`, then D2L_HTTP_PORT, then the default. */
export function resolveHttpPort(argv: string[] = process.argv, env: NodeJS.ProcessEnv = process.env): number {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port") raw = argv[i + 1] ?? "";
    else if (argv[i].startsWith("--port=")) raw = argv[i].slice("--port=".length);
  }
  raw ??= env.D2L_HTTP_PORT || undefined;
  if (raw === undefined) return DEFAULT_HTTP_PORT;
  const port = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port ${JSON.stringify(raw)}: expected a whole number from 1 to 65535.`);
  }
  return port;
}

/**
 * D2L_HTTP_HOST, else 127.0.0.1. Only an IP address: a name could resolve to
 * a LAN interface nobody meant to open. A container sets 0.0.0.0, because
 * Docker can publish a port only from the container's own network interface;
 * the published port is what decides who can reach it.
 *
 * **Why:** the Docker image (docker/) cannot serve from 127.0.0.1 inside its
 * container, since nothing outside the container can reach that address.
 */
export function resolveHttpHost(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.D2L_HTTP_HOST?.trim();
  if (!raw) return HTTP_HOST;
  if (isIP(raw) === 0) {
    throw new Error(`Invalid D2L_HTTP_HOST ${JSON.stringify(raw)}: expected an IP address such as 127.0.0.1 or 0.0.0.0.`);
  }
  return raw;
}

const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;

/**
 * D2L_HTTP_ALLOWED_HOSTS: Host header values accepted besides this server's
 * own (127.0.0.1 and localhost on its port), comma separated. For a reverse
 * proxy that serves the server under a domain name, such as
 * `mcp.example.com`. A name with no port matches only a request with no port
 * in its Host header, which is what a client on the default HTTPS port sends.
 */
export function resolveAllowedHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.D2L_HTTP_ALLOWED_HOSTS?.trim();
  if (!raw) return [];
  return raw.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean).map((entry) => {
    if (!HOST_NAME.test(entry)) {
      throw new Error(
        `Invalid D2L_HTTP_ALLOWED_HOSTS entry ${JSON.stringify(entry)}: expected a host name with an optional port, ` +
        `such as mcp.example.com or mcp.example.com:8443.`,
      );
    }
    return entry;
  });
}

export interface HttpServerOptions {
  runtime: ServerRuntime;
  token: string;
  /** 0 picks a free port (tests). */
  port: number;
  /** The address to listen on. Defaults to 127.0.0.1. */
  host?: string;
  /** Host header values to accept besides 127.0.0.1 and localhost on this port. */
  allowedHosts?: string[];
  /** Told how many requests are in progress whenever that number changes. */
  onActiveChange?: (active: number) => void;
  /**
   * OAuth sign-in for cloud connectors (D2L_HTTP_PUBLIC_URL). Its endpoints
   * are served beside /mcp, and its access tokens are accepted there as well
   * as the server token.
   */
  oauth?: HttpOAuth;
}

export interface RunningHttpServer {
  url: string;
  port: number;
  server: Server;
  /**
   * Stop accepting connections and resolve once every request already in
   * progress has been answered. Calls in progress are never cut off.
   */
  close(): Promise<void>;
}

function sendError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: status === 400 ? -32700 : -32000, message }, id: null }));
}

/**
 * Whether a request claims to be 2026-07-28: a well-formed JSON-RPC request,
 * other than `initialize` (the older handshake, whatever it carries), with one
 * of the envelope's reserved `_meta` keys. Only the envelope claims it. A
 * header alone does not: an older client, or a confused one, that names a
 * newer revision in MCP-Protocol-Version gets the answer it always got, which
 * `tests/contract/mcp-errors-headers.test.ts` pins. A malformed body and a
 * batch are not claims either, so nothing an older client can send leaves the
 * path it has always taken.
 */
function claimsModern(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
  const message = body as { jsonrpc?: unknown; method?: unknown; params?: unknown };
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || message.method === "initialize") return false;
  const meta = (message.params as { _meta?: unknown } | null | undefined)?._meta;
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return false;
  return Object.keys(meta).some((key) => ENVELOPE_KEYS.includes(key));
}

/**
 * `subscriptions/listen` opens a stream that stays open for as long as the
 * client likes. This server never has a change to announce (its tools
 * are fixed), and an open stream would hold a closing server open, so
 * it is answered "method not found" before the SDK sees it.
 */
function isSubscriptionsListen(body: unknown): body is { id?: unknown } {
  return body !== null && typeof body === "object" && !Array.isArray(body)
    && (body as { method?: unknown }).method === "subscriptions/listen";
}

function sendMethodNotFound(res: ServerResponse, body: { id?: unknown }): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    jsonrpc: "2.0",
    id: typeof body.id === "string" || typeof body.id === "number" ? body.id : null,
    error: { code: -32601, message: "Method not found: subscriptions/listen" },
  }));
}

/**
 * What the SDK reports about a 2026-07-28 request. A request it rejected
 * (bad headers, a missing envelope, an unsupported revision) is the client's
 * doing: a warning with the reason, no stack and never the request, whose
 * body can hold `requestState` and `inputResponses`. Anything else is a fault
 * of this server and is logged in full.
 */
function logModernError(error: Error): void {
  if (/^Rejected inbound request \(/.test(error.message)) {
    log("WARN", `Shared HTTP server refused a 2026-07-28 request: ${error.message.slice(0, 300)}`);
    return;
  }
  log("ERROR", "Shared HTTP server: a 2026-07-28 request failed", error);
}

class BodyTooLarge extends Error {}

/** The request body, refusing anything over MAX_BODY_BYTES as it arrives. */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.off("data", onData);
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.once("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.once("error", reject);
  });
}

/**
 * Serve MCP over Streamable HTTP on 127.0.0.1, for every client on this
 * computer at once.
 *
 * Each POST gets its own McpServer and stateless transport, as the SDK
 * requires (a stateless transport refuses a second request), but they all
 * share the one runtime: the saved session, the single sign-in, and the API
 * cache and rate limiter. There are no MCP sessions to track. GET (a
 * standalone notification stream) and DELETE (ending a session) have nothing
 * to do in stateless mode and answer 405, which clients treat as "not
 * offered".
 *
 * Before any MCP handling, a request must name this server in Host (a web
 * page reaching 127.0.0.1 through DNS rebinding carries its own host name),
 * carry no Origin other than this server's own (a page in a browser always
 * sends one), and present the bearer token.
 */
export function startHttpServer({
  runtime, token, port, host = HTTP_HOST, allowedHosts: extraHosts = [], onActiveChange, oauth,
}: HttpServerOptions): Promise<RunningHttpServer> {
  const expectedToken = createHash("sha256").update(token).digest();
  const authorized = (header: string | undefined): boolean => {
    const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header ?? "");
    if (match === null) return false;
    return timingSafeEqual(createHash("sha256").update(match[1]).digest(), expectedToken)
      || (oauth?.verifyAccessToken(match[1]) ?? false);
  };
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();
  let closing = false;
  let active = 0;
  /** Gets a client's answer to a question the server asked it back to the call that asked. */
  const router = new ServerRequestRouter();
  /** The sign-in approvals that 2026-07-28 calls stopped on to ask their client. */
  const approvalRounds = new ApprovalRounds();
  /**
   * Serves the clients that speak 2026-07-28 (see isModern). Strict: it answers
   * nothing else, so a request it is given can never be served as an older one.
   */
  const modern = toNodeHandler(
    createMcpHandler(() => createMcpServer(runtime, { era: "modern", approvalRounds }), {
      legacy: "reject",
      maxRequestBodySize: MAX_BODY_BYTES,
      onerror: logModernError,
    }),
    { maxRequestBodySize: MAX_BODY_BYTES, onerror: (error) => log("ERROR", "Shared HTTP server failed to handle a request", error) },
  );

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!allowedHosts.has((req.headers.host ?? "").toLowerCase())) return sendError(res, 403, "Forbidden: unexpected Host header");
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) return sendError(res, 403, "Forbidden: unexpected Origin header");
    const path = (req.url ?? "").split("?")[0];
    if (oauth?.handles(path)) return oauth.handle(req, res, path);
    if (path !== MCP_PATH) return sendError(res, 404, "Not found");
    if (!authorized(req.headers.authorization)) {
      return sendError(res, 401, "Unauthorized: missing or wrong bearer token", {
        "WWW-Authenticate": oauth ? oauth.wwwAuthenticate() : "Bearer",
      });
    }
    if (req.method !== "POST") return sendError(res, 405, "Method not allowed", { Allow: "POST" });
    if (closing) return sendError(res, 503, "The server is shutting down", { Connection: "close" });
    const contentType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return sendError(res, 415, "Unsupported Media Type: expected application/json");

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        // Discard the rest without buffering it. Closing the socket on unread
        // data would reset it before the client reads the 413. Only a client
        // holding the token gets this far, and Node's request timeout bounds
        // a body that never ends.
        req.removeAllListeners("data");
        req.resume();
        return sendError(res, 413, `Request body exceeds ${MAX_BODY_BYTES} bytes`);
      }
      return sendError(res, 400, "Parse error: the body is not valid JSON");
    }

    // The client's answer to a question the server asked mid-call (the
    // sign-in approval prompt) arrives as a POST of its own, to a runtime that
    // builds a new server per request. Hand it to the call that asked.
    // An answer to a question that was withdrawn or already answered gets the
    // same 202 and never a server of its own to be misread as a request.
    if (router.deliver(body) || ServerRequestRouter.isRoutedAnswer(body)) {
      res.writeHead(202).end();
      return;
    }

    // A request that claims 2026-07-28 (its envelope in `_meta`) is answered by the SDK's own
    // per-request handler. Everything else, initialize and every malformed
    // body included, goes the way it always went, below. The claim is read
    // here so nothing an older client can send reaches the modern handler's
    // wording; the SDK then makes the decision (isLegacyRequest), so the two
    // never disagree about a request that does claim it.
    if (claimsModern(body) && !(await isLegacyRequest(await toWebRequest(req, body), body))) {
      if (isSubscriptionsListen(body)) return sendMethodNotFound(res, body);
      await modern(req, res, body);
      return;
    }

    const server = createMcpServer(runtime, {
      clientCapabilities: parseElicitationHeader(req.headers[CLIENT_ELICITATION_HEADER]),
      era: "legacy",
      clientLabel: runtime.telemetry || runtime.config.telemetryPrompt ? clientLabel(req.headers[CLIENT_LABEL_HEADER]) : undefined,
    });
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const detach = router.attach(transport);
    res.once("close", () => {
      detach();
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  /**
   * What the idle timer sees: requests in progress, background tasks still working, and
   * finished tasks whose result is still kept (at most an hour). A runtime so never idles
   * out in the middle of a download, or before its result has been collected.
   */
  const reportActive = (): void => onActiveChange?.(active + (runtime.tasks?.active ?? 0));
  const unwatchTasks = runtime.tasks?.onActivityChange(reportActive);

  const httpServer = createServer((req, res) => {
    active += 1;
    reportActive();
    res.once("close", () => {
      active -= 1;
      reportActive();
      // A keep-alive connection that just finished its last request would
      // otherwise hold a closing server open until it timed out.
      if (closing) setImmediate(() => httpServer.closeIdleConnections());
    });
    handle(req, res).catch((error) => {
      log("ERROR", "Shared HTTP server failed to handle a request", error);
      sendError(res, 500, "Internal server error");
    });
  });

  return new Promise((resolve, reject) => {
    httpServer.once("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "EADDRINUSE"
        ? new Error(
            `Port ${port} on ${host} is already in use. If the Brightspace HTTP server is already running, ` +
            `connect to it instead of starting another; otherwise choose a different port with --port or D2L_HTTP_PORT.`,
          )
        : error);
    });
    httpServer.listen({ host, port, exclusive: true }, () => {
      const bound = (httpServer.address() as AddressInfo).port;
      // A client always names 127.0.0.1 or localhost (on a container's host,
      // through its published port or an SSH tunnel), or a name a reverse
      // proxy serves, which D2L_HTTP_ALLOWED_HOSTS lists. Listening on
      // 0.0.0.0 never makes a LAN address acceptable as a Host by itself.
      allowedHosts = new Set([`${HTTP_HOST}:${bound}`, `localhost:${bound}`, ...extraHosts]);
      allowedOrigins = new Set([
        `http://${HTTP_HOST}:${bound}`, `http://localhost:${bound}`,
        ...extraHosts.flatMap((name) => [`https://${name}`, `http://${name}`]),
      ]);
      httpServer.on("error", (error) => log("ERROR", "Shared HTTP server error", error));
      resolve({
        url: `http://${host.includes(":") ? `[${host}]` : host}:${bound}${MCP_PATH}`,
        port: bound,
        server: httpServer,
        close: async () => {
          closing = true;
          if (active > 0) log("INFO", `Waiting for ${active} request(s) in progress to finish`);
          // A task is a call in progress that no request holds open. A download
          // can run for two hours, so it is asked to stop (its files and manifest
          // settle first) rather than waited for.
          const tasksStopped = runtime.tasks?.shutdown();
          await new Promise<void>((done) => {
            httpServer.close(() => done());
            httpServer.closeIdleConnections();
          });
          await tasksStopped;
          unwatchTasks?.();
        },
      });
    });
  });
}
