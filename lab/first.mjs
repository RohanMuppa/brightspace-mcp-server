// first.mjs <runs>: full runs on a fresh machine, and for each failure who killed whom around it.
import { spawnSync } from "node:child_process"; import fs from "node:fs"; import path from "node:path";
const tmp = process.env.RUNNER_TEMP;
for (let i = 1; i <= Number(process.argv[2]); i++) {
  const kills = path.join(tmp, `kills-${i}.log`), out = path.join(tmp, `out-${i}.json`), log = path.join(tmp, `lab-${i}.log`); fs.writeFileSync(kills, ""); fs.writeFileSync(log, "");
  const t = performance.now();
  const r = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--reporter=json", `--outputFile=${out}`], { encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, LAB_KILLS: kills, LAB_LOG: log, NODE_OPTIONS: `--require ${path.resolve("lab/hook.cjs").replaceAll("\\", "/")}` } });
  const seconds = ((performance.now() - t) / 1000).toFixed(1), files = (() => { try { return JSON.parse(fs.readFileSync(out, "utf8")).testResults; } catch { return []; } })();
  const lines = fs.readFileSync(kills, "utf8").split("\n").filter(Boolean).map((l) => { const [at, by, what, ...rest] = l.split(" "); return { at: +at, by: +by, what, pid: +rest[0], text: rest.join(" ") }; });
  const strangers = fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("STRANGER")).length;
  const failed = files.flatMap((f) => f.assertionResults.filter((a) => a.status === "failed").map((a) => ({ file: path.basename(f.name), title: a.title.slice(0, 80), from: a.startTime, to: a.startTime + a.duration, why: String(a.failureMessages[0]).split("\n").slice(0, 2).join(" ").slice(0, 300) })));
  // A process that was killed by a number: its number appears in a KILL shortly after its SPAWN, from a process that did not start it.
  const spawns = lines.filter((l) => l.what === "SPAWN");
  const foreign = lines.filter((l) => l.what === "KILL" || l.what === "TASKKILL").flatMap((k) => { const pid = k.what === "KILL" ? k.pid : Number(/\/pid (\d+)/i.exec(k.text)?.[1]); const s = spawns.filter((x) => x.pid === pid && x.at <= k.at + 5).at(-1); const end = s && lines.find((l) => l.what === "EXIT" && l.pid === pid && l.at >= s.at); return [`${k.what} of ${pid} by ${k.by} at ${k.at}: ${s ? `started by ${s.by} ${k.at - s.at} ms before (${s.text.slice(0, 110)}), ${end ? `ended ${end.at - k.at} ms after with ${end.text.split(" ")[1]}` : "end not seen"}` : "start not seen"} | ${k.text.slice(0, 200)}`]; });
  console.log(`### run ${i}: ${seconds} s, exit ${r.status}, ${failed.length} failed, strangers ${strangers}, kills ${foreign.length}, processes ${spawns.length}`);
  for (const f of failed) {
    console.log(`## FAILED ${f.file}: ${f.title} from ${Math.round(f.from)} to ${Math.round(f.to)}: ${f.why}`);
    for (const l of lines) if (l.what !== "SPAWN" && l.at > f.to - 1500 && l.at < f.to + 300 && (l.what.includes("KILL") || l.what === "SYNCEND" || (l.what === "EXIT" && !l.text.split(" ")[1].startsWith("0")))) console.log(`     ${Math.round(l.at - f.to)} ms: by ${l.by} ${l.what} ${l.text.slice(0, 260)}`);
  }
  if (failed.length || i === 1) for (const k of foreign) console.log(`   ${k}`);
  // Every process that ended with 1 and was ended by a number.
}
