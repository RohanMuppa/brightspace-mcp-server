// The same tests with different numbers of workers on one machine, in turns.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
const [set, rounds, ...counts] = process.argv.slice(2);
const files = set === "all" ? [] : fs.readFileSync(`lab/${set}.txt`, "utf8").trim().split("\n");
const busy = () => os.cpus().reduce((s, c) => s + c.times.user + c.times.sys + c.times.nice + c.times.irq, 0);
const times = Object.fromEntries(counts.map((c) => [c, []]));
for (let r = 0; r < Number(rounds); r++)
  for (const c of r % 2 ? [...counts].reverse() : counts) {
    const t = performance.now(), b = busy();
    const x = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", `--maxWorkers=${c}`, ...files], { encoding: "utf8" });
    const s = (performance.now() - t) / 1000;
    times[c].push(s);
    console.log(`## ${set} workers ${c}: ${s.toFixed(1)} s, busy ${((busy() - b) / 1000).toFixed(0)} s, exit ${x.status} ${(x.stdout.match(/ FAIL .*/g) ?? []).slice(0, 4).join(" / ")}`);
  }
for (const c of counts) { const v = times[c].sort((a, b) => a - b); console.log(`>> ${set} ${process.platform}-${process.arch} ${os.cpus().length} cores, workers ${c}: median ${v[v.length >> 1].toFixed(1)} s of ${v.map((x) => x.toFixed(1)).join(" ")}`); }
