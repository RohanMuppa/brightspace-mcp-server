import { InMemoryTransport, type JSONRPCMessage } from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";

/** Match replies by id, including when a relay starts the runtime on the first request. */
export function rawRequests(client: InMemoryTransport) {
  const waiting = new Map<number, (message: JSONRPCMessage) => void>();
  client.onmessage = (message) => {
    if ("method" in message || !("id" in message) || typeof message.id !== "number") return;
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };

  let nextId = 1;
  return async (method: string, params?: Record<string, unknown>) => {
    const id = nextId++;
    const reply = new Promise<any>((resolve) => waiting.set(id, resolve));
    await client.send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    return reply;
  };
}

export async function connectRaw(server: McpServer, protocolVersion: string, toClose: Array<() => Promise<void>>) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const request = rawRequests(client);
  toClose.push(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(transport);
  await client.start();
  const initialized = await request("initialize", {
    protocolVersion, capabilities: {}, clientInfo: { name: "contract-client", version: "1.0.0" },
  });
  await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { initialized, request };
}

export const TOKEN = "t".repeat(40);

export async function postRpc(url: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // An SSE or plain-text answer is frozen as its text.
  }
  return { status: response.status, body: parsed };
}

