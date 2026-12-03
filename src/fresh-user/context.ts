/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CredentialBackend } from "../auth/credential-store.js";
import { writeFileAtomicSync } from "../utils/atomic-write.js";
import type { Item, ItemOf, Manifest } from "./manifest.js";

export const PREFIX = "Brightspace MCP: ";

/** Every client CLI runs from a chosen folder, because Codex and Claude Code answer for the folder they run in. */
export type RunCommand = (command: string, args: string[], options: { cwd: string }) => { status: number | null; stdout: string };

export interface FreshUserDeps {
  home: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  isTTY: { stdin: boolean; stdout: boolean };
  prompt(question: string): Promise<string>;
  print(line: string, stream: "out" | "err"): void;
  backend: CredentialBackend;
  runCommand: RunCommand;
  now(): Date;
}

/** Output stays quiet: a client CLI's own messages would break the one-prefix-per-line rule. */
export function spawnRunner(env: NodeJS.ProcessEnv): RunCommand {
  return (command, args, { cwd }) => {
    const result = spawnSync(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf-8",
      shell: process.platform === "win32",
    });
    return { status: result.error ? null : result.status, stdout: result.stdout ?? "" };
  };
}

export function brightspaceDir(home: string): string {
  return path.join(home, ".brightspace-mcp");
}

export function snapshotDir(home: string): string {
  return path.join(brightspaceDir(home), "fresh-user-snapshot");
}

export const BACKUP_SERVICE_SUFFIX = ".fresh-user-bak";
export const SET_ASIDE_SERVICE_SUFFIX = ".fresh-user";

export type RestoreResult = { done: true; kept?: string } | { done: false; reason: string };

export interface Context {
  deps: FreshUserDeps;
  snapshotDir: string;
  manifest: Manifest;
  /** The folder a replaced file or app entry is kept in, created on first use. */
  backupDir(): string;
}

export interface PlanOptions {
  keepKeychain: boolean;
  /** The authenticator key is kept unless asked for: re-enrolling it means a trip to Microsoft's Security info page. */
  resetAuthenticator: boolean;
}

export interface ItemKind<K extends Item["kind"]> {
  /** `apps` items stay in place with --sign-in-only. */
  group: "apps" | "sign-in";
  /** What reset would set aside, plus one line for each thing it leaves on purpose. Reads only. */
  plan(ctx: Omit<Context, "manifest" | "backupDir">, options: PlanOptions): Promise<{ items: ItemOf<K>[]; notes: string[] }>;
  /** A short name for the item. Never a value. */
  label(item: ItemOf<K>): string;
  setAside(item: ItemOf<K>, ctx: Context): Promise<void>;
  restore(item: ItemOf<K>, ctx: Context): Promise<RestoreResult>;
}

export function createBackupDirFactory(home: string, now: () => Date): () => string {
  let dir: string | undefined;
  return () => {
    if (dir) return dir;
    const stamp = now().toISOString().replace(/[:.]/g, "-");
    dir = path.join(brightspaceDir(home), `fresh-user-${stamp}.bak`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
}

/** Saves a replaced app entry next to the replaced files. */
export function keepEntryBackup(ctx: Context, name: string, entry: unknown): string {
  const file = path.join(ctx.backupDir(), `${name}.json`);
  writeFileAtomicSync(file, JSON.stringify(entry, null, 2) + "\n", { mode: 0o600 });
  return file;
}

/** Rename, or copy then remove when the two places are on different disks. */
export function movePath(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

export function sameValue(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(a, b);
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cliInstalled(deps: FreshUserDeps, command: string): boolean {
  return deps.runCommand(command, ["--version"], { cwd: deps.home }).status === 0;
}
