import fs from "node:fs";
import inspector from "node:inspector/promises";
import { afterAll, expect } from "vitest";
// A processor profile of each test file, from the first setup file to the end of its tests.
const { mkdirSync, writeFileSync } = fs, dir = `${process.env.RUNNER_TEMP ?? "/tmp"}/prof`;
const session = new inspector.Session(); session.connect();
await session.post("Profiler.enable"); await session.post("Profiler.setSamplingInterval", { interval: 1000 }); await session.post("Profiler.start");
afterAll(async () => {
  const { profile } = await session.post("Profiler.stop"); session.disconnect(); mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${expect.getState().testPath?.replaceAll("\\", "/").split("/tests/")[1]?.replaceAll("/", "__")}.cpuprofile`, JSON.stringify(profile));
});
