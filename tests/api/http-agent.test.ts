import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { D2LApiClient } from "../../src/api/client.js";
import { discoverVersions } from "../../src/api/version-discovery.js";
import { viaBrightspacePool, KEEP_ALIVE_MS } from "../../src/api/http-agent.js";
import type { TokenManager } from "../../src/auth/token-manager.js";

const VERSIONS = [
  { ProductCode: "lp", LatestVersion: "1.62" },
  { ProductCode: "le", LatestVersion: "1.96" },
];

const reply = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  text: async () => JSON.stringify(body),
  json: async () => body,
});

describe("the Brightspace connection pool", () => {
  let originalFetch: typeof global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = vi.fn(async (url: string) => reply(String(url).endsWith("/versions/") ? VERSIONS : { ok: true }));
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  const dispatcherOf = (call: number) => (fetchMock.mock.calls[call][1] as { dispatcher?: unknown }).dispatcher;

  it("hands out one pool, so every request shares a warm connection", () => {
    expect(viaBrightspacePool()).toHaveProperty("dispatcher");
    expect((viaBrightspacePool() as { dispatcher: unknown }).dispatcher).toBe((viaBrightspacePool() as { dispatcher: unknown }).dispatcher);
  });

  it("keeps an idle connection longer than an AI app's pause between calls", () => {
    expect(KEEP_ALIVE_MS).toBeGreaterThanOrEqual(60_000);
  });

  it("sends version discovery and API calls through the same pool", async () => {
    const tokenManager = {
      async getToken() {
        return { accessToken: "jwt", capturedAt: Date.now(), expiresAt: Date.now() + 3_600_000, source: "browser" };
      },
    } as unknown as TokenManager;
    const client = new D2LApiClient({ baseUrl: "https://purdue.brightspace.com", tokenManager });

    await client.get(client.lp("/users/whoami"));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(dispatcherOf(0)).toBeDefined();
    expect(dispatcherOf(1)).toBe(dispatcherOf(0));
  });

  it("uses the pool for a bare version discovery too", async () => {
    await discoverVersions("https://purdue.brightspace.com");
    expect(dispatcherOf(0)).toBeDefined();
  });
});
