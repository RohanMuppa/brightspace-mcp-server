// go.mjs <variant> <all|typical>: once, on a machine that has done nothing yet, the tests next to the install test, as on a pull request.
import { spawn } from "node:child_process"; import fs from "node:fs";
const [variant, set] = process.argv.slice(2);
const files = set === "all" ? [] : fs.readFileSync(`lab/${set}.txt`, "utf8").trim().split(/\r?\n/);
const env = { ...process.env, TEMP: process.env.RUNNER_TEMP };
if (variant !== "now") env.npm_config_cache = `${process.env.RUNNER_TEMP}/npm`;
const direct = variant === "direct" || variant === "alone"; if (direct) env.LAB_CHAIN = "1";
fs.copyFileSync("lab/smoke-timed.mjs", "scripts/install-smoke.mjs");
const start = performance.now(), at = () => ((performance.now() - start) / 1000).toFixed(1), notes = [];
const run = (what, child) => new Promise((done) => {
  let text = ""; const add = (d) => { text += d; for (const m of String(d).matchAll(/@@ (.+?) [\d.]+/g)) notes.push(`${m[1]} ${at()}`); };
  child.stdout.on("data", add); child.stderr.on("data", (d) => { text += d; });
  child.on("close", (code) => { if (code) console.log(`## ${what} failed: ${text.slice(-2500)}`); done(at()); });
});
const install = run("install", direct ? spawn(process.execPath, ["scripts/install-smoke.mjs"], { env }) : spawn("npm run test:install", [], { shell: true, env }));
const tests = variant === "alone" ? "-" : run("tests", spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...files], { env: process.env }));
const [i, t] = await Promise.all([install, tests]);
console.log(`### ${process.platform} ${process.env.PREP} ${variant} ${set}: install ${i} tests ${t} | ${notes.join(", ")}`);
