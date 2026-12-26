// run.mjs <label> <config> [vitest arguments]: one full run: seconds, processor time of the whole machine, and what failed.
import os from "node:os"; import fs from "node:fs"; import path from "node:path"; import { spawnSync } from "node:child_process";
const [label, config, ...args] = process.argv.slice(2);
const busy = () => os.cpus().reduce((s, c) => s + c.times.user + c.times.nice + c.times.sys + c.times.irq, 0) / 1000;
const out = path.join(os.tmpdir(), `result-${Date.now()}.json`);
const b = busy(), t = performance.now();
const r = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", config, "--root", ".", "--reporter=dot", "--reporter=json", `--outputFile.json=${out}`, ...args], { encoding: "utf8", maxBuffer: 1e9 });
const wall = (performance.now() - t) / 1000, cpu = busy() - b;
const text = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, "");
let j; try { j = JSON.parse(fs.readFileSync(out, "utf8")); } catch { }
const bad = j?.testResults.filter((f) => f.status !== "passed").map((f) => `${path.relative(".", f.name).replaceAll("\\", "/")}: ${f.assertionResults.filter((a) => a.status === "failed").length || f.message.slice(0, 200)} failed${f.assertionResults.filter((a) => a.status === "failed").slice(0, 2).map((a) => ` [${a.title.slice(0, 70)} => ${String(a.failureMessages[0]).split("\n")[0].slice(0, 160)}]`).join("")}`) ?? [];
console.log(`## ${label}: ${wall.toFixed(1)} s, machine busy ${cpu.toFixed(0)} s of ${(wall * os.cpus().length).toFixed(0)} | ${text.match(/Tests +.*/)?.[0]} exit ${r.status} | ${text.match(/Duration +.*/)?.[0]}`);
for (const l of bad) console.log("   BAD " + l);
const errors = text.match(/Unhandled[^\n]*\n[\s\S]{0,400}/g); if (errors) console.log("   " + errors.slice(0, 3).join("\n   "));
