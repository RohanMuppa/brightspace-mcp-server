// Loaded into every Node process of the run: notes each kill, each taskkill, and each child that ends, with its number and time.
const fs = require("node:fs"), cp = require("node:child_process"), log = process.env.LAB_KILLS;
const note = (text) => { try { fs.appendFileSync(log, `${Date.now()} ${process.pid} ${text}\n`); } catch {} };
const where = () => (new Error().stack ?? "").split("\n").slice(3, 7).map((l) => l.trim().replace(/^at /, "").replace(/file:\/\/\/.*?brightspace-mcp-server\/brightspace-mcp-server\//, "")).join(" < ").slice(0, 330);
const kill = process.kill;
process.kill = function (pid, signal) { if (signal !== 0) note(`KILL ${pid} ${signal ?? ""} ${where()}`); return kill.call(process, pid, signal); };
const own = cp.ChildProcess.prototype.kill;
cp.ChildProcess.prototype.kill = function (signal) { note(`CHILDKILL ${this.pid} ended ${this.exitCode} ${where()}`); return own.call(this, signal); };
const spawn = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function (options) {
  const r = spawn.call(this, options), pid = this.pid, args = (options.args ?? []).join(" ").slice(-150);
  note(`SPAWN ${pid} ${args}`); this.once("exit", (code, signal) => note(`EXIT ${pid} ${code} ${signal ?? ""}`)); return r;
};
for (const name of ["spawnSync", "execFileSync", "execSync"]) {
  const real = cp[name];
  cp[name] = function (...a) {
    const text = `${a[0]} ${Array.isArray(a[1]) ? a[1].join(" ") : ""}`.slice(-190); if (/taskkill/i.test(text)) note(`TASKKILL ${text} ${where()}`);
    if (name !== "spawnSync") { try { return real.apply(this, a); } catch (e) { note(`SYNCEND ${e.pid} ${e.status} ${String(e.stderr ?? "").length + String(e.stdout ?? "").length} bytes ${text}`); throw e; } }
    const r = real.apply(this, a); if (r.status) note(`SYNCEND ${r.pid} ${r.status} ${String(r.stderr ?? "").length + String(r.stdout ?? "").length} bytes ${text}`); return r;
  };
}
require("node:module").syncBuiltinESMExports();
