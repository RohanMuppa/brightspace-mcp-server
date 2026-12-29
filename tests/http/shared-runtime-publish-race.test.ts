import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { publishRuntimeAddress, readRuntimeAddress } from "../../src/runtime-address.js";

/**
 * A new runtime replaces the dead one's state.json while every chat that is
 * waiting for it reads that file every few milliseconds. Windows cannot
 * replace a file while any handle to it is open, so the replace has to win a
 * gap between reads, and it lost five retries in a row. Nothing here is faked:
 * on Windows this is the race that failed the 8.1.6 publish (2026-12-14, and
 * on Windows CI Node 24 for this test before the fix); elsewhere it passes
 * either way.
 */
describe("replacing state.json while chats poll it", () => {
  const ROUNDS = 25;
  const CHATS = 6;
  const CHAT_POLL_MS = 10;
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bs-publish-race-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("publishes the new address every time", async () => {
    const file = join(dir, "state.json");
    const stale = { pid: 2 ** 22 + 7, url: "http://127.0.0.1:9/mcp", token: "x".repeat(64) };
    for (let round = 0; round < ROUNDS; round++) {
      writeFileSync(file, JSON.stringify(stale));
      let polling = true;
      const chats = Array.from({ length: CHATS }, async () => {
        while (polling) {
          await readRuntimeAddress(dir);
          await delay(CHAT_POLL_MS);
        }
      });
      const fresh = { pid: process.pid, url: `http://127.0.0.1:${5000 + round}/mcp`, token: String(round).repeat(64).slice(0, 64) };
      try {
        await publishRuntimeAddress(file, fresh);
      } finally {
        polling = false;
        await Promise.all(chats);
      }
      expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual(fresh);
    }
  }, 60_000);
});
