// canary.mjs <test file> <runs>: runs a test file again and again next to short-lived processes, and counts the ones that something killed.
import { spawn } from "node:child_process";
const [file, runs] = process.argv.slice(2);
let on = true, born = 0; const dead = [], pids = new Map(); let reused = 0;
async function loop() {
  while (on) {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => console.log('ok'), 150)"], { stdio: ["ignore", "pipe", "pipe"] });
    born++; const t = Date.now(); if (pids.has(child.pid)) reused++; pids.set(child.pid, t);
    let out = ""; child.stdout.on("data", (c) => out += c); child.stderr.on("data", (c) => out += c);
    const code = await new Promise((done) => child.once("close", done));
    if (code !== 0 || !out.includes("ok")) dead.push(`pid ${child.pid} code ${code} after ${Date.now() - t} ms, said ${JSON.stringify(out.slice(0, 80))}, at ${new Date().toISOString().slice(11, 23)}`);
  }
}
const loops = Array.from({ length: 6 }, loop); let failed = 0;
for (let i = 0; i < Number(runs); i++) {
  const before = dead.length, t = Date.now();
  const code = await new Promise((done) => spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", file], { stdio: "ignore" }).once("close", done));
  if (code !== 0) failed++;
  console.log(`## run ${i + 1}: exit ${code}, ${((Date.now() - t) / 1000).toFixed(1)} s, killed ${dead.length - before}${dead.length > before ? " :: " + dead.slice(before).join(" ; ") : ""}`);
}
on = false; await Promise.all(loops);
console.log(`### ${file}: ${dead.length} of ${born} canaries killed, ${failed} of ${runs} runs failed, ${reused} process numbers seen twice`);
