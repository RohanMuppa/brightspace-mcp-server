import fs, { linkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

// Two test files load this, one after the other in the same process. Each looks for what the one before
// could have left, then changes all of it and puts nothing back.

const isAsNew: Record<string, () => boolean> = {
  "an added environment variable": () => !("ADDED_BY_A_TEST" in process.env),
  "a changed environment variable": () => process.env.D2L_NOTIFY === "0",
  "the home folder": () => fs.existsSync(process.env.HOME!),
  "the current folder": () => fs.existsSync("vitest.config.ts"),
  "the platform": () => process.platform !== ("changed" as string),
  "the exit code": () => process.exitCode === undefined,
  "a listener": () => process.listenerCount("SIGHUP") === 0,
  "a global": () => !("addedByATest" in globalThis),
  "a built-in function": () => os.hostname() !== "changed",
  "a built-in function imported by its name": () => linkSync.name === "linkSync",
  "the clock": () => Date.now() > 1 && !vi.isFakeTimers(),
  // What the file before stubbed must not come back when this one stops stubbing.
  "a stubbed environment variable": () => { vi.unstubAllEnvs(); return !("STUBBED_BY_A_TEST" in process.env); },
  "a stubbed global": () => { vi.unstubAllGlobals(); return !("stubbedByATest" in globalThis); },
};
const changed = () => Object.keys(isAsNew).filter((what) => !isAsNew[what]());

// Replaced before anything looks at vitest's fake timers, which are to work all the same.
const { name } = setTimeout;
globalThis.setTimeout = function replaced() {} as never;

it(`process ${process.pid} looks like a new one`, async () => {
  expect(name).toBe("setTimeout");
  expect(changed()).toEqual([]);
  expect(await vi.waitFor(() => "done")).toBe("done");
});

it("changes everything", () => {
  Object.assign(process.env, { ADDED_BY_A_TEST: "1", STUBBED_BY_A_TEST: "1" });
  process.env.D2L_NOTIFY = "1";
  process.env.HOME = "changed";
  process.chdir(os.tmpdir());
  Object.defineProperty(process, "platform", { value: "changed" });
  process.exitCode = 3;
  process.on("SIGHUP", () => {});
  Object.assign(globalThis, { addedByATest: 1, stubbedByATest: 1 });
  os.hostname = () => "changed";
  fs.linkSync = () => {};
  syncBuiltinESMExports();
  vi.waitFor = async function changed() {} as never;
  vi.useFakeTimers({ now: 0 });
  expect(setTimeout(() => {}, 1)).toHaveProperty("unref");
  expect(changed()).toEqual(Object.keys(isAsNew));
  vi.stubEnv("STUBBED_BY_A_TEST", "2");
  vi.stubGlobal("stubbedByATest", 2);
});
