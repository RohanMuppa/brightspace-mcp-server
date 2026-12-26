import fs from "node:fs";
import base from "../vitest.config.ts";
const t = (base as any).test;
const files = fs.globSync("tests/**/*.test.ts").map((f) => f.replaceAll("\\", "/")).sort();
const CLEAN = /vi\.(?:mock|doMock|hoisted)\(|useFakeTimers|vi\.stub\w+|resetModules|process\.(?:env\b|on\(|once\(|chdir|exit|kill|emit|platform|argv|std\w+|umask)|spyOn\(process|child_process|\bspawn|execFile|\bfork\(|createServer|\.listen\(|setInterval|globalThis\.|global\.\w+ =|defineProperty/;
const MOST = /child_process|\bspawn|execFile|\bfork\(|createServer|\.listen\(/;
const rule = process.env.GROUP === "clean" ? CLEAN : MOST;
const own = files.filter((f) => rule.test(fs.readFileSync(f, "utf8")) || /^tests\/(?:http|fresh-user|telemetry)\//.test(f) || f === "tests/utils/atomic-write.test.ts");
const shared = files.filter((f) => !own.includes(f));
if (!process.env.VITEST_WORKER_ID) console.log(`GROUP ${process.env.GROUP}: ${shared.length} share, ${own.length} have a process of their own`);
const sequence = { shuffle: { files: !!process.env.SHUFFLE, tests: false }, seed: Number(process.env.SHUFFLE ?? 0) };
const { include: _all, setupFiles, ...rest } = t;
export default { ...(base as any), root: "..", test: { ...rest, sequence, projects: [
  { extends: true, test: { name: "own", include: own, setupFiles } },
  { extends: true, test: { name: "shared", include: shared, isolate: false, setupFiles: ["lab/fresh-process.ts", ...setupFiles] } },
] } };
