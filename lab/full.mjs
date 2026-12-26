// full.mjs <runs>: every test in the normal order, again and again. Which runs fail, and did runtime-process.test.ts kill a process that is not its own?
import { spawnSync } from "node:child_process"; import fs from "node:fs"; import path from "node:path"; import os from "node:os";
let failed = 0, strangers = 0, own = 0, gone = 0; const runs = Number(process.argv[2]), times = [];
for (let i = 0; i < runs; i++) {
  const log = path.join(os.tmpdir(), `full-${i}.log`), out = path.join(os.tmpdir(), `full-${i}.json`); fs.writeFileSync(log, "");
  const start = performance.now();
  const r = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--reporter=json", `--outputFile=${out}`], { encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, LAB_LOG: log } });
  times.push((performance.now() - start) / 1000);
  const notes = fs.readFileSync(log, "utf8").trim().split("\n"); const count = (w) => notes.filter((l) => l.startsWith(w)).length;
  const hit = count("STRANGER"); strangers += hit; own += count("own"); gone += count("gone");
  let bad = [], when = "";
  try {
    const files = JSON.parse(fs.readFileSync(out, "utf8")).testResults;
    const rt = files.find((f) => f.name.includes("runtime-process")); when = rt ? `runtime-process ended at ${rt.endTime}` : "";
    bad = files.flatMap((f) => [...(f.assertionResults.some((a) => a.status === "failed") || f.status === "passed" ? [] : [`${path.basename(f.name)}: ${String(f.message).split("\n")[0].slice(0, 200)}`]), ...f.assertionResults.filter((a) => a.status === "failed").map((a) => `${path.basename(f.name)}: ${a.title.slice(0, 70)} (at ${Math.round(a.startTime + a.duration)}) => ${String(a.failureMessages[0]).split("\n").slice(0, 2).join(" ").slice(0, 260)}`)]);
  } catch (e) { bad = ["no result " + e.message + " " + r.stderr.slice(-1500)]; }
  if (r.status !== 0) failed++;
  if (hit || bad.length || r.status) console.log(`## run ${i + 1}: exit ${r.status}, killed a stranger ${hit} times, ${when}, failed: ${bad.join(" ; ") || "-"} ${bad.length ? "" : r.stderr.slice(-600)}`);
}
times.sort((a, b) => a - b);
console.log(`### a stranger was killed ${strangers} times, its own server ${own} times, ${gone} were gone. ${failed} of ${runs} runs failed. Median ${times[runs >> 1].toFixed(1)} s`);
