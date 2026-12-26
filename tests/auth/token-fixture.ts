import { vi } from "vitest";
import type { TokenData } from "../../src/types/index.js";

export const BASE_URL = "https://purdue.brightspace.com";

export const tokenNamed = (accessToken: string, extra: Partial<TokenData> = {}): TokenData => ({
  accessToken,
  tenantOrigin: BASE_URL,
  capturedAt: Date.now(),
  expiresAt: Date.now() + 3_600_000,
  source: "browser",
  ...extra,
});

export function stubStore(saved: TokenData | null = null) {
  return {
    load: vi.fn(async () => saved),
    save: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    saveIfCurrent: vi.fn(async () => true),
    clearIfCurrent: vi.fn(async () => true),
  };
}

