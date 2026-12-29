import fs from "node:fs";
import { open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { vi } from "vitest";

// CI runs many test files at once, and its machines can stall for a second. Two things keep that from
// slowing the tests down or failing them. This imports nothing from src/, like ledger-isolation.ts.

// 1. Every saved session, config and ledger is forced to the disk, so that it survives a power cut. No test
// has one, and waiting for the disk was about a quarter of the time of the tests that save files on Windows.
// Twice in 40 runs it held up saved-topics.test.ts there until the test ran out of time, or its writers did.
// So nothing is forced here. tests/utils/atomic-write.test.ts, which checks that the content is forced, turns
// it on again. A test of new code that forces a write must do so too.
const file = await open(import.meta.filename);
const handle: { sync(): Promise<void> } = Object.getPrototypeOf(file);
await file.close();
const real = { sync: handle.sync, fsyncSync: fs.fsyncSync };
export function forceWrites(on: boolean): void {
  handle.sync = on ? real.sync : async () => {};
  fs.fsyncSync = on ? real.fsyncSync : () => {};
  syncBuiltinESMExports();
}
forceWrites(false);

// 2. vi.waitFor gives up after 1 second unless a test says otherwise. 12 CI jobs failed at that second in
// December 2026. With 10 seconds no wait ran out in 40 runs on busy Windows machines, though four took longer
// than a second, the longest 1.9. A wait still ends as soon as its check passes.
const { waitFor } = vi;
vi.waitFor = (callback, options) => waitFor(callback, typeof options === "number" ? options : { timeout: 10_000, ...options });
