import { describe, expect, it, vi } from "vitest";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { ServerRequestRouter } from "../../src/utils/server-request-router.js";

function fakeTransport() {
  const sent: JSONRPCMessage[] = [];
  const transport = {
    start: async () => {},
    close: async () => {},
    send: vi.fn(async (message: JSONRPCMessage) => { sent.push(message); }),
    onmessage: vi.fn(),
  } as unknown as Transport;
  return { transport, sent };
}

const question = (id: number) => ({ jsonrpc: "2.0" as const, id, method: "elicitation/create", params: {} });
const answerTo = (message: JSONRPCMessage) => ({ jsonrpc: "2.0", id: (message as { id: string }).id, result: { action: "accept" } });

describe("ServerRequestRouter", () => {
  it("gives every question an id no other call can share, and hands the answer back under the original id", async () => {
    const router = new ServerRequestRouter();
    const a = fakeTransport();
    const b = fakeTransport();
    router.attach(a.transport);
    router.attach(b.transport);

    // Both servers number their first question 0.
    await a.transport.send(question(0));
    await b.transport.send(question(0));
    const [idA, idB] = [a.sent[0], b.sent[0]].map((m) => (m as { id: string }).id);
    expect(idA).not.toBe(idB);

    expect(router.deliver(answerTo(a.sent[0]))).toBe(true);
    expect(a.transport.onmessage).toHaveBeenCalledWith({ jsonrpc: "2.0", id: 0, result: { action: "accept" } });
    expect(b.transport.onmessage).not.toHaveBeenCalled();
  });

  it("takes an answer once", async () => {
    const router = new ServerRequestRouter();
    const a = fakeTransport();
    router.attach(a.transport);
    await a.transport.send(question(0));
    expect(router.deliver(answerTo(a.sent[0]))).toBe(true);
    expect(router.deliver(answerTo(a.sent[0]))).toBe(false);
  });

  it("forgets the questions of a call that ended", async () => {
    const router = new ServerRequestRouter();
    const a = fakeTransport();
    const detach = router.attach(a.transport);
    await a.transport.send(question(0));
    detach();
    expect(router.deliver(answerTo(a.sent[0]))).toBe(false);
    expect(a.transport.onmessage).not.toHaveBeenCalled();
  });

  it("renumbers a cancellation to the id the client was given", async () => {
    const router = new ServerRequestRouter();
    const a = fakeTransport();
    router.attach(a.transport);
    await a.transport.send(question(3));
    await a.transport.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3, reason: "x" } });
    expect(a.sent[1]).toEqual({
      jsonrpc: "2.0", method: "notifications/cancelled",
      params: { requestId: (a.sent[0] as { id: string }).id, reason: "x" },
    });
  });

  it("forgets a question the moment it is withdrawn, but still recognises a late answer as an answer", async () => {
    const router = new ServerRequestRouter();
    const a = fakeTransport();
    router.attach(a.transport);
    await a.transport.send(question(3));
    const answer = answerTo(a.sent[0]);
    await a.transport.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } });

    expect(router.deliver(answer)).toBe(false);
    expect(a.transport.onmessage).not.toHaveBeenCalled();
    expect(ServerRequestRouter.isRoutedAnswer(answer)).toBe(true);
  });

  it("leaves everything else the server sends alone", async () => {
    const router = new ServerRequestRouter();
    const a = fakeTransport();
    router.attach(a.transport);
    const result = { jsonrpc: "2.0" as const, id: 7, result: {} };
    const progress = { jsonrpc: "2.0" as const, method: "notifications/progress", params: { progressToken: 1, progress: 1 } };
    const unrelatedCancel = { jsonrpc: "2.0" as const, method: "notifications/cancelled", params: { requestId: 99 } };
    await a.transport.send(result);
    await a.transport.send(progress);
    await a.transport.send(unrelatedCancel);
    expect(a.sent).toEqual([result, progress, unrelatedCancel]);
  });

  it.each([
    ["a result", { jsonrpc: "2.0", id: "bs-x", result: {} }, true],
    ["an error", { jsonrpc: "2.0", id: "bs-x", error: { code: 1, message: "m" } }, true],
    ["a request with that id", { jsonrpc: "2.0", id: "bs-x", method: "tools/call" }, false],
    ["another id", { jsonrpc: "2.0", id: "x", result: {} }, false],
    ["a number", { jsonrpc: "2.0", id: 1, result: {} }, false],
    ["no result or error", { jsonrpc: "2.0", id: "bs-x" }, false],
  ])("isRoutedAnswer: %s", (_name, body, expected) => {
    expect(ServerRequestRouter.isRoutedAnswer(body)).toBe(expected);
  });

  it.each([
    ["a client's request", { jsonrpc: "2.0", id: "bs-x", method: "tools/call", params: {} }],
    ["a numeric id", { jsonrpc: "2.0", id: 1, result: {} }],
    ["an answer with no result or error", { jsonrpc: "2.0", id: "bs-x" }],
    ["a batch", [{ jsonrpc: "2.0", id: "bs-x", result: {} }]],
    ["null", null],
    ["text", "hello"],
  ])("does not claim %s", (_name, body) => {
    expect(new ServerRequestRouter().deliver(body)).toBe(false);
  });
});
