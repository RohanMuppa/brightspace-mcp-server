import { open } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import { afterAll, vi } from "vitest";

// A test file runs in a process that has run others before it: `isolate: false` in vitest.config.ts. A process
// of its own for each of them took half the time of a full run, to start it and to load the same packages again.
// So this makes the used process like a new one. It puts back what the file before changed, and lets every file
// load the server's modules anew. It has to be the first of the `setupFiles`. It imports nothing from src/,
// like ledger-isolation.ts.

type Properties = Map<PropertyKey, PropertyDescriptor>;
interface Start {
  cwd: string;
  env: NodeJS.ProcessEnv;
  objects: Map<object, Properties>;
  listeners: Map<string | symbol, unknown[]>;
}

const MODULES = [
  "child_process", "crypto", "dns", "dns/promises", "events", "fs", "fs/promises", "http", "https", "net", "os", "path",
  "readline", "stream", "timers", "timers/promises", "tls", "url", "util", "worker_threads", "zlib",
];
/** vitest's own state. It is meant to change from file to file. */
const VITEST = /vitest|jest/i;

const properties = (object: object): Properties =>
  new Map(Reflect.ownKeys(object).filter((key) => !VITEST.test(String(key))).map((key) => [key, Object.getOwnPropertyDescriptor(object, key)!]));
const listeners = () => new Map(process.eventNames().map((name) => [name, process.rawListeners(name)]));

async function remember(): Promise<Start> {
  const require = createRequire(import.meta.url);
  const file = await open(import.meta.filename);
  const fileHandle: object = Object.getPrototypeOf(file);
  await file.close();
  const objects = [globalThis, process, console, Date, JSON, Math, vi, fileHandle, ...MODULES.map((name) => require(`node:${name}`))];
  return { cwd: process.cwd(), env: { ...process.env }, objects: new Map(objects.map((object) => [object, properties(object)])), listeners: listeners() };
}

function putBack(start: Start): void {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.chdir(start.cwd);
  process.exitCode = undefined;
  for (const key of Object.keys(process.env)) if (!(key in start.env) && !VITEST.test(key)) delete process.env[key];
  for (const [key, value] of Object.entries(start.env)) if (process.env[key] !== value && !VITEST.test(key)) process.env[key] = value;
  for (const [object, before] of start.objects) {
    const now = properties(object);
    for (const key of now.keys()) if (!before.has(key)) Reflect.deleteProperty(object, key);
    for (const [key, was] of before) {
      const is = now.get(key);
      if (!is || !Object.is(is.value, was.value) || is.get !== was.get || is.set !== was.set) Reflect.defineProperty(object, key, was);
    }
  }
  syncBuiltinESMExports();
  for (const [name, all] of listeners()) for (const listener of all) if (!start.listeners.get(name)?.includes(listener)) process.removeListener(name, listener as () => void);
  vi.resetModules();
}

const START = Symbol.for("brightspace-mcp-server: the process before its first test file");
const known = globalThis as unknown as Record<symbol, Start | undefined>;
if (known[START]) putBack(known[START]);
else Object.defineProperty(globalThis, START, { value: await remember() });

/** What keeps this process busy: "Timeout", "TCPServerWrap", "ProcessWrap". The pipes are its input and output, and how it talks to vitest. */
const running = () => process.getActiveResourcesInfo().filter((name) => name !== "PipeWrap").sort();
const before = running();
const pause = timers.setTimeout;

// The last thing a file does. A process of its own would end here, with everything a test left running.
// In this one it goes on while the next file runs, and that one could fail because of it.
afterAll(async () => {
  let left: string[] = [];
  for (let tries = 0; tries < 400; tries++) {
    left = running();
    for (const name of before) if (left.includes(name)) left.splice(left.indexOf(name), 1);
    if (left.length === 0) return;
    await pause(5);
  }
  throw new Error(`This is still running after the last test: ${left.join(", ")}. It would go on while the next file is tested. Stop it in the test. npx vitest run --detectAsyncLeaks <file> shows where it starts.`);
});
