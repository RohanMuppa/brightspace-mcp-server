import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { reportingSettings } from "../../src/utils/config.js";
import { ENDPOINT } from "../../src/utils/telemetry-settings.js";

describe("the test suite and the real usage collector", () => {
  it("leaves reporting off for every process that inherits the suite's environment", () => {
    expect(reportingSettings(null, "https://school.invalid").telemetry).toBe(false);
  });

  it("blocks the collector's address in-process", async () => {
    for (const address of [ENDPOINT, new URL("/v1/diagnostics", ENDPOINT), new Request(ENDPOINT)]) {
      await expect(fetch(address)).rejects.toThrow("never send a real usage report");
    }
  });

  it("turns reporting off in every child server given its own environment", () => {
    const files = readdirSync("tests", { recursive: true, encoding: "utf8" })
      .filter(name => name.endsWith(".test.ts")).map(name => join("tests", name));
    const launchers = [...files, "scripts/install-smoke.mjs"].filter(name => {
      const text = readFileSync(name, "utf8");
      return /process\.execPath/.test(text) && /"index\.js"|build\/index\.js/.test(text);
    });
    expect(launchers.length).toBeGreaterThan(3);
    const missing = launchers.filter(name =>
      !/D2L_ANONYMOUS_TELEMETRY: "false"|env: \{ \.\.\.process\.env,/.test(readFileSync(name, "utf8")));
    expect(missing).toEqual([]);
  });
});
