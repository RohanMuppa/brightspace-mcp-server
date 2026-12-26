// Every test with Node 22 and with Node 24, in turn on the same machine.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
const cache = `${process.env.RUNNER_TOOL_CACHE}/node`;
const found = readdirSync(cache);
console.log("### ready on this machine:", found.join(" "), "default", process.version, spawnSync("sh", ["-c", "lscpu | grep -E 'Model name|^CPU\\(s\\)' | tr -s ' ' | tr '\\n' ' '"], { encoding: "utf8" }).stdout);
const bin = (major) => `${cache}/${found.find((v) => v.startsWith(`${major}.`))}/arm64/bin`;
const rounds = Number(process.argv[2]);
for (let i = 0; i < rounds; i++) {
  for (const major of i % 2 ? [24, 22] : [22, 24]) {
    const env = { ...process.env, PATH: `${bin(major)}:${process.env.PATH}` };
    const start = performance.now();
    const r = spawnSync("node", ["--run", "test:run"], { env, encoding: "utf8", maxBuffer: 1 << 28 });
    const s = ((performance.now() - start) / 1000).toFixed(1);
    console.log(`### round ${i} node ${major} seconds ${s} exit ${r.status}`);
    if (r.status !== 0) console.log((r.stdout + r.stderr).slice(-3000));
  }
}
