// pair.mjs <file> <runs>: a test next to the ones that start hundreds of processes, as in every full run on Windows.
import { spawnSync } from "node:child_process"; import fs from "node:fs"; import path from "node:path"; import os from "node:os";
const [file, runs] = process.argv.slice(2); let failed = 0, strangers = 0; const why = {};
for (let i = 0; i < Number(runs); i++) {
  const log = path.join(os.tmpdir(), `pair-${i}.log`), out = path.join(os.tmpdir(), `pair-${i}.json`); fs.writeFileSync(log, "");
  const r = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", file, "tests/release/affected-tests.test.ts", "tests/http/http-process.test.ts", "tests/release/npm-pack.test.ts", "tests/setup/entry-cli.test.ts", "tests/setup/cli.test.ts", "--reporter=json", `--outputFile=${out}`], { encoding: "utf8", env: { ...process.env, LAB_LOG: log } });
  const notes = fs.readFileSync(log, "utf8").trim().split("\n"); const hit = notes.filter((l) => l.startsWith("STRANGER")).length; strangers += hit;
  let bad = []; try { bad = JSON.parse(fs.readFileSync(out, "utf8")).testResults.flatMap((f) => f.assertionResults.filter((a) => a.status === "failed").map((a) => `${path.basename(f.name)}: ${a.title.slice(0, 60)} => ${String(a.failureMessages[0]).split("\n")[0].slice(0, 160)}`)); } catch (e) { bad = ["no result " + e.message]; }
  if (r.status !== 0) failed++;
  if (hit || bad.length) console.log(`## run ${i + 1}: exit ${r.status}, killed a stranger ${hit} times, failed: ${bad.join(" ; ") || "-"}`);
}
console.log(`### ${file}: a stranger was killed ${strangers} times, ${failed} of ${runs} runs failed`);
