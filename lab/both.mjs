// both.mjs <rounds> <all|typical>: the tests next to the install test, with the old and the new script, and with tests of normal and of lower priority.
import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os";
const rounds = Number(process.argv[2]), set = process.argv[3];
const files = set === "all" ? [] : fs.readFileSync(`lab/${set}.txt`, "utf8").trim().split(/\r?\n/);
const env = { ...process.env, TEMP: process.env.RUNNER_TEMP };
const variants = [["old", false], ["old", true], ["new", false], ["new", true]]; const times = {};
for (let r = 0; r < rounds; r++) for (const [script, low] of r % 2 ? [...variants].reverse() : variants) {
  fs.copyFileSync(`lab/install-smoke-${script}.mjs`, "scripts/install-smoke.mjs");
  const start = performance.now(), at = () => Number(((performance.now() - start) / 1000).toFixed(1)), notes = [];
  const run = (what, child) => new Promise((done) => {
    let text = ""; const add = (d) => { text += d; for (const w of ["Installing", "Verifying", "PASS"]) if (String(d).includes(w)) notes.push(`${w} ${at()}`); };
    child.stdout.on("data", add); child.stderr.on("data", (d) => { text += d; });
    child.on("close", (code) => { if (code) console.log(`## ${what} failed: ${text.slice(-2500)}`); done(at()); });
  });
  const install = run("install", spawn("npm run test:install", [], { shell: true, env }));
  const tests = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...files], { env: process.env });
  if (low) os.setPriority(tests.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  const [i, t] = await Promise.all([install, run("tests", tests)]);
  const name = `${set} ${script} script, tests ${low ? "low" : "normal"}`; (times[name] ??= []).push([Math.max(i, t), i, t]);
  console.log(`## ${name}: install ${i} tests ${t} | ${notes.join(", ")}`);
}
const med = (v) => [...v].sort((a, b) => a - b)[v.length >> 1];
for (const [name, v] of Object.entries(times)) console.log(`### ${process.platform} ${name}: both ${med(v.map((x) => x[0]))} install ${med(v.map((x) => x[1]))} tests ${med(v.map((x) => x[2]))} of ${v.map((x) => x.join("/")).join(" ")}`);
