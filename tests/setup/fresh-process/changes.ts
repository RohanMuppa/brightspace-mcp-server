import fs, { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

// Two test files load this, one after the other in the same process. Each looks for what the one before
// could have left, then changes all of it and puts nothing back.

const isAsNew: Record<string, () => boolean> = {
  "an added environment variable": () => !("ADDED_BY_A_TEST" in process.env),
  "a stubbed environment variable": () => !("STUBBED_BY_A_TEST" in process.env),
  "a changed environment variable": () => process.env.D2L_NOTIFY === "0",
  "the home folder": () => fs.existsSync(process.env.HOME!),
  "the current folder": () => fs.existsSync("vitest.config.ts"),
  "the platform": () => process.platform !== ("changed" as string),
  "the exit code": () => process.exitCode === undefined,
  "a listener": () => process.listenerCount("SIGHUP") === 0,
  "a global": () => !("addedByATest" in globalThis),
  "a stubbed global": () => fetch.name !== "stubbed",
  "a built-in function": () => os.hostname() !== "changed",
  "a built-in function imported by its name": () => readFileSync.name === "readFileSync",
  "the clock": () => Date.now() > 0 && !vi.isFakeTimers(),
};
const changed = () => Object.keys(isAsNew).filter((what) => !isAsNew[what]());

it(`process ${process.pid} looks like a new one`, async () => {
  expect(changed()).toEqual([]);
  expect(await vi.waitFor(() => "done")).toBe("done");
});

it("changes everything", () => {
  process.env.ADDED_BY_A_TEST = "1";
  vi.stubEnv("STUBBED_BY_A_TEST", "1");
  process.env.D2L_NOTIFY = "1";
  process.env.HOME = "changed";
  process.chdir(os.tmpdir());
  Object.defineProperty(process, "platform", { value: "changed" });
  process.exitCode = 3;
  process.on("SIGHUP", () => {});
  Object.assign(globalThis, { addedByATest: true });
  vi.stubGlobal("fetch", function stubbed() {});
  os.hostname = () => "changed";
  fs.readFileSync = (() => "changed") as never;
  syncBuiltinESMExports();
  vi.waitFor = async function changed() {} as never;
  vi.useFakeTimers({ now: 0 });
  expect(changed()).toEqual(Object.keys(isAsNew));
});
