// run.mjs: every test once to warm up, then again, then say where the processor time went
import os from "node:os"; import fs from "node:fs";
Object.assign(process.env, { TEST: "true", VITEST: "true", NODE_ENV: "test", CI: "true" });
const out = `${process.env.RUNNER_TEMP ?? "/tmp"}/cpu.txt`;
const { createVitest } = await import("vitest/node");
const v = await createVitest({ watch: false });
const busy = () => os.cpus().reduce((a, c) => (a.busy += c.times.user + c.times.sys + c.times.irq, a.sys += c.times.sys, a.idle += c.times.idle, a), { busy: 0, sys: 0, idle: 0 });
const b = busy(), c = process.cpuUsage(), t = performance.now();
await v.start([]);
const e = busy(), d = process.cpuUsage(c), wall = (performance.now() - t) / 1000;
const rows = fs.readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l)); const sum = (f) => rows.reduce((a, r) => a + f(r), 0) / 1000;
console.log(`TOTAL ${os.cpus()[0].model} wall ${wall.toFixed(1)} s, ${os.cpus().length} cores, busy ${((e.busy - b.busy) / 1000).toFixed(1)} s (system ${((e.sys - b.sys) / 1000).toFixed(1)}), idle ${((e.idle - b.idle) / 1000).toFixed(1)} s; vitest itself ${((d.user + d.system) / 1e6).toFixed(1)} s; workers in test files ${sum((r) => r.user + r.system).toFixed(1)} s (system ${sum((r) => r.system).toFixed(1)}); processes they started ${sum((r) => r.kids).toFixed(1)} s; ${rows.length} files, ${new Set(rows.map((r) => r.pid)).size} workers`);
for (const r of rows.sort((x, y) => y.user + y.system + y.kids - x.user - x.system - x.kids)) console.log(`FILE ${(r.user + r.system + r.kids).toFixed(0).padStart(6)} ms processor (own ${(r.user + r.system).toFixed(0).padStart(5)}, processes ${r.kids.toFixed(0).padStart(5)}) in ${r.wall.toFixed(0).padStart(6)} ms  ${r.file}`);
await v.close(); process.exit();
