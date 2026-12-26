import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Test files share processes (`isolate: false` in vitest.config.ts), so fresh-process.ts has to make each of
 * them start in one that looks new. This runs the files of tests/setup/fresh-process/ with the settings of all
 * tests, in a single process: two that change whatever a test can change, and one that leaves a timer running.
 */
describe("a process that has run other test files", () => {
  const vitest = () => {
    const out = path.join(process.env.HOME!, "result.json");
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")));
    spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config=tests/setup/fresh-process/vitest.config.ts", "--reporter=json", `--outputFile=${out}`], { env });
    const { testResults } = JSON.parse(fs.readFileSync(out, "utf8")) as { testResults: Array<{ name: string; status: string; message: string; assertionResults: Array<{ title: string; status: string }> }> };
    return new Map(testResults.map((file) => [path.basename(file.name), file]));
  };

  it("looks like a new one to the next file, and nothing may still run in it", () => {
    const files = vitest();
    const [first, second, unfinished] = ["first.case.ts", "second.case.ts", "unfinished.case.ts"].map((name) => files.get(name)!);
    expect([first, second].map((file) => file.assertionResults.map((test) => test.status))).toEqual([["passed", "passed"], ["passed", "passed"]]);
    // The same process, or this has shown nothing.
    expect(second.assertionResults[0].title).toBe(first.assertionResults[0].title);
    expect(unfinished.status).toBe("failed");
    expect(unfinished.message).toContain("still running after the last test: Timeout");
  }, 60_000);
});
