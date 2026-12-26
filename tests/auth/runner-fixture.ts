import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn(), execFileSync: vi.fn() }));
vi.mock("../../src/utils/logger.js", () => ({ log: vi.fn() }));
vi.mock("../../src/utils/dev-activity.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/utils/dev-activity.js")>(), devActivity: vi.fn(),
}));

// Every child a test creates, so afterEach can close the ones a test leaves
// running. A child that never closes keeps its process "exit" listener.
const children: EventEmitter[] = [];

export function mockChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 12345, stderr: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(),
  });
  children.push(child);
  return child;
}

/** Track whether and how a call has settled, without awaiting it. */
export function track<T>(call: Promise<T>) {
  const state = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  call.then((value) => { state.settled = true; state.value = value; }, (error: unknown) => { state.settled = true; state.error = error; });
  return state;
}

export type Child = ReturnType<typeof mockChild>;

export function nextChild(): Child {
  const child = mockChild();
  vi.mocked(spawn).mockReturnValue(child as never);
  return child;
}

export function closeChildren() {
  for (const leftover of children.splice(0)) leftover.emit("close", 0);
}

