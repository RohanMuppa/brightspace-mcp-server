import { afterEach, describe, expect, it } from "vitest";
import { startHttpServer, type RunningHttpServer } from "../../src/http-server.js";
import type { ServerRuntime } from "../../src/server.js";

/**
 * The v2 MCP SDK can serve protocol revision 2026-07-28, but this server serves
 * only 2025-11-25 and older until that is turned on deliberately (#498, phase 2
 * step 3). If a later SDK or a change to src/http-server.ts starts negotiating
 * it, this fails. See "The MCP SDK" in docs/internals/architecture.md.
 */

const TOKEN = "t".repeat(40);
const runtime = {
  config: { baseUrl: "https://school.example", sessionDir: "/nonexistent", tokenTtl: 3600, headless: true, courseFilter: {} },
  version: "0.0.0-test",
  tokenManager: {},
  apiClient: {},
} as unknown as ServerRuntime;

const envelope = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "probe", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

let running: RunningHttpServer | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

async function post(body: unknown, headers: Record<string, string> = {}) {
  running ??= await startHttpServer({ runtime, token: TOKEN, port: 0 });
  const response = await fetch(running.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

describe("older protocol revisions only", () => {
  it("answers an initialize that asks for 2026-07-28 with 2025-11-25", async () => {
    const { status, text } = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "probe", version: "1" } },
    });
    expect(status).toBe(200);
    expect(text).toContain('"protocolVersion":"2025-11-25"');
    expect(text).not.toContain("2026-07-28");
  });

  it("refuses subscriptions/listen, which only 2026-07-28 has", async () => {
    // Sent as a plain legacy request and as one that claims the new revision.
    const plain = await post({ jsonrpc: "2.0", id: 3, method: "subscriptions/listen", params: { filter: {} } });
    expect(plain.text).toContain('"code":-32601');
    const claimed = await post(
      { jsonrpc: "2.0", id: 4, method: "subscriptions/listen", params: { _meta: envelope, filter: {} } },
      { "mcp-protocol-version": "2026-07-28" },
    );
    expect(claimed.status).toBe(400);
    expect(claimed.text).toContain("Unsupported protocol version");
  });

  it("lists exactly the older revisions it serves", async () => {
    const { SERVED_PROTOCOL_VERSIONS } = await import("../../src/server.js");
    expect(SERVED_PROTOCOL_VERSIONS).toEqual(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"]);
    expect(SERVED_PROTOCOL_VERSIONS).not.toContain("2026-07-28");
  });

  it("refuses a server/discover probe and a request that carries the 2026-07-28 envelope", async () => {
    for (const method of ["server/discover", "tools/list"]) {
      const { status, text } = await post(
        { jsonrpc: "2.0", id: 2, method, params: { _meta: envelope } },
        { "mcp-protocol-version": "2026-07-28" },
      );
      expect(status).toBe(400);
      expect(text).toContain("Unsupported protocol version");
    }
  });
});
