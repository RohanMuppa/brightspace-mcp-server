// Holds the ledger's lock, frees it while the server waits for it, and looks whether the record lands.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readSavedState, recordSavedTopic, useLedgerFile } from "../build/sync/saved-topics.js";
const origin = "https://school.brightspace.test";
const n = Number(process.argv[2]), hold = Number(process.argv[3]);
let lost = 0, rmFailed = 0;
process.on("unhandledRejection", (e) => { rmFailed++; console.log("RM FAILED", e.code, e.message); });
const seen = {};
const error = console.error;
console.error = (...a) => { const t = a.map((x) => (x instanceof Error ? `${x.code} ${x.message}` : String(x))).join(" "); const key = t.replace(/[A-Z]:\\[^\s']*/g, "<path>").replace(/^\S+ /, "").slice(0, 300); seen[key] = (seen[key] ?? 0) + 1; };
for (let i = 0; i < n; i++) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ledger-"));
  const ledger = path.join(dir, "saved-topics.json");
  useLedgerFile(ledger);
  const file = path.join(dir, "a.pdf");
  await fs.writeFile(file, "x");
  await fs.writeFile(`${ledger}.lock`, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: "other" }));
  setTimeout(() => void fs.rm(`${ledger}.lock`, { force: true }), hold + Math.random() * 25);
  await recordSavedTopic({ origin, courseId: 42, topicId: 12, path: file, size: 1 });
  if (!(await readSavedState(origin, 42)).topics.has(12)) { lost++; console.log("LOST in round", i, "| still there:", (await fs.readdir(dir)).join(" ")); }
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}
console.log(`${lost} of ${n} records lost, ${rmFailed} removals failed`);
for (const [k, c] of Object.entries(seen)) console.log(c, k);
