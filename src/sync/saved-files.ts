/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isNetworkOrDevicePath } from "../utils/sensitive-paths.js";
import type { SavedCandidate } from "./saved-topics.js";

// A file number can be reused after deletion. Include the creation time and keep all 64 bits.
export function fileId(stat: BigIntStats): string | undefined {
  if (!stat.isFile() || stat.ino === 0n || stat.birthtimeNs <= 0n) return undefined;
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function readFileId(value: unknown): string | undefined {
  return typeof value === "string" && /^-?\d{1,20}:-?\d{1,20}:\d{1,20}$/.test(value) ? value : undefined;
}

// Match the fractional milliseconds in older manifests made with Node's number-valued stat.
export function mtimeMs(stat: BigIntStats): number {
  return Number(stat.mtimeNs / 1_000_000_000n) * 1000 + Number(stat.mtimeNs % 1_000_000_000n) / 1e6;
}

function legacyPath(file: string): string {
  const name = path.basename(file).replace(/[ _-]+/g, "-");
  return path.join(path.dirname(file), name);
}

function legacyKey(normalizedPath: string, size: number, modified?: number): string {
  return `legacy:${size}:${modified}:${normalizedPath}`;
}

type Index = Map<string, string | null>;
const MAX_RENAME_ENTRIES = 4096;

export class SavedFileError extends Error {}

/** One call only. A later check must see a second rename or a deletion. */
export class SavedFileChecks {
  private readonly folders = new Map<string, Promise<void>>();
  private readonly indexes = new Map<string, Promise<Index>>();
  private readonly recordedPaths = new Set<string>();
  private readonly legacyRecords = new Map<string, number>();
  private remaining = MAX_RENAME_ENTRIES;

  record(entry: SavedCandidate): void {
    if (!entry.path) return;
    this.recordedPaths.add(entry.path);
    if (entry.fileId || entry.size === undefined || entry.mtimeMs === undefined) return;
    const key = legacyKey(legacyPath(entry.path), entry.size, entry.mtimeMs);
    this.legacyRecords.set(key, (this.legacyRecords.get(key) ?? 0) + 1);
  }

  async requireFolder(folder: string): Promise<void> {
    if (isNetworkOrDevicePath(folder) || !path.isAbsolute(folder) || folder.length > 4096 || folder.split(path.sep).includes("..")) {
      throw new SavedFileError("the recorded path is unsafe");
    }
    // macOS exposes its temporary folders through these system aliases.
    if (process.platform === "darwin") folder = folder.replace(/^\/(var|tmp)(?=\/|$)/, "/private/$1");
    const parent = path.dirname(folder);
    let check = this.folders.get(folder);
    if (!check) {
      const ready = folder === parent ? Promise.resolve() : this.requireFolder(parent);
      check = ready.then(async () => {
        if (!(await fs.lstat(folder)).isDirectory()) throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
      });
      this.folders.set(folder, check);
    }
    await check;
  }

  async identity(file: string): Promise<string | undefined> {
    try {
      await this.requireFolder(path.dirname(file));
      return fileId(await fs.lstat(file, { bigint: true }));
    } catch {
      return undefined;
    }
  }

  async find(file: string, entry: SavedCandidate): Promise<string | undefined> {
    const folder = path.dirname(file);
    await this.requireFolder(folder);
    const stat = await fs.lstat(file).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (stat?.isSymbolicLink()) throw new SavedFileError("the recorded path is a symbolic link");
    if (stat?.isFile()) return file;

    const key = entry.fileId ?? (entry.size !== undefined ? legacyKey(legacyPath(file), entry.size, entry.mtimeMs) : undefined);
    if (!key || folder === path.dirname(folder)) return undefined;
    let index = this.indexes.get(folder);
    if (!index) {
      index = this.scan(folder);
      this.indexes.set(folder, index);
    }
    const match = (await index).get(key);
    if (match === null || (match && (this.legacyRecords.get(key) ?? 0) > 1)) {
      throw new SavedFileError("the possible rename matches multiple files or records");
    }
    if (match && !entry.fileId && entry.mtimeMs === undefined) {
      throw new SavedFileError("possible rename, but the old record has no file ID or modification time. Confirm the path and use mark_course_files_saved");
    }
    return match;
  }

  private async scan(folder: string): Promise<Index> {
    if (this.remaining-- <= 0) throw new SavedFileError("the search for renamed files reached its limit");
    const index: Index = new Map();
    for await (const item of await fs.opendir(folder)) {
      if (this.remaining-- <= 0) throw new SavedFileError("the search for renamed files reached its limit");
      if (!item.isFile() || item.name.startsWith(".")) continue;
      const file = path.join(folder, item.name);
      if (this.recordedPaths.has(file)) continue;
      const stat = await fs.lstat(file, { bigint: true });
      if (!stat.isFile()) continue;
      const id = fileId(stat);
      if (id) index.set(id, file);
      const normalized = legacyPath(file);
      const size = Number(stat.size);
      index.set(legacyKey(normalized, size), file);
      const key = legacyKey(normalized, size, mtimeMs(stat));
      index.set(key, index.has(key) ? null : file);
    }
    return index;
  }
}
