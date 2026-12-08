/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { writeFileAtomic } from "../utils/atomic-write.js";
import { log } from "../utils/logger.js";
import type { ApiVersions } from "./types.js";

/**
 * The file that keeps one host's discovered versions. The folder it sits in is
 * shared by every school (a user with no username has no per-account folder),
 * so the name carries a hash of the origin and two schools never overwrite each
 * other.
 */
export function versionCacheFileName(baseUrl: string): string {
  const origin = URL.canParse(baseUrl) ? new URL(baseUrl).origin : "";
  return `api-versions-${createHash("sha256").update(origin).digest("hex").slice(0, 16)}.json`;
}
/** A saved answer older than this is ignored and discovery asks Brightspace again. */
export const VERSION_CACHE_TTL_MS = 24 * 60 * 60_000;
/** A saved time this far ahead of now is a clock that moved, not a fresh answer. */
const CLOCK_SKEW_MS = 60_000;
const VERSION_PATTERN = /^\d{1,4}\.\d{1,4}$/;

/** The last versions this computer discovered for one Brightspace host. */
export interface VersionCache {
  /**
   * The saved versions, or undefined when none can be trusted: no file, an
   * unreadable or malformed one, one for another host, or one older than the
   * TTL. Never throws, so the caller falls back to asking Brightspace.
   */
  load(): Promise<ApiVersions | undefined>;
  /** Save what discovery found. Best effort: a failed write is only logged. */
  save(versions: ApiVersions): Promise<void>;
  /** Forget the saved answer, because Brightspace refused a request made with it. Best effort. */
  clear(): Promise<void>;
}

/** The cache kept in `<dir>/api-versions-<hash of the origin>.json`, valid for one host and one day. */
export function fileVersionCache(dir: string, baseUrl: string, now: () => number = Date.now): VersionCache {
  const file = path.join(dir, versionCacheFileName(baseUrl));
  // A base URL that does not parse is the client's error to report; this just keeps nothing.
  const origin = URL.canParse(baseUrl) ? new URL(baseUrl).origin : undefined;
  return {
    async load() {
      if (origin === undefined) return undefined;
      let raw: string;
      try {
        raw = await fs.readFile(file, "utf-8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") log("DEBUG", "Could not read the saved API versions; asking Brightspace", error);
        return undefined;
      }
      try {
        const saved = JSON.parse(raw) as Record<string, unknown> | null;
        if (saved === null || typeof saved !== "object") return undefined;
        const { origin: savedOrigin, lp, le, savedAt } = saved;
        if (savedOrigin !== origin) return undefined;
        if (typeof lp !== "string" || !VERSION_PATTERN.test(lp)) return undefined;
        if (typeof le !== "string" || !VERSION_PATTERN.test(le)) return undefined;
        if (typeof savedAt !== "number" || !Number.isFinite(savedAt)) return undefined;
        const age = now() - savedAt;
        if (age > VERSION_CACHE_TTL_MS || age < -CLOCK_SKEW_MS) return undefined;
        return { lp, le };
      } catch {
        return undefined;
      }
    },
    async save(versions) {
      if (origin === undefined) return;
      try {
        await writeFileAtomic(file, JSON.stringify({ origin, lp: versions.lp, le: versions.le, savedAt: now() }), { mode: 0o600 });
      } catch (error) {
        log("DEBUG", "Could not save the API versions; the next start asks Brightspace again", error);
      }
    },
    async clear() {
      try {
        await fs.rm(file, { force: true });
      } catch (error) {
        log("DEBUG", "Could not delete the saved API versions", error);
      }
    },
  };
}
