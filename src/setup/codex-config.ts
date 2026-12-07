/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * Direct `config.toml` inspection and registration for Codex Desktop/CLI when
 * the `codex` command is not on PATH.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicSync } from "../utils/atomic-write.js";
import { classifyRegistration, serverCommand, type Registration } from "../utils/mcp-client-cli.js";

const SERVER_NAME = "brightspace";

export function getCodexConfigPath(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME?.trim() || path.join(home, ".codex");
  return path.join(codexHome, "config.toml");
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTableHeader(rawLine: string): string[] | null {
  const trimmed = stripTomlComment(rawLine).trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]") || trimmed.startsWith("[[")) {
    return null;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return null;

  const segments: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i])) i++;
    if (i >= inner.length) break;

    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let value = "";
      while (i < inner.length && inner[i] !== quote) {
        if (quote === '"' && inner[i] === "\\" && i + 1 < inner.length) {
          i++;
          value += inner[i];
        } else {
          value += inner[i];
        }
        i++;
      }
      if (i >= inner.length) return null;
      i++;
      segments.push(value);
    } else {
      const start = i;
      while (i < inner.length && /[A-Za-z0-9_-]/.test(inner[i])) i++;
      if (i === start) return null;
      segments.push(inner.slice(start, i));
    }

    while (i < inner.length && /\s/.test(inner[i])) i++;
    if (i < inner.length) {
      if (inner[i] !== ".") return null;
      i++;
    }
  }
  return segments;
}

function unescapeTomlBasic(raw: string): string {
  return raw.replace(/\\(["\\ntr])/g, (_, ch: string) => {
    switch (ch) {
      case "n": return "\n";
      case "t": return "\t";
      case "r": return "\r";
      default: return ch;
    }
  });
}

function parseTomlString(raw: string): string | undefined {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return unescapeTomlBasic(s.slice(1, -1));
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  return undefined;
}

function parseTomlStringArray(raw: string): string[] | undefined {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return undefined;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];

  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    const quote = inner[i];
    if (quote !== '"' && quote !== "'") return undefined;
    i++;
    const start = i;
    while (i < inner.length) {
      if (quote === '"' && inner[i] === "\\") {
        i += 2;
        continue;
      }
      if (inner[i] === quote) break;
      i++;
    }
    if (i >= inner.length) return undefined;
    const rawItem = inner.slice(start, i);
    items.push(quote === '"' ? unescapeTomlBasic(rawItem) : rawItem);
    i++;
  }
  return items;
}

function isBrightspaceHeader(segments: string[] | null): "exact" | "subtable" | "none" {
  if (!segments || segments.length < 2) return "none";
  if (segments[0] !== "mcp_servers" || segments[1] !== SERVER_NAME) return "none";
  return segments.length === 2 ? "exact" : "subtable";
}

function isInlineBrightspaceLine(rawLine: string): boolean {
  const trimmed = stripTomlComment(rawLine).trim();
  return /^(?:brightspace|"brightspace"|'brightspace')\s*=/.test(trimmed);
}

function updateMultilineState(line: string, state: { quote: '"""' | "'''" | null }): void {
  let i = 0;
  while (i < line.length) {
    if (state.quote) {
      if (state.quote === '"""' && line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith(state.quote, i)) {
        state.quote = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (line.startsWith('"""', i)) {
      state.quote = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.quote = "'''";
      i += 3;
      continue;
    }
    if (line[i] === "#") break;
    i++;
  }
}

/**
 * Inspects `[mcp_servers.brightspace]` in Codex's `config.toml` and classifies
 * it using the same rules as `codex mcp get`.
 */
export function inspectCodexConfig(
  configPath: string,
  platform: NodeJS.Platform = process.platform,
): Registration {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf-8");
  } catch {
    return { state: "missing" };
  }

  const lines = raw.split(/\r?\n/);
  const mlState: { quote: '"""' | "'''" | null } = { quote: null };
  let currentTable: string[] | null = null;
  let foundExact = false;
  let foundInline = false;
  const entryLines: string[] = [];

  for (const line of lines) {
    if (mlState.quote === null) {
      const header = parseTableHeader(line);
      if (header) {
        currentTable = header;
        if (isBrightspaceHeader(header) === "exact") {
          foundExact = true;
        }
        continue;
      }
      if (currentTable && currentTable.length === 1 && currentTable[0] === "mcp_servers" && isInlineBrightspaceLine(line)) {
        foundInline = true;
      } else if (isBrightspaceHeader(currentTable) === "exact") {
        const cleaned = stripTomlComment(line).trim();
        if (cleaned) entryLines.push(cleaned);
      }
    }
    updateMultilineState(line, mlState);
  }

  if (!foundExact) {
    return foundInline
      ? { state: "different", current: "(an entry setup could not read)" }
      : { state: "missing" };
  }

  // Join multi-line array values before parsing key = value pairs.
  const statements: string[] = [];
  let pending = "";
  let bracketDepth = 0;
  for (const line of entryLines) {
    pending = pending ? `${pending} ${line}` : line;
    for (const ch of line) {
      if (ch === "[") bracketDepth++;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    }
    if (bracketDepth === 0) {
      statements.push(pending);
      pending = "";
    }
  }
  if (pending) statements.push(pending);

  const entry: Record<string, unknown> = {};
  for (const stmt of statements) {
    const eq = stmt.indexOf("=");
    if (eq === -1) continue;
    const key = stmt.slice(0, eq).trim();
    const val = stmt.slice(eq + 1).trim();
    if (key === "command" || key === "url" || key === "type") {
      const parsed = parseTomlString(val);
      if (parsed !== undefined) entry[key] = parsed;
    } else if (key === "args") {
      const parsed = parseTomlStringArray(val);
      if (parsed !== undefined) entry[key] = parsed;
    }
  }

  return classifyRegistration(entry, platform);
}

/**
 * Adds or replaces `[mcp_servers.brightspace]` in Codex's `config.toml` while
 * preserving all other sections, comments, and file permissions.
 */
export function configureCodexConfig(
  configPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const [command, ...args] = serverCommand(platform);
  const block = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${JSON.stringify(command)}`,
    `args = ${JSON.stringify(args)}`,
  ].join("\n");

  let existing = "";
  let mode: number | undefined;
  try {
    if (fs.existsSync(configPath)) {
      mode = fs.statSync(configPath).mode & 0o777;
      existing = fs.readFileSync(configPath, "utf-8");
    }
  } catch {
    return false;
  }

  const lines = existing ? existing.split(/\r?\n/) : [];
  const kept: string[] = [];
  const mlState: { quote: '"""' | "'''" | null } = { quote: null };
  let currentTable: string[] | null = null;
  let skipping = false;

  for (const line of lines) {
    if (mlState.quote === null) {
      const header = parseTableHeader(line);
      if (header) {
        currentTable = header;
        skipping = isBrightspaceHeader(header) !== "none";
        if (skipping) continue;
      } else if (skipping) {
        continue;
      } else if (currentTable && currentTable.length === 1 && currentTable[0] === "mcp_servers" && isInlineBrightspaceLine(line)) {
        continue;
      }
    } else if (skipping) {
      updateMultilineState(line, mlState);
      continue;
    }
    kept.push(line);
    updateMultilineState(line, mlState);
  }

  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }
  const updated = kept.length > 0 ? `${kept.join("\n")}\n\n${block}\n` : `${block}\n`;

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileAtomicSync(configPath, updated, mode === undefined ? {} : { mode });
  return true;
}
