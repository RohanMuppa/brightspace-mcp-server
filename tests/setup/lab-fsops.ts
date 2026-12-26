import fs from "node:fs"; import fsp from "node:fs/promises"; import { syncBuiltinESMExports } from "node:module"; import { afterAll, afterEach, beforeEach, expect } from "vitest"; import path from "node:path";
const append = fs.appendFileSync; const now = () => performance.now(); const t0 = now(); const cpu0 = process.cpuUsage();
const n: Record<string, number> = {}, ms: Record<string, number> = {}, max: Record<string, number> = {}; const timers: Record<string, number> = {}; const slow: string[] = [];
const caller = () => { const st = (new Error().stack ?? "").split("\n").slice(3).find((l) => /[\\/](src|tests)[\\/]/.test(l) && !/node_modules/.test(l)); return st ? st.replace(/^.*?((?:src|tests)[\\/][^:)]+:\d+).*$/, "$1") : "?"; };
function rec(k: string, d: number, c: string) { n[k] = (n[k] ?? 0) + 1; ms[k] = (ms[k] ?? 0) + d; max[k] = Math.max(max[k] ?? 0, d); if (d > 40) slow.push(`${k} ${d.toFixed(0)}ms ${c}`); }
function wrap(o: any, prefix: string, kind: "p" | "cb") {
  for (const k of Object.keys(o)) {
    const f = o[k]; if (typeof f !== "function" || /^[A-Z_]/.test(k) || k.startsWith("_") || ["createReadStream","createWriteStream","openAsBlob","watch","watchFile","unwatchFile"].includes(k)) continue;
    const name = prefix + k;
    const w = function (this: any, ...a: any[]) {
      const s = now(), c = caller();
      if (kind === "cb" && !k.endsWith("Sync") && typeof a.at(-1) === "function") { const cb = a.pop(); a.push(function (this: any, ...r: any[]) { rec(name, now() - s, c); return cb.apply(this, r); }); return f.apply(this, a); }
      const r = f.apply(this, a);
      if (r && typeof r.then === "function") { r.then(() => rec(name, now() - s, c), (e: any) => rec(name + "!" + (e?.code ?? "err"), now() - s, c)); return r; }
      rec(name, now() - s, c); return r;
    };
    Object.assign(w, f); try { if (f.native) (w as any).native = f.native; } catch {}
    try { o[k] = w; } catch {}
  }
}
wrap(fsp, "p.", "p"); wrap(fs, "", "cb"); syncBuiltinESMExports();
const st = globalThis.setTimeout; (globalThis as any).setTimeout = Object.assign(function (f: any, d: any, ...a: any[]) { if (d > 5) { const k = `${d}ms ${caller()}`; timers[k] = (timers[k] ?? 0) + 1; } return st(f, d, ...a); }, st);
const setup = now() - t0; let tests = 0, s0 = 0; beforeEach(() => { s0 = now(); }); afterEach(() => { tests += now() - s0; });
afterAll(() => { const c = process.cpuUsage(cpu0); append(process.env.FSOPS!, JSON.stringify({ file: path.relative(process.cwd(), expect.getState().testPath!).replaceAll("\\", "/"), wall: now() - t0, tests, cpu: (c.user + c.system) / 1000, user: c.user / 1000, sys: c.system / 1000, n, ms, max, timers, slow: slow.slice(0, 30) }) + "\n"); });
