import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const FOLDER = "tests/setup/fresh-process";

/**
 * Test files share processes (`isolate: false` in vitest.config.ts), so fresh-process.ts has to make each of
 * them start in one that looks new. This runs the two files of FOLDER in one process, with the settings of
 * every test. Each looks whether the process is as new, and then changes whatever a test can change.
 */
it("makes a process that has run a test file look like a new one", () => {
  const out = path.join(process.env.HOME!, "result.json");
  const settings = path.join(process.env.HOME!, "git", "config");
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(settings, "[user]\n\tname = you\n");
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST"))), GIT_DIR: "yours", GIT_INDEX_FILE: "yours", XDG_CONFIG_HOME: process.env.HOME };
  const { stdout, stderr } = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", `--config=${FOLDER}/vitest.config.ts`, "--reporter=json", `--outputFile=${out}`], { env, encoding: "utf8" });
  expect(fs.existsSync(out), stdout + stderr).toBe(true);
  const { testResults } = JSON.parse(fs.readFileSync(out, "utf8")) as { testResults: Array<{ assertionResults: Array<{ title: string; failureMessages: string[] }> }> };
  const [first, second] = testResults.map((file) => file.assertionResults);
  expect([...first, ...second].flatMap((test) => test.failureMessages)).toEqual([]);
  // Its title has the number of the process. In two processes this would have shown nothing.
  expect(second[0].title).toBe(first[0].title);
}, 60_000);
