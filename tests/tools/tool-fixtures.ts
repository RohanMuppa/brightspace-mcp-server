import type { McpServer } from "@modelcontextprotocol/server";
import type { D2LApiClient } from "../../src/api/index.js";
import { vi } from "vitest";

type Handler = (args: unknown) => Promise<any>;
type Register<T extends unknown[] = []> = (server: McpServer, client: D2LApiClient, ...options: T) => void;

/** Capture exactly one tool handler; separate calls keep separate clients. */
export function captureTool(register: (server: McpServer) => void) {
  let call!: Handler;
  let meta: any;
  let registrations = 0;
  register({
    registerTool(_name: string, metadata: unknown, handler: Handler) {
      registrations += 1;
      call = handler;
      meta = metadata;
    },
  } as unknown as McpServer);
  if (registrations !== 1) throw new Error(`Expected exactly one tool registration, got ${registrations}`);
  return { call, meta };
}

export function toolHandler<T extends unknown[]>(register: Register<T>, client: object, ...options: T): Handler {
  return captureTool(server => register(server, client as D2LApiClient, ...options)).call;
}

export const parse = (result: any) => JSON.parse(result.content[0].text);
type ToolResult = { content: Array<{ type: string; text?: string }> };
export const textOf = (result: ToolResult) => result.content.map(part => part.text ?? "").join("\n");
export function textBlock(result: ToolResult, index = 0) {
  const block = result.content[index];
  if (typeof block.text !== "string") throw new Error(`Expected text in content[${index}]`);
  return block.text;
}

export const le = (id: number, path: string) => `/d2l/api/le/1.0/${id}${path}`;
export const lp = (path: string) => `/d2l/api/lp/1.0${path}`;

export function courseClient(respond: (path: string) => unknown) {
  const requested: string[] = [];
  const get = vi.fn(async (path: string) => {
    requested.push(path);
    return respond(path);
  });
  return { requested, get };
}

export function courseTool(register: Register, respond: (path: string) => unknown) {
  const { requested, get } = courseClient(respond);
  return { call: toolHandler(register, { le, get }), requested };
}

/** A promise that a test can settle by hand. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

/** Hold every request until all have started, then answer in reverse listing order. */
export function reverseReplies(ids: number[]) {
  const started: number[] = [];
  const answered: number[] = [];
  const replies = new Map(ids.map(id => [id, deferred<void>()]));
  const finished = deferred<void>();
  function wait(id: number) {
    started.push(id);
    // Subscribe before releasing any reply, including the last request to arrive.
    const response = replies.get(id)!.promise.then(() => {
      answered.push(id);
      if (answered.length === ids.length) finished.resolve();
    });
    if (started.length === ids.length) {
      for (const reply of [...replies.values()].reverse()) reply.resolve();
    }
    return response;
  }
  return { wait, started, answered, finished: finished.promise };
}
