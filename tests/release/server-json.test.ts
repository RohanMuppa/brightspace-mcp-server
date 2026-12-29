import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * server.json is the MCP registry manifest. Registry entries are pinned to
 * a version, so a manifest that lags package.json advertises a stale
 * package. Keep the two in lockstep; bump both in the same commit.
 * The lockfile too (rule:version-bump in AGENTS.md).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (name: string) => JSON.parse(readFileSync(resolve(root, name), "utf-8"));

describe("server.json", () => {
  const pkg = read("package.json");
  const manifest = read("server.json");

  it("carries the same version as package.json at the top level", () => {
    expect(manifest.version).toBe(pkg.version);
  });

  it("uses the same MCP name in the npm package and registry manifest", () => {
    expect(pkg.mcpName, "package.json mcpName must not be blank").toMatch(/\S/);
    expect(manifest.name, "server.json name must match package.json mcpName").toBe(pkg.mcpName);
  });

  it("carries the npm package identity, version and stdio transport", () => {
    expect(manifest.packages).toHaveLength(1);
    expect(manifest.packages[0].registryType).toBe("npm");
    expect(manifest.packages[0].identifier).toBe(pkg.name);
    expect(manifest.packages[0].version).toBe(pkg.version);
    expect(manifest.packages[0].transport?.type).toBe("stdio");
  });

  it("matches package-lock.json in both of its version fields", () => {
    const lock = read("package-lock.json");
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
  });

  it("declares the environment variables the server reads", () => {
    const names = (manifest.packages[0].environmentVariables ?? []).map(
      (v: { name: string }) => v.name
    );
    for (const expected of [
      "D2L_BASE_URL",
      "D2L_SESSION_DIR",
      "D2L_HEADLESS",
      "D2L_TOKEN_TTL",
      "D2L_INCLUDE_COURSES",
      "D2L_EXCLUDE_COURSES",
      "D2L_ACTIVE_ONLY",
      "D2L_CURRENT_ONLY",
      "D2L_NO_UPDATE_CHECK",
    ]) {
      expect(names).toContain(expected);
    }
  });
});

/**
 * gemini-extension.json is what Gemini CLI installs and what its extension
 * gallery lists. Its contextFileName stays an empty list: without it, Gemini
 * loads the root GEMINI.md, which imports the contributor rules in AGENTS.md,
 * into every student's chat.
 */
describe("gemini-extension.json", () => {
  const pkg = read("package.json");
  const ext = read("gemini-extension.json");

  it("carries the same version as package.json", () => {
    expect(ext.version).toBe(pkg.version);
  });

  it("loads no context file, so the contributor GEMINI.md stays out of student chats", () => {
    expect(ext.contextFileName).toEqual([]);
  });

  it("starts the published package the way every other app does", () => {
    expect(Object.keys(ext.mcpServers).sort().join("|")).toBe("brightspace");
    expect(ext.mcpServers.brightspace).toEqual({ command: "npx", args: ["-y", `${pkg.name}@latest`] });
  });
});
