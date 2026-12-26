// make vitest say when it sets up its fake timers, and what setTimeout was at that moment
import fs from "node:fs";
const f = fs.globSync("node_modules/vitest/dist/chunks/*.js").find((x) => fs.readFileSync(x, "utf8").includes("addTimerReturnsObject = typeof timeoutResult"));
let s = fs.readFileSync(f, "utf8"); const a = 'addTimerReturnsObject = typeof timeoutResult === "object";';
if (s.split(a).length !== 2) throw new Error("not found once");
s = s.replace(a, a + ' if (process.env.LAB_LOG) process.getBuiltinModule("node:fs").appendFileSync(process.env.LAB_LOG + ".made", JSON.stringify({ pid: process.pid, file: globalThis.__vitest_worker__?.filepath, type: typeof timeoutResult, fn: String(_global.setTimeout).slice(0, 500), stack: new Error().stack }) + "\\n");');
fs.writeFileSync(f, s); console.log("patched", f);
let c = fs.readFileSync("vitest.config.ts", "utf8"); const b = '"tests/setup/busy-machine.ts"]';
if (c.split(b).length !== 2) throw new Error("config"); fs.writeFileSync("vitest.config.ts", c.replace(b, '"tests/setup/busy-machine.ts", "lab/pid.ts"]'));
