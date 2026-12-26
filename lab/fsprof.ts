import fs from "node:fs";
import fsp from "node:fs/promises";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { afterAll, expect } from "vitest";
// Times every file operation, process start and pause of a test file.
type Row = { n: number; ms: number; max: number };
const rows = new Map<string, Row>();
const rec = (name: string, t: number) => { const ms = performance.now() - t; const r = rows.get(name) ?? { n: 0, ms: 0, max: 0 }; r.n++; r.ms += ms; r.max = Math.max(r.max, ms); rows.set(name, r); };
const code = (e: unknown) => (e as { code?: string })?.code ?? "error";
function wrapAsync(o: any, k: string, label: string) {
  const f = o[k];
  o[k] = function (...a: unknown[]) { const t = performance.now(); let r; try { r = f.apply(this, a); } catch (e) { rec(`${label}${k} !${code(e)}`, t); throw e; }
    if (r && typeof r.then === "function") return r.then((v: unknown) => { rec(label + k, t); return v; }, (e: unknown) => { rec(`${label}${k} !${code(e)}`, t); throw e; });
    rec(label + k, t); return r; };
}
const h = await fsp.open(import.meta.filename); const H = Object.getPrototypeOf(h); await h.close();
for (const k of ["writeFile", "readFile", "close", "stat", "chmod", "sync", "read", "write", "truncate"]) if (typeof H[k] === "function") wrapAsync(H, k, "handle.");
for (const k of Object.keys(fsp)) if (typeof (fsp as any)[k] === "function") wrapAsync(fsp, k, "promises.");
for (const k of Object.keys(fs)) if (k.endsWith("Sync") && typeof (fs as any)[k] === "function") wrapAsync(fs, k, "");
for (const k of ["spawn", "spawnSync", "execFile", "execFileSync", "execSync", "fork"]) wrapAsync(cp, k, "child_process.");
const st = globalThis.setTimeout;
(globalThis as any).setTimeout = Object.assign(function (f: any, ms = 0, ...a: unknown[]) { const t = performance.now(); return st(() => { rec(`setTimeout ${ms < 20 ? "<20" : ms < 100 ? "<100" : ">=100"}`, t); f(...a); }, ms); }, st);
syncBuiltinESMExports();
const start = performance.now(); const cpu = process.cpuUsage();
afterAll(() => {
  const c = process.cpuUsage(cpu), wall = performance.now() - start;
  const list = [...rows].sort((a, b) => b[1].ms - a[1].ms).slice(0, 22).map(([k, r]) => `    ${r.ms.toFixed(0).padStart(7)} ms ${String(r.n).padStart(6)}x  mean ${(r.ms / r.n).toFixed(2).padStart(7)}  max ${r.max.toFixed(0).padStart(5)}  ${k}`);
  fs.appendFileSync(process.env.PROF_OUT!, `== ${expect.getState().testPath?.replaceAll("\\", "/").split("/tests/")[1]} wall ${wall.toFixed(0)} ms, processor ${((c.user + c.system) / 1000).toFixed(0)} ms (user ${(c.user / 1000).toFixed(0)}, system ${(c.system / 1000).toFixed(0)})\n${list.join("\n")}\n`);
});
