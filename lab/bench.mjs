// The same fixed work on one thread and on every core, and many small files.
import { Worker, isMainThread, parentPort } from "node:worker_threads"; import os from "node:os"; import fs from "node:fs"; import path from "node:path"; import { spawnSync } from "node:child_process"; import { fileURLToPath } from "node:url";
function work() { let n = 0; for (let r = 0; r < 60; r++) { const o = {}; for (let i = 0; i < 20000; i++) o["k" + (i * 7919 % 20011)] = { a: i, b: String(i) }; const s = JSON.stringify(o); n += Object.keys(JSON.parse(s)).length + s.replace(/k(\d+)/g, "$1").length; } return n; }
if (!isMainThread) { work(); parentPort.postMessage(1); } else {
  const t = performance.now(); work(); const one = performance.now() - t;
  const c = os.availableParallelism(), a = performance.now(); await Promise.all(Array.from({ length: c }, () => new Promise((r) => new Worker(fileURLToPath(import.meta.url)).on("message", r)))); const all = performance.now() - a;
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "b-")), f = performance.now(); for (let i = 0; i < 1500; i++) { const p = path.join(d, `f${i}`); fs.writeFileSync(p + ".t", "x"); fs.renameSync(p + ".t", p); fs.statSync(p); fs.readFileSync(p); } fs.rmSync(d, { recursive: true }); const files = performance.now() - f;
  const s = performance.now(); for (let i = 0; i < 10; i++) spawnSync(process.execPath, ["-e", "0"]); const starts = (performance.now() - s) / 10;
  console.log(`LAB ${process.env.LABEL} | ${os.cpus()[0].model} x${c} | node ${process.version} | one ${one.toFixed(0)} all ${all.toFixed(0)} files ${files.toFixed(0)} start ${starts.toFixed(0)}`);
}
