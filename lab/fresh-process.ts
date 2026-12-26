import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { afterAll, expect, vi } from "vitest";

const require = createRequire(import.meta.url);
const KEY = Symbol.for("tests/first-state");
const skip = (key: PropertyKey) => /vitest|jest/i.test(String(key)) || key === KEY;
type State = { env: Record<string, string | undefined>; cwd: string; objects: Map<object, PropertyDescriptorMap>; listeners: Map<string | symbol, Function[]> };
const report = (kind: string, what: string) => { if (process.env.LEAKS_OUT) fs.appendFileSync(process.env.LEAKS_OUT, JSON.stringify({ kind, what, file: expect.getState().testPath?.replaceAll("\\", "/").split("/tests/")[1] }) + "\n"); };

const describeAll = (object: object) => Object.fromEntries(Reflect.ownKeys(object).filter((key) => !skip(key)).map((key) => [key, Object.getOwnPropertyDescriptor(object, key)!])) as PropertyDescriptorMap;
const same = (a?: PropertyDescriptor, b?: PropertyDescriptor) => !!a && !!b && a.value === b.value && a.get === b.get && a.set === b.set;

function takeState(): State {
  const modules = ["fs", "fs/promises", "os", "path", "child_process", "http", "https", "net", "tls", "dns", "dns/promises", "crypto", "timers", "timers/promises", "util", "events", "stream", "url", "worker_threads", "zlib", "readline"];
  const objects = new Map<object, PropertyDescriptorMap>();
  for (const object of [globalThis, process, console, Date, Math, JSON, ...modules.map((name) => require(`node:${name}`))]) if (!objects.has(object)) objects.set(object, describeAll(object));
  return { env: { ...process.env }, cwd: process.cwd(), objects, listeners: new Map(process.eventNames().map((name) => [name, process.rawListeners(name as never) as Function[]])) };
}

function restore(state: State, tell: boolean) {
  vi.useRealTimers();
  const said: string[] = [];
  if (process.cwd() !== state.cwd) { said.push("cwd"); process.chdir(state.cwd); }
  for (const key of Object.keys(process.env)) if (!(key in state.env)) { said.push(`env +${key}`); delete process.env[key]; }
  for (const [key, value] of Object.entries(state.env)) if (process.env[key] !== value) { said.push(`env ${key}`); process.env[key] = value; }
  for (const [object, first] of state.objects) {
    const name = object === globalThis ? "globalThis" : object === process ? "process" : (object as { name?: string }).name ?? "module";
    for (const key of Reflect.ownKeys(object)) if (!skip(key) && !Object.hasOwn(first, key)) { said.push(`${name} +${String(key)}`); Reflect.deleteProperty(object, key); }
    for (const key of Reflect.ownKeys(first)) {
      const now = Object.getOwnPropertyDescriptor(object, key), then = (first as Record<PropertyKey, PropertyDescriptor>)[key as string];
      if (same(now, then) || (object === process && ["exitCode", "env", "title"].includes(String(key)))) continue;
      said.push(`${name} ${String(key)}`);
      try { if (now?.writable && "value" in then) (object as Record<PropertyKey, unknown>)[key] = then.value; else Object.defineProperty(object, key, then); } catch (error) { said.push(`(${String(error).slice(0, 60)})`); }
    }
  }
  syncBuiltinESMExports();
  for (const name of process.eventNames()) for (const listener of process.rawListeners(name as never) as Function[]) if (!state.listeners.get(name)?.includes(listener)) { said.push(`listener ${String(name)}`); process.removeListener(name as string, listener as never); }
  if (process.exitCode !== undefined) { said.push("exitCode"); process.exitCode = undefined; }
  if (tell && said.length) report("state left by the file before", said.join(", ").slice(0, 600));
}

const holder = globalThis as unknown as Record<symbol, State | undefined>;
if (holder[KEY]) restore(holder[KEY], true);
else holder[KEY] = takeState();
vi.resetModules();

