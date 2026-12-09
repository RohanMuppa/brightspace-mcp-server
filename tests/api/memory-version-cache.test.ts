import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "../../src/runtime.js";

/**
 * The test setup keeps the discovered API versions in memory, so a test that
 * removes its session folder never races the runtime's background save into it
 * (see tests/setup/memory-version-cache.ts). This pins that default.
 */

const BASE_URL = "https://purdue.brightspace.com";

describe("a runtime started inside a test", () => {
  let sessionDir: string;

  beforeEach(() => {
    sessionDir = mkdtempSync(join(tmpdir(), "bs-memory-versions-"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([
      { ProductCode: "lp", LatestVersion: "1.64" },
      { ProductCode: "le", LatestVersion: "1.100" },
    ]), { status: 200, headers: { "content-type": "application/json" } })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(sessionDir, { recursive: true, force: true });
  });

  it("writes nothing into its session folder after discovering the versions", async () => {
    const runtime = createRuntime({ baseUrl: BASE_URL, sessionDir, tokenTtl: 3600, headless: true, courseFilter: { activeOnly: true } }, "test");

    await runtime.apiClient.ensureVersions();
    await runtime.apiClient.versionCacheSettled();

    expect(readdirSync(sessionDir)).toEqual([]);
  });
});
