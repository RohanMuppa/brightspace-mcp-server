// one line per test file: when it was sent to a worker, when it ended, and what it cost
import fs from "node:fs";
const out = process.env.LAB_LOG, t0 = Date.now();
const say = (kind, m) => { const d = kind === "end" ? m.diagnostic() : {}; fs.appendFileSync(out, JSON.stringify({ t: Date.now() - t0, kind, file: m.relativeModuleId ?? m.moduleId.replaceAll("\\", "/").split("/tests/")[1], tests: Math.round(d.duration ?? 0), collect: Math.round(d.collectDuration ?? 0), setup: Math.round(d.setupDuration ?? 0), prepare: Math.round(d.prepareDuration ?? 0) }) + "\n"); };
export default class { onTestModuleStart(m) { say("start", m); } onTestModuleEnd(m) { say("end", m); } }
