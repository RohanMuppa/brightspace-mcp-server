// The same tests with a new compile cache each time, and without one, on one machine in turns.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const [set, rounds] = process.argv.slice(2);
const files = set === "all" ? [] : fs.readFileSync(`lab/${set}.txt`, "utf8").trim().split("\n");
const busy = () => os.cpus().reduce((s, c) => s + c.times.user + c.times.sys + c.times.nice + c.times.irq, 0);
const times = { "new cache": [], "no cache": [] }, cpu = { "new cache": [], "no cache": [] };
for (let r = 0; r < Number(rounds); r++)
  for (const c of r % 2 ? ["no cache", "new cache"] : ["new cache", "no cache"]) {
    const env = { ...process.env };
    delete env.NODE_COMPILE_CACHE;
    const dir = path.join(process.env.RUNNER_TEMP, `cc-${set}-${r}`);
    if (c === "new cache") env.NODE_COMPILE_CACHE = dir;
    const t = performance.now(), b = busy();
    const x = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...files], { encoding: "utf8", env });
    const s = (performance.now() - t) / 1000;
    times[c].push(s); cpu[c].push((busy() - b) / 1000);
    console.log(`## ${set} ${c}: ${s.toFixed(1)} s, busy ${((busy() - b) / 1000).toFixed(0)} s, exit ${x.status}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
for (const c of Object.keys(times)) { const v = times[c].sort((a, b) => a - b), w = cpu[c].sort((a, b) => a - b); console.log(`>> ${set} ${process.platform}-${process.arch} ${c}: median ${v[v.length >> 1].toFixed(1)} s, busy ${w[w.length >> 1].toFixed(0)} s, of ${v.map((x) => x.toFixed(1)).join(" ")}`); }
