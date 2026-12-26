import fs from "node:fs";
import { afterAll, expect } from "vitest";
// The processor time that this process, and the processes it started and waited for, used for one test file.
const read = fs.readFileSync, append = fs.appendFileSync, usage = process.cpuUsage.bind(process), now = performance.now.bind(performance);
const children = () => { const f = read("/proc/self/stat", "utf8").split(") ")[1].split(" "); return (Number(f[13]) + Number(f[14])) * 10; };
const cpu = process.cpuUsage(), t = performance.now(), kids = children();
afterAll(() => {
  const c = usage(cpu);
  append(`${process.env.RUNNER_TEMP ?? "/tmp"}/cpu.txt`, `${JSON.stringify({ pid: process.pid, file: expect.getState().testPath?.split("/tests/")[1], user: c.user / 1000, system: c.system / 1000, kids: children() - kids, wall: now() - t })}\n`);
});
