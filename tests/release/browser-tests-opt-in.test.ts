import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * rule:browser-tests-opt-in. CI has no Chromium, so a browser test that runs
 * by default fails there and blocks every PR. Three things keep that true:
 * installs skip the browser download, no workflow turns the opt-in on, and any
 * test that launches a real browser reads BRIGHTSPACE_TEST_BROWSER first.
 */

const root = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");

function files(dir: string, pattern: RegExp): string[] {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    return entry.isDirectory() ? files(relative, pattern) : pattern.test(entry.name) ? [relative] : [];
  });
}

describe("browser tests stay opt-in", () => {
  const workflows = files(".github/workflows", /\.ya?ml$/);

  it("finds the workflows and tests it guards", () => {
    expect(workflows).toContain(".github/workflows/ci.yml");
    expect(files("tests", /\.test\.ts$/).length).toBeGreaterThan(50);
  });

  it("installs without the postinstall browser download in every workflow", () => {
    const problems = workflows.flatMap((file) =>
      read(file).split("\n").filter((line) => /\bnpm (?:ci|install|i)\b/.test(line) && !/--ignore-scripts|(?:^|\s)(?:-g|--global)\b/.test(line))
        .map((line) => `${file}: "${line.trim()}" runs the postinstall script, which downloads Chromium. Use npm ci --ignore-scripts.`));
    expect(problems).toEqual([]);
  });

  it("sets BRIGHTSPACE_TEST_BROWSER in no workflow", () => {
    const uncommented = (file: string) => read(file).split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
    const problems = workflows.filter((file) => uncommented(file).includes("BRIGHTSPACE_TEST_BROWSER"))
      .map((file) => `${file} turns on browser tests, which CI has no Chromium for.`);
    expect(problems).toEqual([]);
  });

  it("gates every test that launches a real browser on BRIGHTSPACE_TEST_BROWSER", () => {
    // A fixture can bind a real launcher before calling it through an alias.
    const launch = /\b(?:chromium|firefox|webkit)\.launch\s*(?:\(|\.bind\()|\blaunchPersistentContext\s*\(/;
    const launching = files("tests", /\.test\.ts$/).filter((file) => launch.test(read(file)));
    expect(launching.length, "no browser-launching tests found: the scan is broken").toBeGreaterThan(0);
    const explicitOptIn = /process\.env\.BRIGHTSPACE_TEST_BROWSER\s*===\s*["']1["']/;
    const problems = launching.filter((file) => !explicitOptIn.test(read(file)))
      .map((file) => `${file} launches a browser without checking BRIGHTSPACE_TEST_BROWSER. Skip it unless process.env.BRIGHTSPACE_TEST_BROWSER === "1".`);
    expect(problems).toEqual([]);
  });
});
