/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 *
 * What makes the server know who you are: config.json, the session folder
 * and the credential-store entries. saved-topics.json is the download ledger,
 * not sign-in state, so it stays.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CREDENTIAL_SERVICE, credentialAccounts, sessionKeyAccount } from "../auth/credential-store.js";
import type { ConfigStoreData } from "../utils/config-store.js";
import { resolveSessionRoot } from "../utils/config.js";
import {
  BACKUP_SERVICE_SUFFIX,
  brightspaceDir,
  movePath,
  SET_ASIDE_SERVICE_SUFFIX,
  type Context,
  type FreshUserDeps,
  type ItemKind,
  type RestoreResult,
} from "./context.js";
import type { ItemOf, SecretKind } from "./manifest.js";

const DEFAULT_BASE_URL = "https://purdue.brightspace.com";

export function configFile(home: string): string {
  return path.join(brightspaceDir(home), "config.json");
}

/** The saved settings, or null when there are none or they don't parse; the file itself is set aside either way. */
export function readStore(home: string): ConfigStoreData | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configFile(home), "utf-8"));
    return typeof parsed === "object" && parsed !== null ? parsed as ConfigStoreData : null;
  } catch {
    return null;
  }
}

export function currentSessionRoot(deps: FreshUserDeps): string {
  return resolveSessionRoot(readStore(deps.home), deps.env, deps.home);
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// ── config.json and the session folder ──

const storedName = (role: "config" | "session") => (role === "config" ? "config.json" : "session");

export const pathKind: ItemKind<"path"> = {
  group: "sign-in",
  async plan({ deps, snapshotDir }) {
    const items: ItemOf<"path">[] = [];
    const notes: string[] = [];
    const config = configFile(deps.home);
    if (exists(config)) items.push({ kind: "path", state: "set-aside", role: "config", original: config });
    const root = currentSessionRoot(deps);
    if (inside(snapshotDir, root) || inside(root, snapshotDir)) {
      notes.push(`Leaving the session folder ${root} in place: it overlaps the snapshot folder.`);
    } else if (exists(root)) {
      items.push({ kind: "path", state: "set-aside", role: "session", original: root });
    }
    return { items, notes };
  },
  label: (item) => (item.role === "config" ? `settings (${item.original})` : `session folder (${item.original})`),
  async setAside(item, { snapshotDir }) {
    const stored = path.join(snapshotDir, storedName(item.role));
    if (!exists(item.original)) return;
    if (exists(stored)) throw new Error(`${stored} already exists`);
    movePath(item.original, stored);
  },
  async restore(item, ctx): Promise<RestoreResult> {
    const stored = path.join(ctx.snapshotDir, storedName(item.role));
    // Nothing in the snapshot means the move never happened, or was already undone.
    if (!exists(stored)) return { done: true };
    let kept: string | undefined;
    if (exists(item.original)) {
      const identical = item.role === "config" && fs.readFileSync(item.original).equals(fs.readFileSync(stored));
      if (identical) {
        fs.rmSync(stored);
        return { done: true };
      }
      kept = path.join(ctx.backupDir(), storedName(item.role));
      movePath(item.original, kept);
    }
    fs.mkdirSync(path.dirname(item.original), { recursive: true, mode: 0o700 });
    movePath(stored, item.original);
    return { done: true, kept };
  },
};

// ── credential-store entries ──

/** Every school and account this machine may have saved secrets for: config.json's and the environment's, in every combination. */
function accounts(deps: FreshUserDeps): { baseUrl: string; username: string }[] {
  const store = readStore(deps.home);
  const origins = new Set<string>();
  for (const url of [deps.env.D2L_BASE_URL, store?.baseUrl]) {
    if (!url || !URL.canParse(url)) continue;
    origins.add(new URL(url).origin);
  }
  if (origins.size === 0) origins.add(DEFAULT_BASE_URL);
  const usernames = new Set([deps.env.D2L_USERNAME, store?.username].filter((u): u is string => typeof u === "string" && u !== ""));
  return [...origins].flatMap((baseUrl) => [...usernames].map((username) => ({ baseUrl, username })));
}

/** Each session folder's encryption key is named after its realpath, so this must run before the folder moves. */
function sessionKeyAccounts(root: string): string[] {
  const dirs = [root];
  try {
    for (const entry of fs.readdirSync(path.join(root, "accounts"), { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(path.join(root, "accounts", entry.name));
    }
  } catch {
    // No accounts folder: only the root can hold a key.
  }
  return dirs.flatMap((dir) => {
    try {
      return [sessionKeyAccount(fs.realpathSync(dir))];
    } catch {
      return [];
    }
  });
}

const SECRET_LABELS: Record<SecretKind, string> = {
  password: "saved password",
  totp: "saved authenticator key",
  "session-key": "session encryption key",
};

const setAsideService = (service: string) => service + SET_ASIDE_SERVICE_SUFFIX;

/** Writes then reads back, so a store that silently drops a write is caught before anything is deleted. */
async function putVerified(ctx: Context, service: string, account: string, value: string): Promise<void> {
  await ctx.deps.backend.setPassword(service, account, value);
  if (await ctx.deps.backend.getPassword(service, account) !== value) throw new Error("the credential store did not keep the copy");
}

async function deleteVerified(ctx: Context, service: string, account: string): Promise<void> {
  await ctx.deps.backend.deletePassword(service, account);
  if (await ctx.deps.backend.getPassword(service, account) !== null) throw new Error("the credential store did not delete it");
}

export const secretKind: ItemKind<"secret"> = {
  group: "sign-in",
  async plan({ deps }, { keepKeychain, resetAuthenticator }) {
    if (keepKeychain) return { items: [], notes: ["Keeping the credential-store entries (--keep-keychain)."] };
    const notes: string[] = [];
    const candidates: { account: string; secretKind: SecretKind }[] = [];
    for (const { baseUrl, username } of accounts(deps)) {
      for (const prefix of ["password", "totp"] as const) {
        for (const account of credentialAccounts(prefix, baseUrl, username)) candidates.push({ account, secretKind: prefix });
      }
    }
    for (const account of sessionKeyAccounts(currentSessionRoot(deps))) candidates.push({ account, secretKind: "session-key" });

    const items: ItemOf<"secret">[] = [];
    const seen = new Set<string>();
    for (const { account, secretKind } of candidates) {
      if (seen.has(account)) continue;
      seen.add(account);
      if (await deps.backend.getPassword(CREDENTIAL_SERVICE, account) === null) continue;
      if (secretKind === "totp" && !resetAuthenticator) {
        if (notes.length === 0) notes.push("Keeping the saved authenticator key (add --reset-authenticator to set it aside too).");
        continue;
      }
      items.push({ kind: "secret", state: "set-aside", service: CREDENTIAL_SERVICE, account, secretKind });
    }
    return { items, notes };
  },
  label: (item) => SECRET_LABELS[item.secretKind],
  async setAside(item, ctx) {
    const value = await ctx.deps.backend.getPassword(item.service, item.account);
    if (value === null) return;
    await putVerified(ctx, setAsideService(item.service), item.account, value);
    await deleteVerified(ctx, item.service, item.account);
  },
  async restore(item, ctx): Promise<RestoreResult> {
    const { backend } = ctx.deps;
    const saved = await backend.getPassword(setAsideService(item.service), item.account);
    if (saved === null) {
      // Never moved, or restored by a run that stopped before recording it.
      if (await backend.getPassword(item.service, item.account) !== null) return { done: true };
      return { done: false, reason: "its set-aside copy is missing from the credential store" };
    }
    const current = await backend.getPassword(item.service, item.account);
    let kept: string | undefined;
    if (current !== null && current !== saved) {
      const backupService = item.service + BACKUP_SERVICE_SUFFIX;
      await putVerified(ctx, backupService, item.account, current);
      kept = `credential-store service ${backupService}`;
    }
    if (current !== saved) await putVerified(ctx, item.service, item.account, saved);
    await deleteVerified(ctx, setAsideService(item.service), item.account);
    return { done: true, kept };
  },
};
