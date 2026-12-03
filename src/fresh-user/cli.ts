/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 *
 * `brightspace-mcp-server fresh-user`: set aside exactly what a new user
 * would not have, so a maintainer can walk the new-user install again, then
 * put it all back with --restore.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import { createInterface } from "node:readline/promises";
import { nativeCredentialBackend } from "../auth/credential-store.js";
import { claudeCodeEntryKind, codexEntryKind, jsonEntryKind } from "./apps.js";
import {
  brightspaceDir,
  createBackupDirFactory,
  PREFIX,
  snapshotDir as snapshotDirOf,
  spawnRunner,
  type Context,
  type FreshUserDeps,
  type ItemKind,
} from "./context.js";
import { liveSessionUse, notAHuman } from "./guards.js";
import { readManifest, writeManifest, type Item, type Manifest } from "./manifest.js";
import { currentSessionRoot, pathKind, secretKind } from "./sign-in-state.js";

/** Execution order: app entries, then credentials, then the files they were found through. */
const KINDS: { [K in Item["kind"]]: ItemKind<K> } = {
  "json-entry": jsonEntryKind,
  "codex-entry": codexEntryKind,
  "claude-code-entry": claudeCodeEntryKind,
  secret: secretKind,
  path: pathKind,
};

function kindOf<I extends Item>(item: I): ItemKind<I["kind"]> {
  return KINDS[item.kind] as unknown as ItemKind<I["kind"]>;
}

const COMMAND = "brightspace-mcp-server fresh-user";
const RESTORE_COMMAND = `${COMMAND} --restore`;

const USAGE = [
  `Usage: ${COMMAND} [--sign-in-only] [--keep-keychain | --reset-authenticator] [--dry-run] [--yes-i-am-human]`,
  `       ${COMMAND} --restore [--dry-run] [--yes-i-am-human]`,
  `       ${COMMAND} --status`,
  "Sets aside your Brightspace MCP settings, sign-in and app registrations so you can try the new-user install, then --restore puts them back.",
  "  --sign-in-only    keep the app registrations; set aside only the settings, session and saved credentials",
  "  --keep-keychain   leave the saved password and session key in the credential store",
  "  --reset-authenticator  also set aside the saved authenticator key (kept by default)",
  "  --dry-run         print what would happen and change nothing",
  "  --yes-i-am-human  skip typing the confirmation word (every other check still applies)",
  "  --status          show what is set aside",
];

const NOT_COVERED = [
  "A retest does not cover Microsoft's side: your account's sign-in methods and settings there are not reset.",
  "Your phone's authenticator enrollment stays as it is.",
  "An approval push still pending on your phone can hold back a new prompt for up to about 5 minutes.",
];

type Parsed =
  | { mode: "help" }
  | { mode: "status" }
  | { mode: "reset"; signInOnly: boolean; keepKeychain: boolean; resetAuthenticator: boolean; dryRun: boolean; yes: boolean }
  | { mode: "restore"; dryRun: boolean; yes: boolean }
  | { mode: "usage-error"; message: string };

const FLAGS = ["--sign-in-only", "--keep-keychain", "--reset-authenticator", "--dry-run", "--yes-i-am-human", "--restore", "--status", "--help", "-h"];

export function parseArgs(argv: string[]): Parsed {
  const unknown = argv.find((arg) => !FLAGS.includes(arg));
  if (unknown !== undefined) return { mode: "usage-error", message: `Unknown option: ${unknown}` };
  const has = (flag: string) => argv.includes(flag);
  if (has("--help") || has("-h")) return { mode: "help" };
  if (has("--status")) return argv.length === 1 ? { mode: "status" } : { mode: "usage-error", message: "--status takes no other options" };
  const dryRun = has("--dry-run");
  const yes = has("--yes-i-am-human");
  if (has("--restore")) {
    if (has("--sign-in-only") || has("--keep-keychain") || has("--reset-authenticator")) return { mode: "usage-error", message: "--restore puts back everything that was set aside; it takes only --dry-run and --yes-i-am-human" };
    return { mode: "restore", dryRun, yes };
  }
  if (has("--keep-keychain") && has("--reset-authenticator")) {
    return { mode: "usage-error", message: "--keep-keychain keeps the authenticator key, so it cannot go with --reset-authenticator" };
  }
  return { mode: "reset", signInOnly: has("--sign-in-only"), keepKeychain: has("--keep-keychain"), resetAuthenticator: has("--reset-authenticator"), dryRun, yes };
}

export async function runFreshUser(argv: string[], deps: FreshUserDeps): Promise<number> {
  const say = (line: string) => deps.print(PREFIX + line, "out");
  const fail = (line: string) => deps.print(PREFIX + line, "err");
  const snapshotDir = snapshotDirOf(deps.home);
  const parsed = parseArgs(argv);

  try {
    switch (parsed.mode) {
      case "help":
        USAGE.forEach(say);
        return 0;
      case "usage-error":
        fail(parsed.message);
        USAGE.forEach(fail);
        return 2;
      case "status":
        return status(readManifest(snapshotDir), say);
      case "reset":
        return await reset(parsed, deps, snapshotDir, say, fail);
      case "restore":
        return await restore(parsed, deps, snapshotDir, say, fail);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    if (readManifestQuietly(snapshotDir)) fail(`Some things may still be set aside. Run \`${RESTORE_COMMAND}\` to put them back.`);
    return 1;
  }
}

function readManifestQuietly(snapshotDir: string): Manifest | null {
  try {
    return readManifest(snapshotDir);
  } catch {
    return null;
  }
}

function status(manifest: Manifest | null, say: (line: string) => void): number {
  if (!manifest) {
    say("Nothing is set aside.");
  } else {
    const pending = manifest.items.filter((item) => item.state === "set-aside");
    const scope = manifest.mode === "sign-in-only" ? "sign-in only" : "settings, sign-in and app registrations";
    say(`Set aside on ${manifest.createdAt} (${scope}${manifest.keepKeychain ? ", credential store kept" : ""}).`);
    const groups: [string, Item["kind"][]][] = [
      ["App entries", ["json-entry", "codex-entry", "claude-code-entry"]],
      ["Files", ["path"]],
      ["Credential-store items", ["secret"]],
    ];
    for (const [title, kinds] of groups) {
      const items = pending.filter((item) => kinds.includes(item.kind));
      if (items.length > 0) say(`${title} (${items.length}): ${items.map((item) => kindOf(item).label(item)).join(", ")}.`);
    }
    const restored = manifest.items.length - pending.length;
    if (restored > 0) say(`${restored} already put back.`);
    say(`Run \`${RESTORE_COMMAND}\` to put it back.`);
  }
  NOT_COVERED.forEach(say);
  return 0;
}

async function confirm(deps: FreshUserDeps, word: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  const answer = await deps.prompt(`${PREFIX}Type ${word} to continue: `);
  return answer.trim() === word;
}

async function reset(
  options: Extract<Parsed, { mode: "reset" }>,
  deps: FreshUserDeps,
  snapshotDir: string,
  say: (line: string) => void,
  fail: (line: string) => void,
): Promise<number> {
  if (!options.dryRun) {
    const refusal = notAHuman(deps, "fresh-user");
    if (refusal) {
      fail(refusal);
      return 2;
    }
  }
  const existing = readManifest(snapshotDir);
  if (existing) {
    fail(`Something is already set aside (since ${existing.createdAt}). Run \`${RESTORE_COMMAND}\` first.`);
    return 2;
  }
  const live = await liveSessionUse(currentSessionRoot(deps));
  if (live) {
    fail(`Not now: ${live}. Quit your AI apps (a shared server stops by itself after 10 minutes idle) or finish the sign-in, then run this again.`);
    return 2;
  }

  const planCtx = { deps, snapshotDir };
  const items: Item[] = [];
  for (const kind of Object.values(KINDS) as ItemKind<Item["kind"]>[]) {
    if (options.signInOnly && kind.group === "apps") continue;
    const plan = await kind.plan(planCtx, { keepKeychain: options.keepKeychain, resetAuthenticator: options.resetAuthenticator });
    plan.notes.forEach(say);
    items.push(...plan.items);
  }
  if (items.length === 0) {
    say("Nothing to set aside: this computer already looks like a new user's.");
    return 0;
  }
  for (const item of items) say(`Will set aside: ${kindOf(item).label(item)}.`);
  if (options.dryRun) {
    say("Dry run: nothing was changed.");
    return 0;
  }
  if (!await confirm(deps, "reset", options.yes)) {
    fail("Nothing was changed.");
    return 2;
  }

  createSnapshotDir(deps.home, snapshotDir);
  const manifest: Manifest = {
    version: 1,
    createdAt: deps.now().toISOString(),
    mode: options.signInOnly ? "sign-in-only" : "full",
    keepKeychain: options.keepKeychain,
    items: [],
  };
  writeManifest(snapshotDir, manifest);
  const ctx: Context = { deps, snapshotDir, manifest, backupDir: createBackupDirFactory(deps.home, deps.now) };
  let failures = 0;
  for (const item of items) {
    // Recorded before it moves: a run that stops mid-step still lists it, and restore converges either way.
    manifest.items.push(item);
    writeManifest(snapshotDir, manifest);
    const label = kindOf(item).label(item);
    try {
      await kindOf(item).setAside(item, ctx);
      say(`Set aside: ${label}.`);
    } catch (error) {
      failures++;
      fail(`Could not set aside ${label}: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }
  if (failures > 0) {
    fail(`${failures} item(s) could not be set aside. Run \`${RESTORE_COMMAND}\` to put everything back.`);
    return 1;
  }
  say(`Done. Your setup is set aside in ${snapshotDir}. Try the new-user install now; run \`${RESTORE_COMMAND}\` when you are finished.`);
  NOT_COVERED.forEach(say);
  return 0;
}

function createSnapshotDir(home: string, snapshotDir: string): void {
  fs.mkdirSync(brightspaceDir(home), { recursive: true, mode: 0o700 });
  fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(snapshotDir, 0o700);
}

async function restore(
  options: Extract<Parsed, { mode: "restore" }>,
  deps: FreshUserDeps,
  snapshotDir: string,
  say: (line: string) => void,
  fail: (line: string) => void,
): Promise<number> {
  const manifest = readManifest(snapshotDir);
  if (!manifest) {
    say("Nothing to restore.");
    return 0;
  }
  if (!options.dryRun) {
    const refusal = notAHuman(deps, "fresh-user --restore");
    if (refusal) {
      fail(refusal);
      return 2;
    }
  }
  const roots = new Set([currentSessionRoot(deps)]);
  for (const item of manifest.items) if (item.kind === "path" && item.role === "session") roots.add(item.original);
  for (const root of roots) {
    const live = await liveSessionUse(root);
    if (live) {
      fail(`Not now: ${live}. Quit your AI apps (a shared server stops by itself after 10 minutes idle) or finish the sign-in, then run this again.`);
      return 2;
    }
  }

  const pending = manifest.items.filter((item) => item.state === "set-aside");
  for (const item of pending) say(`Will put back: ${kindOf(item).label(item)}.`);
  if (options.dryRun) {
    say("Dry run: nothing was changed.");
    return 0;
  }
  if (!await confirm(deps, "restore", options.yes)) {
    fail("Nothing was changed.");
    return 2;
  }

  const ctx: Context = { deps, snapshotDir, manifest, backupDir: createBackupDirFactory(deps.home, deps.now) };
  let left = 0;
  for (const item of pending) {
    const label = kindOf(item).label(item);
    try {
      const result = await kindOf(item).restore(item, ctx);
      if (!result.done) {
        left++;
        fail(`Could not put back ${label}: ${result.reason}.`);
        continue;
      }
      item.state = "restored";
      writeManifest(snapshotDir, manifest);
      say(`Put back: ${label}.`);
      if (result.kept) say(`Kept the one the retest made at ${result.kept}.`);
    } catch (error) {
      left++;
      fail(`Could not put back ${label}: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }
  if (left > 0) {
    fail(`${left} item(s) are still set aside in ${snapshotDir}. Fix what is named above, then run \`${RESTORE_COMMAND}\` again.`);
    return 1;
  }
  fs.rmSync(snapshotDir, { recursive: true, force: true });
  say("Everything is back the way it was.");
  return 0;
}

export async function main(argv: string[]): Promise<void> {
  const deps: FreshUserDeps = {
    home: os.homedir(),
    env: process.env,
    platform: process.platform,
    isTTY: { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true },
    async prompt(question) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    print: (line, stream) => (stream === "err" ? process.stderr : process.stdout).write(line + "\n"),
    backend: nativeCredentialBackend,
    runCommand: spawnRunner(process.env),
    now: () => new Date(),
  };
  process.exitCode = await runFreshUser(argv, deps);
}
