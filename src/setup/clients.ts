/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * The AI apps setup can register the server in. The interactive wizard asks
 * about each one; `setup --prepare` registers every one it finds without
 * asking. Both walk the same list from detectMcpClients.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFileAtomicSync } from "../utils/atomic-write.js";
import { configureCodexConfig, getCodexConfigPath, inspectCodexConfig } from "./codex-config.js";
import {
  classifyRegistration,
  cliMcpClients,
  inspectCliMcpClient,
  isCliAvailable,
  registerCliMcpClient,
  serverCommand,
  type CommandRunner,
  type Registration,
} from "../utils/mcp-client-cli.js";

const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

const CLAUDE_DESKTOP_CONFIG = "claude_desktop_config.json";
const USER_DATA_LEFT_MARKER = ".user-data-left.";

function listDirs(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

function mtimeMs(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return -1;
  }
}

/**
 * Newer Windows builds of Claude Desktop (the Microsoft Store package) keep
 * their data outside the package, in %LOCALAPPDATA%\Claude-Data\<package>\,
 * and no longer read %APPDATA%\Claude. They leave a
 * `.user-data-left.<package>` file behind in %APPDATA%\Claude to say so.
 * Writing to the old folder there registers the server in a file the app
 * never reads, so Claude Code works and chats in the app do not.
 *
 * Returns the folder the app reads, or null when there is no Claude-Data
 * folder (an install that still uses %APPDATA%\Claude). With several package
 * folders, the one the marker names wins, then the one whose config the app
 * wrote most recently (it rewrites the file as preferences change).
 */
export function findRelocatedClaudeDataDir(
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const root = path.join(local, "Claude-Data");
  const packages = listDirs(root);
  if (packages.length === 0) return null;

  let markers: string[] = [];
  try {
    markers = fs.readdirSync(path.join(roaming, "Claude"))
      .filter((name) => name.startsWith(USER_DATA_LEFT_MARKER))
      .map((name) => name.slice(USER_DATA_LEFT_MARKER.length).toLowerCase());
  } catch {
    // No old folder at all is fine: the app may never have used it.
  }
  const marked = packages.find((name) => markers.includes(name.toLowerCase()));
  if (marked) return path.join(root, marked);

  const withConfig = packages
    .map((name) => ({ name, mtime: mtimeMs(path.join(root, name, CLAUDE_DESKTOP_CONFIG)) }))
    .filter((p) => p.mtime >= 0)
    .sort((a, b) => b.mtime - a.mtime);
  if (withConfig.length > 0) return path.join(root, withConfig[0].name);

  return packages.length === 1 ? path.join(root, packages[0]) : null;
}

export function getClaudeDesktopConfigPath(
  platform: NodeJS.Platform = os.platform(),
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Claude", CLAUDE_DESKTOP_CONFIG);
  }
  if (platform === "win32") {
    const relocated = findRelocatedClaudeDataDir(home, env);
    if (relocated) return path.join(relocated, CLAUDE_DESKTOP_CONFIG);
    const appdata = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appdata, "Claude", CLAUDE_DESKTOP_CONFIG);
  }
  if (platform === "linux") {
    return path.join(home, ".config", "Claude", CLAUDE_DESKTOP_CONFIG);
  }
  return null;
}

export function isChatGPTInstalled(): boolean {
  const platform = os.platform();
  if (platform === "darwin") {
    return (
      fs.existsSync("/Applications/ChatGPT.app") ||
      fs.existsSync(path.join(os.homedir(), "Applications", "ChatGPT.app"))
    );
  }
  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return fs.existsSync(path.join(localAppData, "Programs", "ChatGPT", "ChatGPT.exe"));
  }
  return false;
}

export function getCursorConfigPath(home: string = os.homedir()): string {
  return path.join(home, ".cursor", "mcp.json");
}

export function getAntigravityConfigPath(
  home: string = os.homedir(),
  existsSync: (file: string) => boolean = fs.existsSync,
): string {
  const currentDir = path.join(home, ".gemini", "config");
  if (existsSync(currentDir)) return path.join(currentDir, "mcp_config.json");
  return path.join(home, ".gemini", "antigravity", "mcp_config.json");
}

/**
 * A JSON value we can safely merge a server entry into. An array passes
 * `typeof x === "object"` but drops every added key when it is stringified
 * again, so it has to be rejected alongside `null`.
 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readMcpConfig(configPath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf-8"));
  } catch {
    return undefined;
  }
}

/** How the client's existing "brightspace" entry compares with ours. */
export function inspectMcpClient(configPath: string): Registration {
  const config = readMcpConfig(configPath);
  const servers = isJsonObject(config) ? config.mcpServers : undefined;
  return classifyRegistration(isJsonObject(servers) ? servers.brightspace : undefined);
}

export function configureMcpClient(configPath: string, warn: (line: string) => void = console.log): boolean {
  const dir = path.dirname(configPath);
  const parsed = fs.existsSync(configPath) ? readMcpConfig(configPath) : {};
  const backupConfig = (reason: string) => {
    const backupDir = fs.mkdtempSync(path.join(dir, ".brightspace-mcp-backup-"));
    const backupPath = path.join(backupDir, path.basename(configPath));
    fs.copyFileSync(configPath, backupPath);
    warn(yellow(`  Warning: existing config was ${reason}. Saved a copy at ${backupPath}.`));
  };
  let config: Record<string, unknown>;
  if (isJsonObject(parsed)) {
    config = parsed;
    if (Object.hasOwn(config, "mcpServers") && !isJsonObject(config.mcpServers)) {
      backupConfig("invalid: mcpServers was not a JSON object");
    }
  } else {
    backupConfig(parsed === undefined ? "invalid" : "not a JSON object");
    config = {};
  }

  const servers = isJsonObject(config.mcpServers) ? config.mcpServers : {};
  config.mcpServers = servers;
  const [command, ...args] = serverCommand();
  servers.brightspace = { command, args };
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  // This file holds every MCP server the user has configured, not just ours.
  // A plain write truncates it first, so a write that fails part way through
  // (a full disk, an I/O error) would leave the user with no MCP servers at
  // all. Staging and renaming leaves either the old file or the new one.
  // The existing permissions are carried over, since the rename would
  // otherwise replace them with the umask default.
  let mode: number | undefined;
  try {
    if (fs.existsSync(configPath)) mode = fs.statSync(configPath).mode & 0o777;
  } catch {
    // Unreadable metadata is not a reason to skip the write.
  }
  writeFileAtomicSync(
    configPath,
    JSON.stringify(config, null, 2) + "\n",
    mode === undefined ? {} : { mode },
  );
  return true;
}

// ── One list of apps for the wizard and for prepare ────────────────

export interface McpClientTarget {
  id: "claude-desktop" | "cursor" | "antigravity" | "codex" | "claude-code";
  name: string;
  /**
   * True when the app looks installed. Only Claude Desktop is listed without
   * being installed: the wizard has always offered it, so someone can set it
   * up before installing the app. Prepare registers detected apps only.
   */
  detected: boolean;
  /** The wizard's yes/no question for this app. */
  question: string;
  inspect(): Registration;
  write(replace: boolean): boolean;
}

export interface ClientDeps {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  existsSync: (p: string) => boolean;
  runCommand?: CommandRunner;
  /** Where configureMcpClient reports a config file it had to start over. */
  warn: (line: string) => void;
}

export function detectMcpClients(overrides: Partial<ClientDeps> = {}): McpClientTarget[] {
  const deps: ClientDeps = {
    platform: os.platform(),
    home: os.homedir(),
    env: process.env,
    existsSync: fs.existsSync,
    warn: console.log,
    ...overrides,
  };
  const targets: McpClientTarget[] = [];
  const addFile = (id: "claude-desktop" | "cursor" | "antigravity", name: string, configPath: string | null) => {
    if (!configPath) return;
    const detected = deps.existsSync(path.dirname(configPath));
    if (!detected && id !== "claude-desktop") return;
    targets.push({
      id, name, detected,
      question: id === "claude-desktop"
        ? "Would you like to automatically configure Claude Desktop? Highly recommended. (yes/no): "
        : `${name} detected. Would you like to configure it too? (yes/no): `,
      inspect: () => inspectMcpClient(configPath),
      write: () => configureMcpClient(configPath, deps.warn),
    });
  };

  addFile("claude-desktop", "Claude Desktop", getClaudeDesktopConfigPath(deps.platform, deps.home, deps.env));
  addFile("cursor", "Cursor", getCursorConfigPath(deps.home));
  addFile("antigravity", "Antigravity", getAntigravityConfigPath(deps.home, deps.existsSync));

  for (const client of cliMcpClients(deps.platform)) {
    const { id, displayName: name } = client;
    const target = {
      id, name, detected: true,
      question: `${name} detected. Configure it automatically? Highly recommended. (yes/no): `,
    };
    if (isCliAvailable(client, deps.runCommand)) {
      targets.push({
        ...target,
        inspect: () => inspectCliMcpClient(client, deps.runCommand),
        write: (replace) => registerCliMcpClient(client, { replace }, deps.runCommand),
      });
    } else if (id === "codex") {
      const configPath = getCodexConfigPath(deps.home, deps.env);
      if (!deps.existsSync(path.dirname(configPath))) continue;
      targets.push({
        ...target,
        inspect: () => inspectCodexConfig(configPath, deps.platform),
        write: () => configureCodexConfig(configPath, deps.platform),
      });
    }
  }
  return targets;
}

export type RegistrationOutcome =
  | { id: McpClientTarget["id"]; name: string; outcome: "added" | "current" | "replaced" }
  | { id: McpClientTarget["id"]; name: string; outcome: "shared_http"; url: string }
  | { id: McpClientTarget["id"]; name: string; outcome: "different_left"; current: string }
  | { id: McpClientTarget["id"]; name: string; outcome: "failed"; message: string };

/**
 * Register the server in every given app without asking. An entry that runs
 * something else, or connects to the shared server by URL, is left alone
 * unless `replace` is set, and a write that
 * fails (an agent's sandbox may block another app's settings folder) is
 * reported for that app instead of stopping the rest.
 */
export function registerAll(targets: McpClientTarget[], { replace }: { replace: boolean }): RegistrationOutcome[] {
  return targets.map((target): RegistrationOutcome => {
    const base = { id: target.id, name: target.name };
    try {
      const existing = target.inspect();
      if (existing.state === "current") return { ...base, outcome: "current" };
      if (existing.state === "shared_http" && !replace) return { ...base, outcome: "shared_http", url: existing.url };
      if (existing.state === "different" && !replace) {
        return { ...base, outcome: "different_left", current: existing.current };
      }
      const replacing = existing.state !== "missing";
      if (!target.write(replacing)) {
        return { ...base, outcome: "failed", message: `${target.name} did not accept the registration.` };
      }
      return { ...base, outcome: replacing ? "replaced" : "added" };
    } catch (error) {
      return { ...base, outcome: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  });
}
