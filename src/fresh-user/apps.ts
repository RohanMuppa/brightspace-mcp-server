/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 *
 * The `brightspace` entry in every app setup registers the server in. Only
 * that one key is ever removed or put back; the rest of each app's settings
 * are never rewritten by hand.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAntigravityConfigPath, getClaudeDesktopConfigPath, getCursorConfigPath } from "../setup/clients.js";
import { writeFileAtomicSync } from "../utils/atomic-write.js";
import {
  cliInstalled,
  isJsonObject,
  keepEntryBackup,
  sameValue,
  type FreshUserDeps,
  type ItemKind,
  type RestoreResult,
} from "./context.js";
import type { ClaudeCodeScope, CodexTransport, ItemOf, JsonApp } from "./manifest.js";

const NAME = "brightspace";

// ── Claude Desktop, Cursor, Antigravity: a JSON file edited by key ──

const JSON_APPS: { app: JsonApp; name: string; file(deps: FreshUserDeps): string | null }[] = [
  { app: "claude-desktop", name: "Claude Desktop", file: (d) => getClaudeDesktopConfigPath(d.platform, d.home, d.env) },
  { app: "cursor", name: "Cursor", file: (d) => getCursorConfigPath(d.home) },
  { app: "antigravity", name: "Antigravity", file: (d) => getAntigravityConfigPath(d.home) },
];

const appName = (app: JsonApp) => JSON_APPS.find((a) => a.app === app)!.name;

type JsonRead =
  | { state: "missing" }
  | { state: "invalid" }
  | { state: "ok"; config: Record<string, unknown>; servers: Record<string, unknown> | undefined; mode: number };

function readMcpJson(file: string): JsonRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    throw error;
  }
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return { state: "invalid" };
  }
  if (!isJsonObject(config)) return { state: "invalid" };
  if (config.mcpServers !== undefined && !isJsonObject(config.mcpServers)) return { state: "invalid" };
  return { state: "ok", config, servers: config.mcpServers as Record<string, unknown> | undefined, mode: fs.statSync(file).mode & 0o777 };
}

function writeMcpJson(file: string, config: Record<string, unknown>, mode: number | undefined): void {
  writeFileAtomicSync(file, JSON.stringify(config, null, 2) + "\n", mode === undefined ? {} : { mode });
}

export const jsonEntryKind: ItemKind<"json-entry"> = {
  group: "apps",
  async plan({ deps }) {
    const items: ItemOf<"json-entry">[] = [];
    const notes: string[] = [];
    for (const { app, name, file: locate } of JSON_APPS) {
      const file = locate(deps);
      if (!file) continue;
      const read = readMcpJson(file);
      if (read.state === "invalid") notes.push(`Leaving ${name} alone: ${file} is not valid JSON.`);
      if (read.state !== "ok" || read.servers?.[NAME] === undefined) continue;
      items.push({ kind: "json-entry", state: "set-aside", app, file, entry: read.servers[NAME] });
    }
    return { items, notes };
  },
  label: (item) => `${appName(item.app)} entry`,
  async setAside(item) {
    const read = readMcpJson(item.file);
    if (read.state === "invalid") throw new Error(`${item.file} is no longer valid JSON; left untouched`);
    if (read.state !== "ok" || read.servers?.[NAME] === undefined) return;
    delete read.servers[NAME];
    writeMcpJson(item.file, read.config, read.mode);
  },
  async restore(item, ctx): Promise<RestoreResult> {
    const read = readMcpJson(item.file);
    if (read.state === "invalid") return { done: false, reason: `${item.file} is not valid JSON; left untouched` };
    if (read.state === "missing") {
      fs.mkdirSync(path.dirname(item.file), { recursive: true });
      writeMcpJson(item.file, { mcpServers: { [NAME]: item.entry } }, undefined);
      return { done: true };
    }
    const servers = read.servers ?? {};
    const current = servers[NAME];
    if (sameValue(current, item.entry)) return { done: true };
    const kept = current === undefined ? undefined : keepEntryBackup(ctx, `${item.app}-${NAME}`, current);
    servers[NAME] = item.entry;
    read.config.mcpServers = servers;
    writeMcpJson(item.file, read.config, read.mode);
    return { done: true, kept };
  },
};

// ── Codex: only through its CLI, from the home folder ──

type CodexRead = { state: "missing" } | { state: "present"; raw: Record<string, unknown> };

function readCodex(deps: FreshUserDeps): CodexRead {
  const result = deps.runCommand("codex", ["mcp", "get", NAME, "--json"], { cwd: deps.home });
  if (result.status !== 0) return { state: "missing" };
  const raw: unknown = JSON.parse(result.stdout);
  if (!isJsonObject(raw)) throw new Error("codex mcp get printed something other than an entry");
  return { state: "present", raw };
}

const isEmpty = (value: unknown) =>
  value === undefined || value === null || (Array.isArray(value) && value.length === 0) || (isJsonObject(value) && Object.keys(value).length === 0);

/**
 * The entry as `codex mcp add` can write it again, or why it can't. Codex
 * keeps settings the CLI has no flag for (env, cwd, headers, tool lists,
 * timeouts, disabled); removing such an entry would lose them, so it stays.
 */
export function codexTransport(raw: Record<string, unknown>): { transport: CodexTransport } | { reason: string } {
  const unrestorable = { reason: "it has settings `codex mcp add` cannot put back (env, cwd, headers, tool lists, timeouts or disabled)" };
  if (raw.enabled !== true) return unrestorable;
  for (const key of ["disabled_reason", "enabled_tools", "disabled_tools", "startup_timeout_sec", "tool_timeout_sec"]) {
    if (raw[key] !== undefined && raw[key] !== null) return unrestorable;
  }
  const t = raw.transport;
  if (!isJsonObject(t)) return { reason: "its transport could not be read" };
  if (t.type === "stdio") {
    if (typeof t.command !== "string" || !Array.isArray(t.args) || !t.args.every((a) => typeof a === "string")) {
      return { reason: "its command could not be read" };
    }
    if (!["env", "env_vars", "cwd"].every((key) => isEmpty(t[key]))) return unrestorable;
    return { transport: { type: "stdio", command: t.command, args: t.args as string[] } };
  }
  if (t.type === "streamable_http") {
    if (typeof t.url !== "string") return { reason: "its URL could not be read" };
    if (!["http_headers", "env_http_headers", "http_headers_helper"].every((key) => isEmpty(t[key]))) return unrestorable;
    const bearer = t.bearer_token_env_var;
    if (bearer !== undefined && bearer !== null && typeof bearer !== "string") return unrestorable;
    return { transport: { type: "streamable_http", url: t.url, bearerTokenEnvVar: bearer ?? null } };
  }
  return { reason: `Codex transport ${JSON.stringify(t.type)} is not one the CLI can add back` };
}

function codexAddArgs(transport: CodexTransport): string[] {
  return transport.type === "stdio"
    ? ["mcp", "add", NAME, "--", transport.command, ...transport.args]
    : ["mcp", "add", NAME, "--url", transport.url, ...(transport.bearerTokenEnvVar ? ["--bearer-token-env-var", transport.bearerTokenEnvVar] : [])];
}

function codexConfigMentionsUs(deps: FreshUserDeps): boolean {
  const file = path.join(deps.env.CODEX_HOME || path.join(deps.home, ".codex"), "config.toml");
  try {
    return /^\s*\[mcp_servers\.(brightspace|"brightspace")\]/m.test(fs.readFileSync(file, "utf-8"));
  } catch {
    return false;
  }
}

export const codexEntryKind: ItemKind<"codex-entry"> = {
  group: "apps",
  async plan({ deps }) {
    if (!cliInstalled(deps, "codex")) {
      const notes = codexConfigMentionsUs(deps) ? ["Leaving Codex alone: its entry exists but the codex command is not installed."] : [];
      return { items: [], notes };
    }
    const read = readCodex(deps);
    if (read.state === "missing") return { items: [], notes: [] };
    const parsed = codexTransport(read.raw);
    if ("reason" in parsed) return { items: [], notes: [`Leaving the Codex entry registered: ${parsed.reason}.`] };
    return { items: [{ kind: "codex-entry", state: "set-aside", transport: parsed.transport }], notes: [] };
  },
  label: () => "Codex entry",
  async setAside(_item, { deps }) {
    if (readCodex(deps).state === "missing") return;
    deps.runCommand("codex", ["mcp", "remove", NAME], { cwd: deps.home });
    if (readCodex(deps).state !== "missing") throw new Error("codex mcp remove did not remove it");
  },
  async restore(item, ctx): Promise<RestoreResult> {
    const { deps } = ctx;
    if (!cliInstalled(deps, "codex")) return { done: false, reason: "the codex command is not installed" };
    const current = readCodex(deps);
    let kept: string | undefined;
    if (current.state === "present") {
      const parsed = codexTransport(current.raw);
      if ("transport" in parsed && sameValue(parsed.transport, item.transport)) return { done: true };
      kept = keepEntryBackup(ctx, `codex-${NAME}`, current.raw);
      deps.runCommand("codex", ["mcp", "remove", NAME], { cwd: deps.home });
    }
    deps.runCommand("codex", codexAddArgs(item.transport), { cwd: deps.home });
    const after = readCodex(deps);
    if (after.state === "missing") return { done: false, reason: "codex mcp add did not add it back" };
    const readBack = after.state === "present" ? codexTransport(after.raw) : null;
    if (!readBack || !("transport" in readBack) || !sameValue(readBack.transport, item.transport)) {
      return { done: false, reason: "codex mcp add saved a different entry than the one set aside" };
    }
    return { done: true, kept };
  },
};

// ── Claude Code: removed and added only through its CLI ──

function claudeJsonPath(deps: FreshUserDeps): string {
  return path.join(deps.env.CLAUDE_CONFIG_DIR || deps.home, ".claude.json");
}

/** Read only. Claude Code owns this file and rewrites it while it runs. */
function readClaudeJson(deps: FreshUserDeps): { state: "missing" } | { state: "invalid" } | { state: "ok"; config: Record<string, unknown> } {
  const read = readMcpJson(claudeJsonPath(deps));
  return read.state === "ok" ? { state: "ok", config: read.config } : read;
}

function claudeEntryAt(config: Record<string, unknown>, at: ClaudeCodeScope): unknown {
  if (at.scope === "user") return isJsonObject(config.mcpServers) ? config.mcpServers[NAME] : undefined;
  const projects = config.projects;
  const project = isJsonObject(projects) ? projects[at.projectDir] : undefined;
  return isJsonObject(project) && isJsonObject(project.mcpServers) ? project.mcpServers[NAME] : undefined;
}

function currentClaudeEntry(deps: FreshUserDeps, at: ClaudeCodeScope): unknown {
  const read = readClaudeJson(deps);
  return read.state === "ok" ? claudeEntryAt(read.config, at) : undefined;
}

const PURE_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/** Restoring means passing the entry on a command line, which must never carry a secret. */
function holdsLiteralSecret(entry: unknown): boolean {
  if (!isJsonObject(entry)) return false;
  return [entry.env, entry.headers].some((map) =>
    map !== undefined && (!isJsonObject(map) || Object.values(map).some((v) => typeof v !== "string" || !PURE_REFERENCE.test(v))));
}

function scopeLabel(at: ClaudeCodeScope): string {
  return at.scope === "user" ? "user scope" : `local scope, ${at.projectDir}`;
}

function scopeOf(item: ItemOf<"claude-code-entry">): ClaudeCodeScope {
  return item.scope === "user" ? { scope: "user" } : { scope: "local", projectDir: item.projectDir };
}

function claudeCwd(deps: FreshUserDeps, at: ClaudeCodeScope): string {
  return at.scope === "user" ? deps.home : at.projectDir;
}

function removeClaudeEntry(deps: FreshUserDeps, at: ClaudeCodeScope): void {
  deps.runCommand("claude", ["mcp", "remove", "--scope", at.scope, NAME], { cwd: claudeCwd(deps, at) });
}

export const claudeCodeEntryKind: ItemKind<"claude-code-entry"> = {
  group: "apps",
  async plan({ deps }) {
    const read = readClaudeJson(deps);
    if (read.state === "invalid") return { items: [], notes: [`Leaving Claude Code alone: ${claudeJsonPath(deps)} is not valid JSON.`] };
    if (read.state === "missing") return { items: [], notes: [] };
    const scopes: ClaudeCodeScope[] = [{ scope: "user" }];
    if (isJsonObject(read.config.projects)) {
      for (const projectDir of Object.keys(read.config.projects)) scopes.push({ scope: "local", projectDir });
    }
    const found = scopes.flatMap((at) => {
      const entry = claudeEntryAt(read.config, at);
      return entry === undefined ? [] : [{ at, entry }];
    });
    if (found.length === 0) return { items: [], notes: [] };
    if (!cliInstalled(deps, "claude")) {
      return { items: [], notes: ["Leaving Claude Code alone: it has an entry but the claude command is not installed."] };
    }
    const items: ItemOf<"claude-code-entry">[] = [];
    const notes: string[] = [];
    for (const { at, entry } of found) {
      if (holdsLiteralSecret(entry)) {
        notes.push(`Leaving the Claude Code entry (${scopeLabel(at)}) registered: its env or headers hold a value, not a \${VAR} reference.`);
      } else if (at.scope === "local" && !fs.existsSync(at.projectDir)) {
        notes.push(`Leaving the Claude Code entry (${scopeLabel(at)}) registered: that folder no longer exists.`);
      } else {
        items.push({ kind: "claude-code-entry", state: "set-aside", entry, ...at });
      }
    }
    return { items, notes };
  },
  label: (item) => `Claude Code entry (${scopeLabel(scopeOf(item))})`,
  async setAside(item, { deps }) {
    const at = scopeOf(item);
    if (currentClaudeEntry(deps, at) === undefined) return;
    removeClaudeEntry(deps, at);
    if (currentClaudeEntry(deps, at) !== undefined) throw new Error("claude mcp remove did not remove it");
  },
  async restore(item, ctx): Promise<RestoreResult> {
    const { deps } = ctx;
    const at = scopeOf(item);
    if (at.scope === "local" && !fs.existsSync(at.projectDir)) return { done: false, reason: `${at.projectDir} no longer exists` };
    if (readClaudeJson(deps).state === "invalid") return { done: false, reason: `${claudeJsonPath(deps)} is not valid JSON` };
    if (!cliInstalled(deps, "claude")) return { done: false, reason: "the claude command is not installed" };
    const current = currentClaudeEntry(deps, at);
    if (sameValue(current, item.entry)) return { done: true };
    let kept: string | undefined;
    if (current !== undefined) {
      const suffix = at.scope === "user" ? "user" : `local-${createHash("sha256").update(at.projectDir).digest("hex").slice(0, 8)}`;
      kept = keepEntryBackup(ctx, `claude-code-${suffix}-${NAME}`, current);
      removeClaudeEntry(deps, at);
    }
    deps.runCommand("claude", ["mcp", "add-json", "--scope", at.scope, NAME, JSON.stringify(item.entry)], { cwd: claudeCwd(deps, at) });
    const added = currentClaudeEntry(deps, at);
    if (added === undefined) return { done: false, reason: "claude mcp add-json did not add it back" };
    if (!sameValue(added, item.entry)) return { done: false, reason: "claude mcp add-json saved a different entry than the one set aside" };
    return { done: true, kept };
  },
};
