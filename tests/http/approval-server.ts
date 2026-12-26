import { vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { D2LApiClient } from "../../src/api/client.js";
import { startHttpServer, type RunningHttpServer } from "../../src/http-server.js";
import { CLIENT_ELICITATION_HEADER } from "../../src/shared-runtime.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import { BASE_URL, school } from "./school.js";

export const TOKEN = "t".repeat(48);
type Action = "accept" | "decline" | "cancel";

export function approvalServer(protocol: "legacy" | "2026-07-28") {
  const config = school();
  let running: RunningHttpServer | undefined;
  const clients: Client[] = [];

  async function close() {
    vi.unstubAllGlobals();
    await Promise.all(clients.splice(0).map(client => client.close().catch(() => {})));
    await running?.close();
    running = undefined;
  }

  async function start(onAuthExpired: () => Promise<boolean>) {
    const tokenManager = { getToken: async () => null } as unknown as TokenManager;
    const apiClient = new D2LApiClient({ baseUrl: BASE_URL, tokenManager, onAuthExpired });
    running = await startHttpServer({ runtime: { config, version: "test", tokenManager, apiClient }, token: TOKEN, port: 0 });
    return running.url;
  }

  async function connect(url: string, declare?: { form: Record<string, never> }, answer?: (message: string) => Action | Promise<Action>) {
    const client = new Client({ name: "chat", version: "1" }, {
      capabilities: declare ? { elicitation: declare } : {},
      ...(protocol === "2026-07-28" && { versionNegotiation: { mode: { pin: protocol } } }),
    });
    const asked: string[] = [];
    if (answer) {
      client.setRequestHandler("elicitation/create", async ({ params }) => {
        asked.push(params.message);
        return { action: await answer(params.message) };
      });
    }
    const headers: Record<string, string> = { Authorization: "Bearer " + TOKEN };
    // Only the legacy relay carries capabilities from initialize in a header.
    if (protocol === "legacy" && declare) {
      headers[CLIENT_ELICITATION_HEADER] = JSON.stringify(Object.keys(declare).length ? declare : { form: {} });
    }
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    clients.push(client);
    return { client, asked };
  }

  return { start, close, connect };
}

