import fs from "node:fs"; import { afterAll, beforeAll, expect } from "vitest";
const now = () => { const u = process.cpuUsage(); return { cpu: (u.user + u.system) / 1000, wall: performance.now() }; };
const setup = now(); let imported: ReturnType<typeof now>;
beforeAll(() => { imported = now(); });
afterAll(() => { fs.appendFileSync(process.env.PHASES_OUT!, JSON.stringify({ file: expect.getState().testPath?.replaceAll("\\", "/").split("/tests/")[1], boot: (globalThis as any).__boot, setup, imported, end: now() }) + "\n"); });
