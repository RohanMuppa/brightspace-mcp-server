/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, truncateSync } from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import type { Agent as UndiciAgent } from "undici";
import type { Transport } from "@modelcontextprotocol/server";
// Types only: the SDK's runtime schemas cost every chat's relay about 16 MB,
// and the runtime validates every message itself.
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/server";
import { isPublishedRuntimeEndpoint, readRuntimeAddress, type RuntimeAddress } from "./runtime-address.js";
import { answers, CLIENT_ELICITATION_HEADER, describeCall, secondsSince } from "./shared-runtime.js";
import { log } from "./utils/logger.js";
import { startupPhase } from "./utils/startup-phase.js";
import { clientLabel, CLIENT_LABEL_HEADER } from "./utils/telemetry-settings.js";

/** How long a chat waits for a runtime it started to publish its address. */
const DEFAULT_START_TIMEOUT_MS = 30_000;
/**
 * How often a chat looks for the address of the runtime it started. The
 * runtime publishes within a few hundred ms, and every call the chat sends
 * waits for that, so the average wait for the next look is half this.
 */
const ADDRESS_POLL_MS = 10;
/**
 * Node's fetch ends a request when the response sends no headers, or no body
 * bytes, for 300 s. A whole-course download holds one POST open and silent for
 * as long as it runs (up to two hours), so the default cut every call at five
 * minutes, and the student saw "terminated". The relay waits instead: the
 * client's own cancel and the runtime's per-call limits are what end a call,
 * or watchRuntime when the runtime is frozen.
 * The plain agent comes from its own file, as in src/api/http-agent.ts, so the
 * relay does not load all of undici.
 *
 * **Why:** a call that ran past five minutes was cut off with no log line that
 * said why (found 2026-12-10; tests/http/long-request-relay.test.ts).
 */
const require = createRequire(import.meta.url);
let patient: UndiciAgent | undefined;
function patientAgent(): UndiciAgent {
  if (!patient) {
    const Agent = require("undici/lib/dispatcher/agent") as typeof UndiciAgent;
    patient = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  }
  return patient;
}

/** One try, and one more on a runtime started fresh after the first could not be reached. */
const MAX_ATTEMPTS = 2;
const RUNTIME_LOG = "runtime.log";
/** The runtime log is kept across restarts until it grows past this. */
const MAX_LOG_BYTES = 1024 * 1024;

export interface RelayOptions {
  /** The shared runtime's directory (see runtimeDirectory). */
  dir: string;
  /**
   * Start a runtime for `dir` in the background; it publishes its own
   * address. May resolve with how the runtime exited, if it exits.
   */
  startRuntime: () => Promise<RuntimeExit> | void;
  startTimeoutMs?: number;
  telemetry?: boolean;
  /** Injection seam for tests. */
  watch?: WatchTimes;
}

/**
 * How a call that is still waiting checks that the runtime is not frozen: how often, how long it waits for
 * an answer, and how many checks in a row may go unanswered. A frozen runtime is found within 55 s, because
 * many apps give up on a call after 60 s.
 */
interface WatchTimes { everyMs: number; answerWithinMs: number; misses: number }
const WATCH: WatchTimes = { everyMs: 15_000, answerWithinMs: 10_000, misses: 4 };

/** How a runtime started by this chat exited, and why, when its log says. */
export interface RuntimeExit {
  code: number | null;
  /** The runtime's own startup error, from this run's part of runtime.log. */
  reason?: string;
}

/** No runtime will answer this request: try again on a fresh one. */
class Unreachable extends Error {}

/**
 * Relay one MCP client's messages to the shared runtime for `dir`, starting
 * one when none is running or the published one does not answer.
 *
 * This is what the default command does on stdio. Nothing starts until the
 * client's first message, so an editor that launches the server and never
 * uses it never starts a runtime. Each request is one POST; its reply and the
 * notifications that belong to it (an MFA challenge's progress) come back on
 * that POST's stream and go straight to this client and no other. When this
 * client goes away its requests in progress are dropped, which ends only
 * those requests in the runtime.
 */
export async function relaySharedRuntime(
  transport: Transport,
  { dir, startRuntime, startTimeoutMs = DEFAULT_START_TIMEOUT_MS, telemetry, watch = WATCH }: RelayOptions,
): Promise<void> {
  const disconnected = new AbortController();
  /**
   * Each request is its own POST, so the runtime cannot match a later
   * notifications/cancelled to it. The relay can: it keeps the POST of every
   * request in progress and aborts it when the client cancels that request.
   * The runtime ends the tool's own signal when its HTTP request goes away.
   */
  const inProgress = new Map<RequestId, AbortController>();
  let current: RuntimeAddress | undefined;
  let locating: Promise<RuntimeAddress> | undefined;
  /**
   * What this client said it can show, from its initialize. The runtime builds
   * a new server for every request and none of them sees the initialize, so
   * the relay repeats it on each request it forwards.
   */
  let elicitation: string | undefined;
  let client = "unknown";

  /** The address to use, after `failed` (if given) did not answer. */
  const locate = (failed?: RuntimeAddress): Promise<RuntimeAddress> => {
    if (current && current.token !== failed?.token) return Promise.resolve(current);
    locating ??= (async () => {
      const published = await readRuntimeAddress(dir);
      if (published && isPublishedRuntimeEndpoint(published.url) && published.token !== failed?.token) {
        // Asked first, because an app gives up on a new chat after a minute, before the watch on its first
        // call can tell that the runtime is frozen.
        if (!await silent(published, watch.answerWithinMs, disconnected.signal)) return published;
        log("INFO", "Shared runtime did not answer (it is frozen); starting a fresh one");
        failed = published;
      }
      // A runtime that exits with 0 lost the race to another one, which will
      // publish; any other exit before an address appears is a failed start.
      let exited: RuntimeExit | undefined;
      void startRuntime()?.then((exit) => { exited = exit; });
      // The runtime logs its own startup to runtime.log, which the client
      // never sees; these lines put the wait for it in the client's log.
      return startupPhase("starting the shared runtime", async () => {
        const deadline = Date.now() + startTimeoutMs;
        while (Date.now() < deadline && !disconnected.signal.aborted) {
          await delay(ADDRESS_POLL_MS);
          const started = await readRuntimeAddress(dir);
          if (started && isPublishedRuntimeEndpoint(started.url) && started.token !== failed?.token) return started;
          // The new one left because the old one answers again after all.
          if (started && exited?.code === 0 && await answers(started)) return started;
          if (exited && exited.code !== 0) {
            const why = exited.reason ? `: ${exited.reason.replace(/\.$/, "")}` : ` (exit code ${exited.code})`;
            throw new Error(`The shared Brightspace runtime stopped while starting${why}. Its log is ${path.join(dir, RUNTIME_LOG)}.`);
          }
        }
        throw new Error(
          `The shared Brightspace runtime did not start within ${Math.round(startTimeoutMs / 1000)}s. ` +
          `Its log is ${path.join(dir, RUNTIME_LOG)}.`,
        );
      });
    })().then((address) => (current = address)).finally(() => { locating = undefined; });
    return locating;
  };

  const forward = async (message: JSONRPCMessage): Promise<void> => {
    const id = "method" in message && "id" in message ? message.id : undefined;
    if ("method" in message && message.method === "notifications/cancelled") {
      const target = (message.params as { requestId?: RequestId } | undefined)?.requestId;
      if (target !== undefined) inProgress.get(target)?.abort();
    }
    if ("method" in message && message.method === "initialize") {
      elicitation = declaredElicitation(message.params);
      if (telemetry) client = clientLabel((message.params as { clientInfo?: { name?: unknown } } | undefined)?.clientInfo?.name);
    }
    // A 2026-07-28 request says what its client can do in its own `_meta`, with
    // or without an initialize before it, so that is what it is forwarded with.
    const envelope = requestEnvelope(message);
    const forwardedElicitation = envelope ? declaredElicitation(envelope[CLIENT_CAPABILITIES_KEY]) : elicitation;
    const cancelled = new AbortController();
    const startedAt = Date.now();
    if (id !== undefined) inProgress.set(id, cancelled);
    const signal = AbortSignal.any([disconnected.signal, cancelled.signal]);
    let answered = false;
    const reply = (out: JSONRPCMessage) => {
      if (id !== undefined && "id" in out && out.id === id && !("method" in out)) answered = true;
      void transport.send(out).catch(() => {});
    };
    try {
      const headers = envelope ? modernHeaders(message, envelope) : {};
      if (!envelope && client !== "unknown") headers[CLIENT_LABEL_HEADER] = client;
      let failed: RuntimeAddress | undefined;
      for (let attempt = 1; ; attempt += 1) {
        const address = await locate(failed);
        const frozen = new AbortController();
        const stopWatching = watchRuntime(address, frozen, watch);
        try {
          await post(address, message, signal, frozen.signal, reply, forwardedElicitation, headers);
          if (id !== undefined && !answered) throw new Error("the runtime ended the call without answering it");
          return;
        } catch (error) {
          // The next call looks for a runtime again instead of waiting for this one too.
          if (frozen.signal.aborted && current?.token === address.token) current = undefined;
          if (!(error instanceof Unreachable) || attempt >= MAX_ATTEMPTS) throw error;
          log("INFO", `Shared runtime did not answer (${error.message}); starting a fresh one`);
          failed = address;
        } finally {
          stopWatching();
        }
      }
    } catch (error) {
      if (disconnected.signal.aborted) return;
      // The client cancelled this request: it is no longer waiting for an answer.
      if (cancelled.signal.aborted) {
        log("INFO", `Request ${String(id)} (${describeCall(message)}) cancelled by the client after ${secondsSince(startedAt)}s`);
        return;
      }
      log("ERROR", `Relaying ${describeCall(message)} to the shared runtime failed after ${secondsSince(startedAt)}s`, error);
      if (id !== undefined && !answered) reply(failure(id, error));
    } finally {
      if (id !== undefined && inProgress.get(id) === cancelled) inProgress.delete(id);
    }
  };

  transport.onmessage = (message) => { void forward(message); };
  transport.onclose = () => disconnected.abort();
  await transport.start();
}

/**
 * The `elicitation` capability from an initialize request's params, as the
 * header value: which of `form` and `url` the client declared, as JSON.
 * An empty `elicitation` object declares form mode (MCP's rule), so it is
 * sent as `{"form":{}}`. Undefined when the client declared none.
 */
function declaredElicitation(params: unknown): string | undefined {
  // An initialize's params carry `capabilities`; a modern request's envelope key is the capabilities.
  const capabilities = (params as { capabilities?: unknown } | undefined)?.capabilities ?? params;
  const declared = (capabilities as { elicitation?: unknown } | undefined)?.elicitation;
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) return undefined;
  const modes = declared as { form?: unknown; url?: unknown };
  const form = modes.form !== undefined || modes.url === undefined;
  return JSON.stringify({ ...(form ? { form: {} } : {}), ...(modes.url !== undefined ? { url: {} } : {}) });
}

/**
 * The reserved `_meta` keys of a 2026-07-28 request (its per-request
 * envelope), or undefined for any other message. Only looked at, never changed:
 * a modern request is forwarded as the client sent it. The relay keeps no
 * SDK code, so the keys are spelled out here; tests/http/protocol-versions.test.ts
 * checks them against the SDK's own constants.
 */
export const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
export const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
function requestEnvelope(message: JSONRPCMessage): Record<string, unknown> | undefined {
  if (!("method" in message)) return undefined;
  const meta = (message.params as { _meta?: unknown } | undefined)?._meta;
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const keys = meta as Record<string, unknown>;
  return keys[PROTOCOL_VERSION_KEY] !== undefined || keys[CLIENT_CAPABILITIES_KEY] !== undefined ? keys : undefined;
}

/**
 * The headers the HTTP binding of 2026-07-28 puts on every request POST,
 * which a stdio client does not send because stdio has no headers: the
 * revision, the method, and for the three methods that name something
 * (`tools/call` by `name`, `resources/read` by `uri`, and the
 * Tasks methods `tasks/get`, `tasks/update` and `tasks/cancel` by `taskId`) its
 * name. The runtime refuses a request whose headers and body disagree, so
 * these are read from the body and never invented. A notification needs none.
 * No tool here marks an argument for an `Mcp-Param-*` header.
 */
function modernHeaders(message: JSONRPCMessage, envelope: Record<string, unknown>): Record<string, string> {
  if (!("method" in message) || !("id" in message)) return {};
  const headers: Record<string, string> = {};
  // A value that cannot be a header is left off, and the runtime answers the
  // mismatch: fetch would throw on it, and nothing here may take that for a
  // runtime that is down.
  if (PLAIN_HEADER.test(message.method)) headers["mcp-method"] = message.method;
  const version = envelope[PROTOCOL_VERSION_KEY];
  if (typeof version === "string" && PLAIN_HEADER.test(version)) headers["mcp-protocol-version"] = version;
  const params = message.params as Record<string, unknown> | undefined;
  const field = message.method === "tools/call" ? "name"
    : message.method === "resources/read" ? "uri"
    // The Tasks extension names the task: the runtime refuses a tasks/get whose Mcp-Name does not mirror taskId.
    : message.method === "tasks/get" || message.method === "tasks/update" || message.method === "tasks/cancel" ? "taskId"
    : undefined;
  const name = field ? params?.[field] : undefined;
  if (typeof name === "string") headers["mcp-name"] = headerValue(name);
  return headers;
}

/** JSON-RPC code of "Missing Required Client Capability" (MCP 2026-07-28). */
const MISSING_CAPABILITY_CODE = -32021;

const PLAIN_HEADER = /^[\x21-\x7e]+$/;

/** A value that is not plain printable ASCII travels as `=?base64?...?=`, as the binding says. */
function headerValue(value: string): string {
  const plain = /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(value) && !(value.startsWith("=?base64?") && value.endsWith("?="));
  return plain ? value : `=?base64?${Buffer.from(value, "utf-8").toString("base64")}?=`;
}

function failure(id: RequestId, error: unknown): JSONRPCMessage {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32603, message: `Could not reach the shared Brightspace runtime: ${reason}` },
  };
}

/**
 * Whether the runtime at `address` accepts a connection and then says nothing. A refused or broken connection
 * is not silence: a runtime that died closes the call's own connection, and one that is shutting down refuses
 * new connections but still answers the calls it has.
 */
async function silent(address: RuntimeAddress, withinMs: number, stop?: AbortSignal): Promise<boolean> {
  const timeout = AbortSignal.timeout(withinMs);
  try {
    const response = await fetch(address.url, {
      headers: { Authorization: `Bearer ${address.token}` },
      signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
    });
    await response.body?.cancel();
    return false;
  } catch (error) {
    return (error as Error).name === "TimeoutError";
  }
}

/**
 * Abort `frozen` when the runtime at `address` stops answering, and return how to stop watching.
 *
 * **Why:** the patient agent waits forever, so without this a frozen runtime (a suspended process, a blocked
 * event loop) held every call of every chat, and nothing started a fresh one (2026-12-29).
 */
function watchRuntime(address: RuntimeAddress, frozen: AbortController, { everyMs, answerWithinMs, misses }: WatchTimes): () => void {
  const done = new AbortController();
  let timer: NodeJS.Timeout;
  const check = async (): Promise<void> => {
    for (let missed = 1; await silent(address, answerWithinMs, done.signal); missed++) {
      if (done.signal.aborted) return;
      if (missed >= misses) return frozen.abort(new Error("it stopped answering. Call again to use a fresh one"));
    }
    if (!done.signal.aborted) arm();
  };
  const arm = (): void => {
    timer = setTimeout(() => void check(), everyMs);
    timer.unref();
  };
  arm();
  return () => {
    clearTimeout(timer);
    done.abort();
  };
}

/**
 * POST one message and hand every message that comes back to `reply`.
 * Throws Unreachable when a fresh runtime should be asked instead: nothing
 * listening, shutting down (503), a different runtime now holding the
 * address (401, a token from a runtime that has since been replaced), or
 * frozen before it began to answer. Only a frozen one may have started on the
 * request, and it is stuck there, so asking again beats an error.
 */
async function post(
  address: RuntimeAddress,
  message: JSONRPCMessage,
  signal: AbortSignal,
  frozen: AbortSignal,
  reply: (message: JSONRPCMessage) => void,
  elicitation?: string,
  extraHeaders: Record<string, string> = {},
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(address.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${address.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(elicitation ? { [CLIENT_ELICITATION_HEADER]: elicitation } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.any([signal, frozen]),
      dispatcher: patientAgent(),
    } as RequestInit);
  } catch (error) {
    if (signal.aborted) throw error;
    if (frozen.aborted) throw new Unreachable("it stopped answering");
    // A request fetch refused to build (a bad header value) is a TypeError with
    // no network cause. It says nothing about the runtime, which must not be respawned for it.
    if (error instanceof TypeError && error.cause === undefined && error.message !== "fetch failed") throw error;
    throw new Unreachable(error instanceof Error ? String((error.cause as Error | undefined)?.message ?? error.message) : String(error));
  }
  if (response.status === 503 || response.status === 401) {
    await response.body?.cancel();
    throw new Unreachable(`HTTP ${response.status}`);
  }
  // A runtime answers every request with JSON or an event stream, or with a
  // bodiless 202. Anything else is another program that took a dead
  // runtime's port, so this is no runtime at all: start a fresh one.
  const type = response.headers.get("content-type") ?? "";
  if (response.status !== 202 && !/application\/json|text\/event-stream/i.test(type)) {
    await response.body?.cancel();
    throw new Unreachable(`HTTP ${response.status} from something other than a Brightspace runtime`);
  }
  if (!response.ok) {
    const text = await response.text();
    // A client missing a capability the request needs (-32021) is answered with HTTP 400 and
    // a JSON-RPC error. A stdio client has no HTTP status to read, so it gets that error as is,
    // not a "could not reach the runtime" failure it would take for a fault of the server.
    try {
      const body = JSON.parse(text) as { error?: { code?: unknown } };
      if (body?.error?.code === MISSING_CAPABILITY_CODE) {
        reply(body as unknown as JSONRPCMessage);
        return;
      }
    } catch {
      // Not JSON: reported below.
    }
    throw new Error(`HTTP ${response.status}: ${text}`);
  }
  if (response.status === 202 || !response.body) return;

  if (!type.includes("text/event-stream")) {
    const body: unknown = JSON.parse(await response.text());
    for (const item of Array.isArray(body) ? body : [body]) reply(item as JSONRPCMessage);
    return;
  }
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of response.body) {
    buffered += decoder.decode(chunk, { stream: true });
    const { events, rest } = splitEvents(buffered);
    buffered = rest;
    for (const data of events) reply(JSON.parse(data) as JSONRPCMessage);
  }
}

/**
 * The complete server-sent events in `buffered`, as the joined text of each
 * event's `data:` lines, and whatever incomplete event is left over. Events
 * with no data (comments, priming events) are dropped.
 */
function splitEvents(buffered: string): { events: string[]; rest: string } {
  const blocks = buffered.split(/\r?\n\r?\n/);
  const rest = blocks.pop() ?? "";
  const events = blocks
    .map((block) => block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n"))
    .filter((data) => data.length > 0);
  return { events, rest };
}

/**
 * Start `brightspace-mcp-server runtime <dir>` detached, so it outlives the
 * chat that started it and serves every other one. Its log goes to
 * runtime.log in `dir`, since no MCP client is listening to its stderr.
 * Resolves with how it exited if it exits while this chat is still open.
 */
export function spawnSharedRuntime(entry: string, dir: string): Promise<RuntimeExit> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFile = path.join(dir, RUNTIME_LOG);
  try {
    if (statSync(logFile).size > MAX_LOG_BYTES) truncateSync(logFile);
  } catch {
    // No log yet.
  }
  const logFd = openSync(logFile, "a", 0o600);
  // Where this run's lines start, so a failure is read from this run only.
  const offset = statSync(logFile).size;
  // The runtime outlives the chat that started it, so it runs in its own
  // directory: Windows will not delete or rename a folder that a live process
  // is working in, and that chat's project folder would stay locked until the
  // runtime idled out. The settings it needs, .env included, are already in
  // this process's environment; a relative session directory is pinned to
  // where this chat resolved it.
  const env = { ...process.env };
  const sessionDir = env.D2L_SESSION_DIR;
  if (sessionDir && !sessionDir.startsWith("~") && !path.isAbsolute(sessionDir)) env.D2L_SESSION_DIR = path.resolve(sessionDir);
  try {
    const child = spawn(process.execPath, [entry, "runtime", path.resolve(dir)], {
      cwd: dir,
      detached: true,
      stdio: ["ignore", "ignore", logFd],
      env,
      windowsHide: true,
    });
    child.once("error", (error) => log("ERROR", "Could not start the shared runtime", error));
    child.unref();
    return new Promise((resolve) => {
      child.once("exit", (code) => {
        let reason: string | undefined;
        if (code !== 0) {
          try {
            reason = startupFailure(readFileSync(logFile).subarray(offset).toString("utf-8"));
          } catch {
            // No log to read; the exit code alone is reported.
          }
        }
        resolve({ code, reason });
      });
      child.once("error", () => resolve({ code: null }));
    });
  } finally {
    closeSync(logFd);
  }
}

/**
 * The relay's side of stdio: one JSON-RPC message per line, as the MCP stdio
 * transport frames them. The SDK's own transport validates every message
 * with its schemas, which is the memory the relay exists to save; a line that
 * is not JSON is dropped, since the runtime would reject it anyway.
 */
export function stdioLines(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Transport {
  const transport: Transport = {
    async start() {
      const lines = createInterface({ input });
      lines.on("line", (line) => {
        if (!line.trim()) return;
        let message: JSONRPCMessage;
        try {
          message = JSON.parse(line) as JSONRPCMessage;
        } catch {
          return;
        }
        transport.onmessage?.(message);
      });
      lines.once("close", () => transport.onclose?.());
    },
    async send(message) {
      output.write(JSON.stringify(message) + "\n");
    },
    async close() {
      transport.onclose?.();
    },
  };
  return transport;
}

/**
 * The error a runtime logged when it failed to start ("MCP Server failed to
 * start", in index.ts), without its stack, from the given part of its log.
 * The logger has already redacted it, as it does every line.
 */
export function startupFailure(logText: string): string | undefined {
  const marker = "MCP Server failed to start ";
  const line = logText.split(/\r?\n/).reverse().find((candidate) => candidate.includes(marker));
  if (!line) return undefined;
  const error = line.slice(line.indexOf(marker) + marker.length);
  const message = /^(.*?)\s+at\s+\S*:\d+:\d+/.exec(error)?.[1] ?? /^(.*?)\s+at\s+\S+\s+\(/.exec(error)?.[1] ?? error;
  return message.trim().slice(0, 300) || undefined;
}
