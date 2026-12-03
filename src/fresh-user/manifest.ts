/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 *
 * The record of what `fresh-user` set aside. It is rewritten after every
 * step, so a run that stops part way leaves an accurate list for --restore.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicSync } from "../utils/atomic-write.js";

type ItemState = "set-aside" | "restored";

export type JsonApp = "claude-desktop" | "cursor" | "antigravity";

export type CodexTransport =
  | { type: "stdio"; command: string; args: string[] }
  | { type: "streamable_http"; url: string; bearerTokenEnvVar: string | null };

export type ClaudeCodeScope =
  | { scope: "user" }
  | { scope: "local"; projectDir: string };

/** Never the authenticator key: fresh-user leaves it where it is in every mode. */
export type SecretKind = "password" | "session-key";

/** Every value here is what was removed. A credential's value never is: it waits in the credential store. */
export type Item = { state: ItemState } & (
  | { kind: "json-entry"; app: JsonApp; file: string; entry: unknown }
  | { kind: "codex-entry"; transport: CodexTransport }
  | ({ kind: "claude-code-entry"; entry: unknown } & ClaudeCodeScope)
  | { kind: "secret"; service: string; account: string; secretKind: SecretKind }
  | { kind: "path"; role: "config" | "session"; original: string }
);

export type ItemOf<K extends Item["kind"]> = Extract<Item, { kind: K }>;

type Mode = "full" | "sign-in-only";

export interface Manifest {
  version: 1;
  createdAt: string;
  mode: Mode;
  keepKeychain: boolean;
  items: Item[];
}

const MANIFEST_FILE = "manifest.json";

export function writeManifest(snapshotDir: string, manifest: Manifest): void {
  writeFileAtomicSync(path.join(snapshotDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
}

/** The manifest, or null when there is no snapshot. A manifest that does not parse is an error, never "nothing set aside". */
export function readManifest(snapshotDir: string): Manifest | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(snapshotDir, MANIFEST_FILE), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<Manifest> | null;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items) || typeof parsed.createdAt !== "string") {
    throw new Error(`${path.join(snapshotDir, MANIFEST_FILE)} is not a manifest this version understands. Nothing was changed.`);
  }
  return parsed as Manifest;
}
