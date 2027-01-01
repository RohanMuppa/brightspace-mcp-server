/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";

/**
 * Write a file so that a reader never sees a half-written one.
 *
 * The content is staged to a sibling temp file, flushed, and then renamed over
 * the target. Rename is atomic on the same filesystem, so a crash, a signal, or
 * a second writer mid-way leaves either the old file or the new one, never a
 * truncated mix. The session store and the config store both hold secrets
 * and are both written by more than one process, which is why they use this.
 *
 * A staging write that fails after the exclusive open takes its temp file with
 * it: an orphan would sit next to the secret it half-wrote. A failed open must
 * leave a file this writer did not create alone.
 *
 * On Windows a rename can fail transiently while antivirus or an indexer
 * holds the target open, so those errors are retried a few times.
 *
 * Windows also cannot replace a file while any handle to it is open. A file
 * that other processes read in a loop (the shared runtime's address) never
 * has a long enough gap, and the retries run out. `discardExisting` removes
 * the old file first, which an open reader does not prevent, so the rename
 * lands on a name nothing can hold. Use it only when the old content is dead:
 * a crash between the removal and the rename leaves no file, not the old one.
 */

const TRANSIENT_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 5;
const RENAME_BASE_DELAY_MS = 50;

export interface AtomicWriteOptions {
  mode?: number;
  /** Remove the file at `target` before the rename, so readers cannot keep the rename from replacing it. */
  discardExisting?: boolean;
  /** Injection seam for tests. */
  renameImpl?: (from: string, to: string) => Promise<void>;
  /** Injection seam for tests. */
  sleep?: (ms: number) => Promise<void>;
}

function tempPathFor(target: string): string {
  return `${target}.tmp-${randomBytes(6).toString("hex")}`;
}

function isTransient(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
  return TRANSIENT_RENAME_ERRORS.has(code);
}

export async function writeFileAtomic(
  target: string,
  data: string | Buffer,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const {
    mode,
    discardExisting = false,
    renameImpl = (from, to) => fs.rename(from, to),
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options;

  const tmp = tempPathFor(target);
  const handle = await fs.open(tmp, "wx", mode);

  try {
    try {
      await handle.writeFile(data);
      // open's mode is subject to the umask; chmod is not.
      if (mode !== undefined && process.platform !== "win32") {
        await handle.chmod(mode);
      }
      // Flush before the rename. A rename that reaches disk ahead of the bytes
      // it points at leaves a truncated file, which is the one outcome this
      // module exists to rule out.
      await handle.sync();
    } finally {
      await handle.close();
    }

    for (let attempt = 1; ; attempt++) {
      try {
        if (discardExisting) await fs.rm(target, { force: true });
        await renameImpl(tmp, target);
        return;
      } catch (error) {
        if (!isTransient(error) || attempt >= RENAME_ATTEMPTS) throw error;
        await sleep(RENAME_BASE_DELAY_MS * attempt);
      }
    }
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Synchronous twin for the config store, which is written from the CLI. */
export function writeFileAtomicSync(
  target: string,
  data: string | Buffer,
  options: { mode?: number } = {}
): void {
  const { mode } = options;
  const tmp = tempPathFor(target);
  const fd = fsSync.openSync(tmp, "wx", mode);

  try {
    try {
      fsSync.writeFileSync(fd, data);
      if (mode !== undefined && process.platform !== "win32") {
        fsSync.fchmodSync(fd, mode);
      }
      fsSync.fsyncSync(fd);
    } finally {
      fsSync.closeSync(fd);
    }

    for (let attempt = 1; ; attempt++) {
      try {
        fsSync.renameSync(tmp, target);
        return;
      } catch (error) {
        if (!isTransient(error) || attempt >= RENAME_ATTEMPTS) throw error;
        // A short synchronous pause; there is no event loop to yield to here.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_BASE_DELAY_MS * attempt);
      }
    }
  } catch (error) {
    // Cleanup must not replace the failure the caller needs to see.
    try {
      fsSync.rmSync(tmp, { force: true });
    } catch {
      // The temp file outliving a failed write is the lesser problem.
    }
    throw error;
  }
}
