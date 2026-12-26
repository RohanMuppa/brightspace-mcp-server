// run.mjs <label> [vitest arguments]: one full run, with the processor time of the whole machine and of each phase of the test processes.
import os from "node:os"; import fs from "node:fs"; import path from "node:path"; import { spawnSync } from "node:child_process";
const [label, ...args] = process.argv.slice(2);
const busy = () => os.cpus().reduce((s, c) => s + c.times.user + c.times.nice + c.times.sys + c.times.irq, 0) / 1000;
const out = path.join(os.tmpdir(), `phases-${Date.now()}.jsonl`);
const b = busy(), t = performance.now();
const r = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "lab/vitest.config.ts", "--root", ".", "--reporter=dot", ...args], { encoding: "utf8", env: { ...process.env, PHASES_OUT: out }, maxBuffer: 1e9 });
const wall = (performance.now() - t) / 1000, cpu = busy() - b;
const rows = fs.readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const sum = (f) => rows.reduce((s, x) => s + f(x), 0) / 1000;
const text = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, "");
console.log(`## ${label}: ${wall.toFixed(1)} s, machine busy ${cpu.toFixed(0)} s of ${(wall * os.cpus().length).toFixed(0)} | ${rows.length} files, processor seconds in their processes: start ${sum((x) => x.boot.cpu).toFixed(1)}, setup files ${sum((x) => x.setup.cpu - x.boot.cpu).toFixed(1)}, imports ${sum((x) => x.imported.cpu - x.setup.cpu).toFixed(1)}, tests ${sum((x) => x.end.cpu - x.imported.cpu).toFixed(1)} | ${text.match(/Tests +.*/)?.[0]} exit ${r.status}`);
if (r.status) console.log(text.split("\n").filter((l) => /FAIL|Error:/.test(l)).slice(0, 12).join("\n"));
