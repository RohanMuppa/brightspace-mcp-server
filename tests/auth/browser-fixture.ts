import { vi } from "vitest";
import type { AppConfig } from "../../src/types/index.js";
import type { OnMfaChallenge } from "../../src/auth/sso-flow.js";

export const mocks = {
  load: vi.fn(), save: vi.fn(), launch: vi.fn(), mint: vi.fn(), login: vi.fn(),
  announce: undefined as OnMfaChallenge | undefined,
  automatic: undefined as (() => void) | undefined,
};

vi.mock("../../src/auth/browser-state-store.js", () => ({
  BrowserStateStore: class { load = mocks.load; save = mocks.save; },
}));
vi.mock("playwright", () => ({ chromium: { launch: mocks.launch } }));

export function browserConfig(sessionDir: string, headless = true): AppConfig {
  return {
    baseUrl: "https://school.example", sessionDir, tokenTtl: 3600,
    headless, username: "student", password: "dummy", courseFilter: {},
  } as AppConfig;
}

export function fakeBrowser() {
  const page = { on: vi.fn(), removeListener: vi.fn() };
  const context = {
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => {}),
    storageState: vi.fn(async () => ({ cookies: [], origins: [] })),
  };
  const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => {}) };
  return { page, context, browser };
}

