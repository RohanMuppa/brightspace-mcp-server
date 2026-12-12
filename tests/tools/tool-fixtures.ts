import type { McpServer } from "@modelcontextprotocol/server";
import type { D2LApiClient } from "../../src/api/index.js";
import { vi } from "vitest";

type Handler = (args: unknown) => Promise<any>;
type Register<T extends unknown[] = []> = (server: McpServer, client: D2LApiClient, ...options: T) => void;

/** Each registration captures its own handler, even when a test creates several clients. */
export function captureTool(register: (server: McpServer) => void) {
  let call!: Handler;
  let meta: any;
  register({
    registerTool(_name: string, metadata: unknown, handler: Handler) {
      call = handler;
      meta = metadata;
    },
  } as unknown as McpServer);
  return { call, meta };
}

export function toolHandler<T extends unknown[]>(register: Register<T>, client: object, ...options: T): Handler {
  return captureTool(server => register(server, client as D2LApiClient, ...options)).call;
}

export const parse = (result: any) => JSON.parse(result.content[0].text);
export const textOf = (result: any) => result.content.map((c: any) => c.text ?? "").join("\n");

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
