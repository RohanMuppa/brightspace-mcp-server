/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 *
 * The file a running shared runtime publishes its address in. Apart from
 * shared-runtime.ts, which starts the server: CI then sees that what only reads
 * the address does not use the server, and picks its tests by that.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileAtomic, type AtomicWriteOptions } from "./utils/atomic-write.js";

export const STATE_FILE = "state.json";

/** Where a running shared runtime listens, published in its state file. */
export interface RuntimeAddress {
  pid: number;
  url: string;
  token: string;
}

/** The internal runtime publishes only the literal loopback endpoint. Keep
 * the raw record for ownership and cleanup even when its URL is unreadable. */
export function isPublishedRuntimeEndpoint(url: string): boolean {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/.exec(url);
  return match !== null && match[0] === url && Number(match[1]) <= 65535;
}

/** Errors that mean the file is held open for a moment (antivirus, an indexer, a replace in progress on Windows). */
const TRANSIENT_FILE_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);
const READ_ATTEMPTS = 6;
const READ_RETRY_MS = 20;

export interface ReadAddressOptions {
  /** Injection seam for tests. */
  readFile?: (file: string) => Promise<string>;
  /** Injection seam for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The published address in `dir`, or undefined when no runtime has published one.
 *
 * A file that is momentarily locked (EPERM, EBUSY, EACCES) or caught as
 * unparseable JSON is read again a few times before it counts as unreadable:
 * the runtime replaces this file while relays poll it, and a reader that
 * lost that race must look again, not take it for "no runtime". A missing
 * file, or well-formed JSON of the wrong shape, is an answer and is not retried.
 */
export async function readRuntimeAddress(
  dir: string,
  { readFile = (file) => fs.readFile(file, "utf-8"), sleep = (ms) => delay(ms) }: ReadAddressOptions = {},
): Promise<RuntimeAddress | undefined> {
  const file = path.join(dir, STATE_FILE);
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt++) {
    try {
      const parsed = JSON.parse(await readFile(file)) as Partial<RuntimeAddress> | null;
      if (parsed && typeof parsed.pid === "number" && typeof parsed.url === "string" && typeof parsed.token === "string") {
        return { pid: parsed.pid, url: parsed.url, token: parsed.token };
      }
      return undefined;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      const retryable = error instanceof SyntaxError || TRANSIENT_FILE_ERRORS.has(code);
      if (!retryable || attempt >= READ_ATTEMPTS) return undefined;
      await sleep(READ_RETRY_MS * attempt);
    }
  }
  return undefined;
}

/**
 * Put `address` in `stateFile`, which the caller may write because it holds
 * the owner lock: whatever is there belongs to a runtime that is gone.
 *
 * The file is staged in a temp file and renamed into place, so a reader never
 * sees half of it. The old file is removed first because every chat waiting
 * for this runtime reads it every few milliseconds, and Windows cannot
 * replace a file that is open: the replace lost to the readers, five retries
 * in a row (failed the 8.1.6 publish, 2026-12-14, and Windows CI run
 * 51538835159, 2026-12-24). A publish that still fails throws, so the start
 * fails with the reason instead of leaving relays waiting for an address that
 * will never appear.
 */
export async function publishRuntimeAddress(
  stateFile: string,
  address: RuntimeAddress,
  { renameImpl, sleep }: Pick<AtomicWriteOptions, "renameImpl" | "sleep"> = {},
): Promise<void> {
  try {
    await writeFileAtomic(stateFile, JSON.stringify(address), { mode: 0o600, discardExisting: true, renameImpl, sleep });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not publish the shared runtime's address to ${stateFile}: ${reason}`, { cause: error });
  }
}
