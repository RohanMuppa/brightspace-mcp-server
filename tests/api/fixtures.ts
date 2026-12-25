import type { TokenManager } from "../../src/auth/token-manager.js";
import type { TokenData } from "../../src/types/index.js";

export const BASE_URL = "https://purdue.brightspace.com";
export const VERSIONS_URL = `${BASE_URL}/d2l/api/versions/`;
export const EXPIRED_STUB =
  '<html><head><script>window.location.replace("/d2l/login?sessionExpired=1");</script></head></html>';

export const token = (accessToken = "test-token-12345678"): TokenData => ({
  accessToken, capturedAt: Date.now(), expiresAt: Date.now() + 3_600_000, source: "browser",
});

export function tokenManager(stored: TokenData | null = null) {
  const manager = {
    cleared: 0,
    get current() { return stored; },
    getToken: async () => stored,
    async setToken(next: TokenData) { stored = next; },
    async clearToken() {
      stored = null;
      manager.cleared++;
    },
    isValid: (value: TokenData) => value.expiresAt > Date.now(),
    needsRefresh: async () => stored === null,
  };
  return manager as unknown as TokenManager & { cleared: number; current: TokenData | null };
}

export const versions = (lp = "1.62", le = "1.96") => [
  { ProductCode: "lp", LatestVersion: lp },
  { ProductCode: "le", LatestVersion: le },
];

export const versionsResponse = () => ({ ok: true, status: 200, json: async () => versions("1.56", "1.91") });

export const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({
  ok: status >= 200 && status < 300, status, headers: new Headers(headers),
  text: async () => JSON.stringify(body),
  json: async () => body,
});

export const jsonResponse = (body: unknown) => reply(body, 200, { "content-type": "application/json" });
