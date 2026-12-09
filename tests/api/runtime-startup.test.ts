/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRuntime } from "../../src/runtime.js";
import { createRuntime as createRuntimeFromServer } from "../../src/server.js";
import { versionCacheFileName } from "../../src/api/version-cache.js";
import type { AppConfig } from "../../src/types/index.js";

// The test setup replaces the file cache with an in-memory one; the last describe tests the real one.
vi.unmock("../../src/api/version-cache.js");

/**
 * The runtime starts reading from Brightspace (warm-up) before the tools and
 * the MCP SDK have loaded, which only works while src/runtime.ts imports the
 * session and the API client and nothing more.
 */

const BASE_URL = "https://purdue.brightspace.com";
const VERSIONS_URL = `${BASE_URL}/d2l/api/versions/`;

describe("starting a runtime", () => {
  const built = fileURLToPath(new URL("../../build/runtime.js", import.meta.url));

  it.skipIf(!existsSync(built) || typeof registerHooks !== "function")("builds the session and API client without loading the MCP SDK or any tool", async () => {
    const script = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
      await import(${JSON.stringify(pathToFileURL(built).href)});
      console.log(JSON.stringify({
        sdk: loaded.filter((url) => url.includes("/@modelcontextprotocol/")),
        tools: loaded.filter((url) => url.includes("/build/tools/")),
        prompts: loaded.filter((url) => url.includes("/build/prompts/")),
        client: loaded.some((url) => url.endsWith("/build/api/client.js")),
      }));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    await new Promise((resolve) => child.once("exit", resolve));

    expect(JSON.parse(out.trim())).toEqual({ sdk: [], tools: [], prompts: [], client: true });
  }, 30_000);

  it("is the same createRuntime that server.ts exports", () => {
    expect(createRuntimeFromServer).toBe(createRuntime);
  });

  describe("when Brightspace refuses the saved token", () => {
    let sessionDir: string;
    let originalFetch: typeof global.fetch;
    let runtime: ReturnType<typeof createRuntime> | undefined;

    beforeEach(() => {
      sessionDir = mkdtempSync(join(tmpdir(), "bs-runtime-401-"));
      originalFetch = global.fetch;
      global.fetch = vi.fn(async (url: string) => url === VERSIONS_URL
        ? { ok: true, status: 200, json: async () => [{ ProductCode: "lp", LatestVersion: "1.64" }, { ProductCode: "le", LatestVersion: "1.100" }] }
        : { ok: false, status: 401, headers: new Headers(), text: async () => "" }) as unknown as typeof global.fetch;
    });
    afterEach(async () => {
      global.fetch = originalFetch;
      await runtime?.apiClient.versionCacheSettled();
      runtime = undefined;
      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("starts the sign-in through the runtime's AuthRunner, loading the prompt code on first use", async () => {
      runtime = createRuntime({ baseUrl: BASE_URL, sessionDir, tokenTtl: 3600, headless: true, courseFilter: { activeOnly: true } }, "test");
      const token = { accessToken: "t", capturedAt: Date.now(), expiresAt: Date.now() + 3_600_000, source: "browser" as const };
      vi.spyOn(runtime.tokenManager, "getToken").mockResolvedValue(token);
      const signIn = vi.spyOn(runtime.authRunner!, "run").mockResolvedValue(false);

      await expect(runtime.apiClient.get(runtime.apiClient.lp("/users/whoami"))).rejects.toThrow();

      expect(signIn).toHaveBeenCalledTimes(1);
    });
  });
});

describe("a runtime's saved API versions", () => {
  let sessionDir: string;
  let originalFetch: typeof global.fetch;
  let versionRequests: number;
  // The runtime saves in the background; the folder must outlive that write, or the delete fails with ENOTEMPTY.
  let runtimes: ReturnType<typeof createRuntime>[];
  const start = (override: Partial<AppConfig> = {}) => {
    const runtime = createRuntime({ ...config(), ...override }, "test");
    runtimes.push(runtime);
    return runtime;
  };

  const config = (): AppConfig => ({ baseUrl: BASE_URL, sessionDir, tokenTtl: 3600, headless: true, courseFilter: { activeOnly: true } });

  beforeEach(() => {
    sessionDir = mkdtempSync(join(tmpdir(), "bs-runtime-start-"));
    versionRequests = 0;
    runtimes = [];
    originalFetch = global.fetch;
    global.fetch = vi.fn(async (url: string) => {
      if (url !== VERSIONS_URL) throw new Error(`unexpected request to ${url}`);
      versionRequests++;
      return {
        ok: true,
        status: 200,
        json: async () => [{ ProductCode: "lp", LatestVersion: "1.64" }, { ProductCode: "le", LatestVersion: "1.100" }],
      };
    }) as unknown as typeof global.fetch;
  });
  afterEach(async () => {
    global.fetch = originalFetch;
    await Promise.all(runtimes.map((runtime) => runtime.apiClient.versionCacheSettled()));
    rmSync(sessionDir, { recursive: true, force: true });
  });

  it("are kept in the account's session directory, so the next runtime does not ask Brightspace", async () => {
    await start().apiClient.ensureVersions();
    expect(versionRequests).toBe(1);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(join(sessionDir, versionCacheFileName(BASE_URL)), "utf-8"))).toMatchObject({ origin: BASE_URL, lp: "1.64", le: "1.100" }));

    const next = start();

    await expect(next.apiClient.ensureVersions()).resolves.toEqual({ lp: "1.64", le: "1.100" });
    expect(versionRequests).toBe(1);
  });

  it("are not shared with a runtime for another school", async () => {
    await start().apiClient.ensureVersions();
    await vi.waitFor(() => expect(existsSync(join(sessionDir, versionCacheFileName(BASE_URL)))).toBe(true));

    await start({ baseUrl: "https://elsewhere.brightspace.com" }).apiClient.ensureVersions().catch(() => {});

    expect(versionRequests).toBe(1);
    expect(vi.mocked(global.fetch)).toHaveBeenCalledWith(
      "https://elsewhere.brightspace.com/d2l/api/versions/",
      expect.anything(),
    );
  });
});
