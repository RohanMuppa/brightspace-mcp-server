/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";

type Issue = { message: string; path?: PropertyKey[] };
type ParseResult = { success: true } | { success: false; error: { issues: Issue[] } };
type ZodLike = {
  safeParse(value: unknown): ParseResult;
  "~standard": { jsonSchema: Record<"input" | "output", (options: { target: string }) => Record<string, unknown>> };
};
type RequestHandler = (request: any, ctx: unknown) => Promise<any>;

const INTERNAL_ERROR = -32603;
const INVALID_PARAMS = -32602;

/** Whether `schema` can be asked to validate: a raw shape or a foreign schema cannot. */
const canParse = (schema: unknown): schema is ZodLike => typeof (schema as ZodLike | undefined)?.safeParse === "function";

/**
 * An input schema that lists itself as JSON Schema draft-07, whatever dialect
 * the SDK asks for. Validation is untouched: only the listing differs.
 *
 * **Why:** SDK v1 listed every tool as draft-07 and SDK v2 lists 2020-12. A
 * client that has stored or pinned what it saw would see every tool change,
 * and STABILITY.md says the listing does not change. The 2026-07-28 step can
 * drop this once a listing change is announced (#498).
 */
function listedAsDraft07<T extends object>(schema: T): T {
  const standard = (schema as unknown as ZodLike)["~standard"];
  if (!standard?.jsonSchema) return schema;
  const pin = (io: "input" | "output") => (options: { target: string }) =>
    standard.jsonSchema[io]({ ...options, target: "draft-07" });
  return Object.create(schema, {
    "~standard": { value: { ...standard, jsonSchema: { input: pin("input"), output: pin("output") } } },
  });
}

/** How SDK v1 spelled a path in a validation message: `a.b[0].c`, or "object root". */
function dotPath(path: PropertyKey[]): string {
  if (path.length === 0) return "object root";
  return path.reduce<string>((acc, segment, index) => {
    if (index === 0) return String(segment);
    return typeof segment === "number" ? `${acc}[${segment}]` : `${acc}.${String(segment)}`;
  }, "");
}

/** SDK v1's wording of a failed validation: one line per issue, `message at path`. */
export function v1ValidationMessage(issues: Issue[]): string {
  return issues.map((i) => (i.path?.length ? `${i.message} at ${dotPath(i.path)}` : i.message)).join("\n");
}

const asToolError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

/** An error the SDK sends as a JSON-RPC error with this code and message. */
const rpcError = (code: number, message: string) => Object.assign(new Error(message), { code });

/**
 * What a tools/call that failed answers, in SDK v1's words: an unknown or
 * disabled tool, or an argument that failed validation, is an error *result*
 * reading `MCP error -32602: ...`. Anything else is passed through.
 */
export function toolCallAnswer(
  name: string,
  args: unknown,
  schema: unknown,
  result: any,
): unknown {
  const first = result?.isError ? result.content?.[0] : undefined;
  const prefix = `Input validation error: Invalid arguments for tool ${name}: `;
  if (first?.type === "text" && typeof first.text === "string" && first.text.startsWith(prefix) && canParse(schema)) {
    const parsed = schema.safeParse(args ?? {});
    if (!parsed.success) return asToolError(`MCP error ${INVALID_PARAMS}: ${prefix}${v1ValidationMessage(parsed.error.issues)}`);
  }
  return result;
}

/**
 * Keep what a client sees from this server exactly as it was on MCP SDK v1.
 * Call it before registering any tool or prompt. Pinned by tests/contract/.
 *
 * SDK v2 differs from v1 in places a client can see, and this puts each back
 * (**Why:** STABILITY.md: what an installed client gets does not change, and a
 * client may match on these texts):
 *
 * - `tools/list` carries `inputSchema.$schema` as draft-07 (v2: 2020-12).
 * - `tools/list` carries `execution: { taskSupport: "forbidden" }` on every
 *   tool (v2 leaves `execution` off).
 * - A tools/call for an unknown or disabled tool, or with an argument that
 *   fails validation, is an error result reading `MCP error -32602: ...` with
 *   v1's wording of the issue (v2: a protocol error, or other wording).
 * - Any other error a handler throws carries the prefix `MCP error <code>: `
 *   in its message, as v1's McpError did (v2 leaves it off). That covers an
 *   unknown prompt and a prompt argument that fails validation, worded as v1.
 * - A request whose own shape is invalid (a tools/call with no `name`, say) is
 *   a -32603 error whose message is the validator's JSON, as in v1 (v2: -32602
 *   and "Invalid <method> request: " in front).
 *
 * It depends on the exact messages and on `_requestHandlers` of the pinned
 * SDK version: bump `@modelcontextprotocol/server` only with tests/contract/
 * green (docs/internals/releasing.md).
 */
const wired = new WeakSet<McpServer>();

export function keepLegacyWire(server: McpServer): void {
  // Wrapping twice would stack the wrappers and prefix errors twice.
  if (wired.has(server)) return;
  wired.add(server);
  const toolSchemas = new Map<string, unknown>();
  const promptSchemas = new Map<string, unknown>();

  const registerTool = server.registerTool.bind(server) as (name: string, config: any, callback: unknown) => any;
  (server as { registerTool: unknown }).registerTool = (name: string, config: any, callback: unknown) => {
    toolSchemas.set(name, config?.inputSchema);
    const tool = registerTool(
      name,
      config?.inputSchema ? { ...config, inputSchema: listedAsDraft07(config.inputSchema) } : config,
      callback,
    );
    tool.execution = { taskSupport: "forbidden" };
    return tool;
  };

  const registerPrompt = server.registerPrompt.bind(server) as (name: string, config: any, callback: unknown) => any;
  (server as { registerPrompt: unknown }).registerPrompt = (name: string, config: any, callback: unknown) => {
    promptSchemas.set(name, config?.argsSchema);
    return registerPrompt(name, config, callback);
  };

  const lowLevel = server.server as unknown as {
    setRequestHandler: (...args: any[]) => void;
    _requestHandlers: Map<string, RequestHandler>;
  };
  const install = lowLevel.setRequestHandler.bind(lowLevel);
  lowLevel.setRequestHandler = (method: string, ...rest: unknown[]) => {
    install(method, ...rest);
    // Wrap what the SDK stored (its own validation included), so an error it
    // raises before our handler runs is reworded too.
    const stored = lowLevel._requestHandlers.get(method);
    if (stored) lowLevel._requestHandlers.set(method, answeringLikeV1(method, stored, { toolSchemas, promptSchemas }));
  };
}

function answeringLikeV1(
  method: string,
  handler: RequestHandler,
  schemas: { toolSchemas: Map<string, unknown>; promptSchemas: Map<string, unknown> },
): RequestHandler {
  return async (request, ctx) => {
    try {
      const result = await handler(request, ctx);
      return method === "tools/call"
        ? toolCallAnswer(request.params?.name, request.params?.arguments, schemas.toolSchemas.get(request.params?.name), result)
        : result;
    } catch (error) {
      if (!ProtocolError.isInstance(error)) throw error;
      const { code, message } = error;
      // The SDK checked the request's own shape and found it invalid.
      const shape = /^Invalid [^ ]+ request: ([\s\S]*)$/.exec(message);
      if (shape) throw rpcError(INTERNAL_ERROR, shape[1]);
      if (method === "tools/call" && code === INVALID_PARAMS && /^Tool .+ (not found|disabled)$/.test(message)) {
        return asToolError(`MCP error ${code}: ${message}`);
      }
      const name: unknown = request.params?.name;
      const promptPrefix = `Invalid arguments for prompt ${String(name)}: `;
      if (method === "prompts/get" && message.startsWith(promptPrefix)) {
        const schema = schemas.promptSchemas.get(String(name));
        const parsed = canParse(schema) ? schema.safeParse(request.params?.arguments ?? {}) : undefined;
        if (parsed && !parsed.success) {
          throw rpcError(code, `MCP error ${code}: ${promptPrefix}${v1ValidationMessage(parsed.error.issues)}`);
        }
      }
      throw rpcError(code, `MCP error ${code}: ${message}`);
    }
  };
}
