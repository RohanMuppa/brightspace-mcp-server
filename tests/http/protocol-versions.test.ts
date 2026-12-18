import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { MAX_BODY_BYTES, startHttpServer, type RunningHttpServer } from "../../src/http-server.js";
import { LEGACY_PROTOCOL_VERSIONS, SERVED_PROTOCOL_VERSIONS, type ServerRuntime } from "../../src/server.js";
import { CLIENT_CAPABILITIES_KEY, PROTOCOL_VERSION_KEY } from "../../src/runtime-relay.js";

/**
 * Which protocol revisions the shared server serves, and to whom. Older
 * clients (they open with `initialize`) are served exactly as before
 * 2026-07-28 existed; a client that claims 2026-07-28 through its per-request
 * `_meta` envelope, or `server/discover`, is served that revision. See "The
 * MCP SDK" in docs/internals/architecture.md.
 */

const TOKEN = "t".repeat(40);
const runtime = {
  config: { baseUrl: "https://school.example", sessionDir: "/nonexistent", tokenTtl: 3600, headless: true, courseFilter: {} },
  version: "0.0.0-test",
  tokenManager: {},
  apiClient: {},
} as unknown as ServerRuntime;

const envelope = {
  [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
  [CLIENT_INFO_META_KEY]: { name: "probe", version: "1" },
  [CLIENT_CAPABILITIES_META_KEY]: {},
};
const modernHeaders = { "mcp-protocol-version": "2026-07-28" };

let running: RunningHttpServer | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

async function post(body: unknown, headers: Record<string, string> = {}, raw?: string) {
  running ??= await startHttpServer({ runtime, token: TOKEN, port: 0 });
  const response = await fetch(running.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: raw ?? JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

describe("the protocol revisions served", () => {
  it("lists exactly these, newest first", () => {
    expect(SERVED_PROTOCOL_VERSIONS).toEqual(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"]);
  });

  it("offers an older client the same five revisions it was always offered, never 2026-07-28", () => {
    expect(LEGACY_PROTOCOL_VERSIONS).toEqual(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"]);
  });

  it("spells the relay's copy of the envelope keys as the SDK does", () => {
    // The relay imports no SDK code at runtime, so it repeats these two strings.
    expect(CLIENT_CAPABILITIES_KEY).toBe(CLIENT_CAPABILITIES_META_KEY);
    expect(PROTOCOL_VERSION_KEY).toBe(PROTOCOL_VERSION_META_KEY);
  });
});

describe("a client that opens with initialize", () => {
  it("is answered 2025-11-25 when it asks for 2026-07-28", async () => {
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

  it.each(LEGACY_PROTOCOL_VERSIONS)("is answered %s when it asks for it", async (version) => {
    const { text } = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "probe", version: "1" } },
    });
    expect(text).toContain(`"protocolVersion":"${version}"`);
  });

  it("is refused subscriptions/listen, which only 2026-07-28 has", async () => {
    const { text } = await post({ jsonrpc: "2.0", id: 3, method: "subscriptions/listen", params: { filter: {} } });
    expect(text).toContain('"code":-32601');
  });
});

describe("a client that claims 2026-07-28", () => {
  it("negotiates it with server/discover and is served it", async () => {
    running = await startHttpServer({ runtime, token: TOKEN, port: 0 });
    const client = new Client({ name: "modern", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(new StreamableHTTPClientTransport(new URL(running.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      expect(client.getServerVersion()?.name).toBe("brightspace");
    } finally {
      await client.close();
    }
  });

  it("answers a server/discover probe with the revisions it serves", async () => {
    const { status, text } = await post(
      { jsonrpc: "2.0", id: 2, method: "server/discover", params: { _meta: envelope } },
      { ...modernHeaders, "mcp-method": "server/discover" },
    );
    expect(status).toBe(200);
    expect(text).toContain("2026-07-28");
    expect(text).not.toContain("2025-11-25");
  });

  it("is told which revisions are served when it claims one that is not", async () => {
    const { status, text } = await post(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { ...envelope, [PROTOCOL_VERSION_META_KEY]: "2099-01-01" } } },
      { "mcp-protocol-version": "2099-01-01", "mcp-method": "tools/list" },
    );
    expect(status).toBe(400);
    expect(text).toContain("2026-07-28");
  });

  it("is refused subscriptions/listen with method not found, and no stream is left open", async () => {
    const { status, text } = await post(
      { jsonrpc: "2.0", id: 4, method: "subscriptions/listen", params: { _meta: envelope, filter: {} } },
      { ...modernHeaders, "mcp-method": "subscriptions/listen" },
    );
    expect(status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ id: 4, error: { code: -32601 } });
  });

  describe("still passes every guard before the SDK sees the request", () => {
    const listBody = { jsonrpc: "2.0", id: 5, method: "tools/list", params: { _meta: envelope } };
    const headers = { ...modernHeaders, "mcp-method": "tools/list" };

    it("answers 401 without the token", async () => {
      expect((await post(listBody, { ...headers, authorization: "Bearer nope" })).status).toBe(401);
    });

    it("answers 403 for a foreign Origin and for a foreign Host", async () => {
      expect((await post(listBody, { ...headers, origin: "http://evil.example" })).status).toBe(403);
      // fetch will not send a Host of its own choosing; node:http will.
      running ??= await startHttpServer({ runtime, token: TOKEN, port: 0 });
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(
          running!.url,
          { method: "POST", headers: { ...headers, host: "evil.example", authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } },
          (res) => { res.resume(); resolve(res.statusCode ?? 0); },
        );
        req.once("error", reject);
        req.end(JSON.stringify(listBody));
      });
      expect(status).toBe(403);
    });

    it("answers 415 for another content type", async () => {
      expect((await post(listBody, { ...headers, "content-type": "text/plain" })).status).toBe(415);
    });

    it("answers 413 for a body over the cap", async () => {
      const big = JSON.stringify({ ...listBody, params: { _meta: envelope, pad: "x".repeat(MAX_BODY_BYTES) } });
      expect((await post(undefined, headers, big)).status).toBe(413);

      // post() has consumed the response. Stop this test's listener before
      // closing its connections, without waiting for the keep-alive timeout.
      const fixture = running!;
      const closed = fixture.close();
      fixture.server.closeAllConnections();
      await closed;
      running = undefined;
    });

    it("answers 405 to a GET", async () => {
      running ??= await startHttpServer({ runtime, token: TOKEN, port: 0 });
      const response = await fetch(running.url, { headers: { authorization: `Bearer ${TOKEN}`, ...modernHeaders } });
      expect(response.status).toBe(405);
    });

    it("answers a body that is not JSON with 400", async () => {
      expect((await post(undefined, headers, "{ not json")).status).toBe(400);
    });
  });

  describe("logs what a client got wrong as a warning, not as a server fault", () => {
    it("writes a WARN with no stack and no request content for a refused 2026-07-28 request", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const secret = "bsa1.SECRET-STATE-VALUE";
        const { status } = await post(
          { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_my_courses", requestState: secret, inputResponses: { approval: { action: "accept" } }, _meta: { [PROTOCOL_VERSION_META_KEY]: "2026-07-28" } } },
          { ...modernHeaders, "mcp-method": "tools/call", "mcp-name": "get_my_courses" },
        );
        expect(status).toBe(400);
        const lines = logged.mock.calls.map((call) => call.map(String).join(" "));
        const refusal = lines.filter((line) => line.includes("refused a 2026-07-28 request"));
        expect(refusal.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(line).not.toContain("[ERROR]");
          expect(line).not.toContain(secret);
          expect(line).not.toContain("approval");
          expect(line).not.toMatch(/\n\s+at /);
        }
        expect(refusal[0]).toContain("[WARN]");
      } finally {
        logged.mockRestore();
      }
    });
  });
});
