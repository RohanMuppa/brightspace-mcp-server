// sum.mjs <folder> [filter]: self time over all profiles, by kind and by function
import fs from "node:fs";
const dir = process.argv[2], filter = process.argv[3] ?? ""; const F = new Map(), S = new Map(); let total = 0, idle = 0; const per = [];
const short = (u) => decodeURIComponent(u).replace(/^file:\/\//, "").replace(/^.*node_modules\//, "nm/").replace(/^.*brightspace-mcp-server\/(?:\.claude\/worktrees\/[^/]+\/)?/, "").replace(/\?.*$/, "");
for (const f of fs.readdirSync(dir)) {
  if (!f.includes(filter)) continue;
  const p = JSON.parse(fs.readFileSync(`${dir}/${f}`, "utf8")); const byId = new Map(p.nodes.map((n) => [n.id, n])); let t = 0, i = 0;
  for (let k = 0; k < p.samples.length; k++) {
    const n = byId.get(p.samples[k]).callFrame, ms = p.timeDeltas[k] / 1000; const name = n.functionName || "(anonymous)";
    if (name === "(idle)") { idle += ms; i += ms; continue; } t += ms; total += ms;
    const src = n.url ? short(n.url) : name.startsWith("(") ? name : "(native) " + name; const key = n.url ? `${name} ${short(n.url)}:${n.lineNumber + 1}` : src;
    F.set(key, (F.get(key) ?? 0) + ms); const group = !n.url ? (name.startsWith("(") ? name : "(native)") : src.startsWith("nm/") ? src.split("/").slice(0, src.startsWith("nm/@") ? 3 : 2).join("/") : src.startsWith("node:") ? src : src.split("/").slice(0, 2).join("/");
    S.set(group, (S.get(group) ?? 0) + ms);
  }
  per.push([t, i, f]);
}
const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${v.toFixed(0).padStart(7)} ms ${(100 * v / total).toFixed(1).padStart(5)}%  ${k}`).join("\n");
console.log(`busy ${total.toFixed(0)} ms, idle ${idle.toFixed(0)} ms, ${per.length} files\n-- by source\n${top(S, 28)}\n-- by function\n${top(F, 45)}`);
