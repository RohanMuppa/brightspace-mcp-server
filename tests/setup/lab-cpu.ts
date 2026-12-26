import fs from "node:fs";
import { afterAll, expect } from "vitest";
// The processor time that this process used for one test file, from the first setup file to the end of its tests.
const cpu = process.cpuUsage(), t = performance.now(), append = fs.appendFileSync, usage = process.cpuUsage.bind(process), now = performance.now.bind(performance);
afterAll(() => {
  const c = usage(cpu);
  append(`${process.env.RUNNER_TEMP ?? "/tmp"}/cpu.txt`, `${JSON.stringify({ pid: process.pid, file: expect.getState().testPath?.replaceAll("\\", "/").split("/tests/")[1], user: c.user / 1000, system: c.system / 1000, wall: now() - t })}\n`);
});
