import { vi } from "vitest";
import { initUpdateChecker, type UpdateCheckDeps } from "../../src/utils/update-checker.js";

export const registry = (version = "2.0.0") => vi.fn(async () => ({
  ok: true, status: 200, json: async () => ({ version }),
})) as unknown as typeof fetch;
export const check = (options: UpdateCheckDeps) => initUpdateChecker({ env: {}, installedVersion: "1.0.0", ...options });

export function seedNotice(installedVersion = "1.0.0", latest = "2.0.0") {
  return check({ installedVersion, installKind: "npm-install", fetchImpl: registry(latest) });
}

