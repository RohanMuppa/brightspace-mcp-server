// stress.mjs <one|many|own> <count> <first seed>: full runs in shuffled orders. one: every file in a single process.
import os from "node:os"; import fs from "node:fs"; import path from "node:path"; import { spawnSync } from "node:child_process";
const [mode, count, first] = process.argv.slice(2);
const busy = () => os.cpus().reduce((s, c) => s + c.times.user + c.times.nice + c.times.sys + c.times.irq, 0) / 1000;
const known = /contributing-rules|doc-structure|browser-tests-opt-in/;
let bad = 0;
for (let seed = +first; seed < +first + +count; seed++) {
  const out = path.join(os.tmpdir(), `result-${seed}.json`), log = path.join(os.tmpdir(), `files-${seed}.jsonl`);
  fs.writeFileSync(log, "");
  const b = busy(), t = performance.now();
  const r = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...(seed ? ["--sequence.shuffle.files", `--sequence.seed=${seed}`] : []), ...(mode === "one" ? ["--maxWorkers=1"] : mode === "own" ? ["--isolate"] : []), "--reporter=dot", "--reporter=json", "--reporter=./lab/reporter.mjs", `--outputFile.json=${out}`], { encoding: "utf8", maxBuffer: 1e9, timeout: 480_000, env: { ...process.env, LAB_LOG: log } });
  const wall = (performance.now() - t) / 1000, cpu = busy() - b, text = ((r.stdout ?? "") + (r.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
  let j; try { j = JSON.parse(fs.readFileSync(out, "utf8")); } catch { }
  const fails = (j?.testResults ?? []).filter((f) => f.status !== "passed").map((f) => ({ file: f.name.replaceAll("\\", "/").split("/tests/")[1], message: f.message, tests: f.assertionResults.filter((a) => a.status === "failed") })).filter((f) => !known.test(f.file));
  const errors = text.match(/(?:Unhandled|Error: \[vitest)[^\n]*\n[\s\S]{0,900}/g) ?? [];
  if (fails.length || errors.length || !j) bad++;
  console.log(`## ${mode} seed ${seed}: ${wall.toFixed(1)} s, machine busy ${cpu.toFixed(0)} s | ${text.match(/Test Files +.*/)?.[0]} | ${text.match(/Tests +.*/)?.[0]} | exit ${r.status} ${r.signal ?? ""}`);
  for (const f of fails) { console.log(`   BAD ${f.file}: ${String(f.message).slice(0, 400).replaceAll("\n", " / ")}`); for (const a of f.tests.slice(0, 4)) console.log(`      - ${a.title.slice(0, 110)} => ${String(a.failureMessages[0]).split("\n").slice(0, 4).join(" / ").slice(0, 500)}`); }
  for (const e of errors.slice(0, 3)) console.log("   ERROR " + e.replaceAll("\n", "\n      "));
  const lines = fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const read = (x) => { try { return fs.readFileSync(log + x, "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
  for (const m of read(".made")) if (m.type !== "object") { const same = read(".pids").filter((p) => p.pid === m.pid).map((p) => p.file); console.log(`   MADE ${m.type} during ${m.file} | in this process: ${same.join(", ")}\n      ${m.fn.replaceAll("\n", " / ")}\n      ${m.stack.split("\n").slice(1, 14).join("\n      ")}`); }
  if (!j) { const ended = new Set(lines.filter((l) => l.kind === "end").map((l) => l.file)); console.log("   NOT ENDED " + lines.filter((l) => l.kind === "start" && !ended.has(l.file)).map((l) => l.file).join(", ") + ` | ended ${ended.size} | last ${lines.slice(-6).map((l) => l.kind + " " + l.file).join(", ")}`); }
  if (seed === +first || seed === 0) console.log("FILES " + JSON.stringify(lines.filter((l) => l.kind === "end").map((l) => [l.file, l.t, l.tests, l.collect, l.setup, l.prepare])));
}
console.log(`### ${bad} of ${count} runs had something`);
