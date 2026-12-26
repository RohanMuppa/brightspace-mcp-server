import { D2LApiClient } from "../../src/api/client.js";
import type { D2LApiClientOptions } from "../../src/api/types.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import { BASE_URL, token, versions } from "./fixtures.js";

export async function streamClient(
  timeoutMs: number, retry: D2LApiClientOptions["retry"],
  serve: (signal: AbortSignal) => Response | Promise<Response>,
) {
  const tokenManager = {
    getToken: async () => token("t"),
    async setToken() {},
    async clearToken() {},
    isValid: () => true,
    needsRefresh: async () => false,
  } as unknown as TokenManager;
  global.fetch = async (url, init) =>
    String(url).includes("/d2l/api/versions/") ? Response.json(versions()) : serve(init!.signal!);
  const client = new D2LApiClient({ baseUrl: BASE_URL, tokenManager, timeoutMs, retry });
  await client.initialize();
  return client;
}

