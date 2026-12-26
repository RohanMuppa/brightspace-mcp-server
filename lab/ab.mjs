// ab.mjs <list> <file> <rounds>: the same tests with the file as it is and with the other version of it, in turn on this machine
import { execFileSync } from "node:child_process"; import fs from "node:fs"; import os from "node:os";
const [list, file, rounds] = process.argv.slice(2); const old = fs.readFileSync(file), other = fs.readFileSync(`lab/${file.split("/").pop()}`);
const tests = fs.readFileSync(list, "utf8").trim().split(/\r?\n/); const busy = () => os.cpus().reduce((a, c) => a + c.times.user + c.times.sys + c.times.irq, 0);
const R = { old: [], new: [] };
for (let i = 0; i < Number(rounds) * 2; i++) {
  const which = [0, 3].includes(i % 4) ? "old" : "new"; fs.writeFileSync(file, which === "old" ? old : other); execFileSync(process.execPath, ["--run", "build"]);
  const b = busy(), t = performance.now(); let out; try { out = execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...tests], { env: { ...process.env, CI: "true" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { out = "FAILED " + String(e.stdout).slice(-1500); }
  const r = [(performance.now() - t) / 1000, (busy() - b) / 1000]; if (i > 1 || Number(rounds) < 2) R[which].push(r); console.log(`ROUND ${i} ${which} wall ${r[0].toFixed(1)} busy ${r[1].toFixed(1)} ${/FAILED[\s\S]*/.exec(out)?.[0] ?? /Tests .*/.exec(out)?.[0]}`);
}
const mean = (v, k) => v.reduce((a, r) => a + r[k], 0) / v.length; console.log(`RESULT ${os.platform()} old wall ${mean(R.old, 0).toFixed(2)} busy ${mean(R.old, 1).toFixed(2)} new wall ${mean(R.new, 0).toFixed(2)} busy ${mean(R.new, 1).toFixed(2)}`);
