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
const SERVERS_KEY = "mcp_servers";
const UNREADABLE: Registration = { state: "different", current: "(an entry setup could not read)" };

export function getCodexConfigPath(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME?.trim() || path.join(home, ".codex");
  return path.join(codexHome, "config.toml");
}

/** Tracks what the scanner is inside of between lines: a multi-line string or an open array or inline table. */
interface ScanState {
  quote: '"""' | "'''" | null;
  depth: number;
}

function advance(line: string, state: ScanState): void {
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
    const ch = line[i];
    if (line.startsWith('"""', i)) {
      state.quote = '"""';
      i += 3;
    } else if (line.startsWith("'''", i)) {
      state.quote = "'''";
      i += 3;
    } else if (ch === '"') {
      i++;
      while (i < line.length && line[i] !== '"') i += line[i] === "\\" ? 2 : 1;
      i++;
    } else if (ch === "'") {
      i++;
      while (i < line.length && line[i] !== "'") i++;
      i++;
    } else if (ch === "#") {
      return;
    } else {
      if (ch === "[" || ch === "{") state.depth++;
      else if (ch === "]" || ch === "}") state.depth = Math.max(0, state.depth - 1);
      i++;
    }
  }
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

/** Reads `a.b."c d"` from the start of `text`. `rest` is what follows the key, such as `= "x"`. */
function parseDottedKey(text: string): { segments: string[]; rest: string } | null {
  const segments: string[] = [];
  let i = 0;
  for (;;) {
    while (i < text.length && /[ \t]/.test(text[i])) i++;
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let value = "";
      while (i < text.length && text[i] !== quote) {
        if (quote === '"' && text[i] === "\\" && i + 1 < text.length) i++;
        value += text[i];
        i++;
      }
      if (i >= text.length) return null;
      i++;
      segments.push(value);
    } else {
      const start = i;
      while (i < text.length && /[A-Za-z0-9_-]/.test(text[i])) i++;
      if (i === start) return null;
      segments.push(text.slice(start, i));
    }
    while (i < text.length && /[ \t]/.test(text[i])) i++;
    if (text[i] !== ".") return { segments, rest: text.slice(i) };
    i++;
  }
}

function parseTableHeader(rawLine: string): { segments: string[]; isArray: boolean } | null {
  const trimmed = stripTomlComment(rawLine).trim();
  const isArray = trimmed.startsWith("[[");
  const open = isArray ? 2 : 1;
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]".repeat(open))) return null;
  const parsed = parseDottedKey(trimmed.slice(open, trimmed.length - open));
  if (!parsed || parsed.rest.trim() !== "") return null;
  return { segments: parsed.segments, isArray };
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

/** The lines from one table header up to the next, or the lines before the first header. */
interface Chunk {
  table: string[];
  isArray: boolean;
  lines: string[];
  /** How many blank or comment-only lines end the chunk. They sit above the next header. */
  trail: number;
  /** Comment-stripped `key = value` statements, with multi-line values joined. */
  statements: string[];
}

interface Scan {
  chunks: Chunk[];
  eol: string;
  bom: string;
  /** A plain `[mcp_servers.brightspace]` table exists. */
  hasTable: boolean;
  /** Brightspace is declared another way (dotted keys, an inline table, an array of tables). */
  declaredElsewhere: boolean;
  /** `mcp_servers` itself is assigned a value, so no `[mcp_servers.*]` table can be added after it. */
  serversAssigned: boolean;
}

function isBrightspaceTable(table: string[]): boolean {
  return table[0] === SERVERS_KEY && table[1] === SERVER_NAME;
}

function scanCodexConfig(raw: string): Scan {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = bom ? raw.slice(1) : raw;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const state: ScanState = { quote: null, depth: 0 };
  const chunks: Chunk[] = [{ table: [], isArray: false, lines: [], trail: 0, statements: [] }];
  let chunk = chunks[0];
  let statement = "";

  for (const line of text.split(/\r?\n/)) {
    const atStatementStart = state.quote === null && state.depth === 0;
    if (atStatementStart) {
      const cleaned = stripTomlComment(line).trim();
      const header = cleaned.startsWith("[") ? parseTableHeader(line) : null;
      if (header) {
        chunk = { table: header.segments, isArray: header.isArray, lines: [line], trail: 0, statements: [] };
        chunks.push(chunk);
        advance(line, state);
        continue;
      }
      chunk.lines.push(line);
      if (cleaned === "") {
        chunk.trail++;
        continue;
      }
      chunk.trail = 0;
      statement = cleaned;
    } else {
      chunk.lines.push(line);
      chunk.trail = 0;
      statement += ` ${state.quote ? line : stripTomlComment(line).trim()}`;
    }
    advance(line, state);
    if (state.quote === null && state.depth === 0) chunk.statements.push(statement);
  }

  let hasTable = false;
  let declaredElsewhere = false;
  let serversAssigned = false;
  for (const { table, isArray, statements } of chunks) {
    if (isBrightspaceTable(table)) {
      if (isArray) declaredElsewhere = true;
      else if (table.length === 2) hasTable = true;
    }
    if (isArray && table[0] === SERVERS_KEY && table.length === 1) serversAssigned = true;
    for (const statement of statements) {
      const key = parseDottedKey(statement);
      if (!key) continue;
      const full = [...table, ...key.segments];
      if (full[0] !== SERVERS_KEY) continue;
      if (full.length === 1) {
        serversAssigned = true;
        if (/(^|[{,\s])["']?brightspace["']?\s*[=.]/.test(key.rest)) declaredElsewhere = true;
      } else if (full[1] === SERVER_NAME && !isBrightspaceTable(table)) {
        declaredElsewhere = true;
      }
    }
  }

  return { chunks, eol, bom, hasTable, declaredElsewhere, serversAssigned };
}

function readEntry(scan: Scan): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  const table = scan.chunks.find(
    (c) => !c.isArray && c.table.length === 2 && isBrightspaceTable(c.table),
  );
  for (const statement of table?.statements ?? []) {
    const key = parseDottedKey(statement);
    if (!key || key.segments.length !== 1 || !key.rest.startsWith("=")) continue;
    const name = key.segments[0];
    const value = key.rest.slice(1).trim();
    if (name === "enabled" && value === "false") {
      entry.enabled = false;
    } else if (name === "command" || name === "url" || name === "type") {
      const parsed = parseTomlString(value);
      if (parsed !== undefined) entry[name] = parsed;
    } else if (name === "args") {
      const parsed = parseTomlStringArray(value);
      if (parsed !== undefined) entry.args = parsed;
    }
  }
  return entry;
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

  const scan = scanCodexConfig(raw);
  if (scan.declaredElsewhere) return UNREADABLE;
  if (!scan.hasTable) return { state: "missing" };
  return classifyRegistration(readEntry(scan), platform);
}

/**
 * Where to write so a symlinked `config.toml` stays a link: the file the link
 * points at. A link that points nowhere is refused, because renaming over it
 * would replace the link.
 */
function writeTarget(configPath: string): string {
  let isLink = false;
  try {
    isLink = fs.lstatSync(configPath).isSymbolicLink();
  } catch {
    return configPath;
  }
  if (!isLink) return configPath;
  try {
    return fs.realpathSync(configPath);
  } catch {
    throw new Error(`${configPath} is a link to a file that does not exist. Fix the link, then run setup again.`);
  }
}

/**
 * Adds or replaces `[mcp_servers.brightspace]` in Codex's `config.toml` while
 * preserving all other sections, comments, and file permissions.
 *
 * **Why:** a second `[mcp_servers.brightspace]` next to dotted keys, an inline
 * table or `mcp_servers = {...}` makes the whole file invalid TOML, and Codex
 * then ignores every setting in it. Setup refuses those files instead and says
 * what to edit (interrogate review of #524, 2026-12-07).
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
  ];

  const target = writeTarget(configPath);
  let existing = "";
  let mode: number | undefined;
  try {
    if (fs.existsSync(target)) {
      mode = fs.statSync(target).mode & 0o777;
      existing = fs.readFileSync(target, "utf-8");
    }
  } catch {
    return false;
  }

  const scan = scanCodexConfig(existing);
  if (scan.declaredElsewhere || scan.serversAssigned) {
    throw new Error(
      `${configPath} sets mcp_servers with dotted keys or an inline table, which setup cannot edit safely. ` +
        `Rewrite it as a [mcp_servers.brightspace] table, or remove the brightspace entry, then run setup again.`,
    );
  }

  // Subtables such as [mcp_servers.brightspace.env] belong to the entry being
  // replaced. With no entry table they stay, and the new table joins them.
  const removed = scan.chunks.map(
    (c) => scan.hasTable && !c.isArray && isBrightspaceTable(c.table),
  );
  const kept: string[] = [];
  scan.chunks.forEach((c, i) => {
    if (!removed[i]) {
      kept.push(...c.lines);
    } else if (i + 1 < scan.chunks.length && !removed[i + 1]) {
      // Comments above the next table are that table's, not the removed one's.
      kept.push(...c.lines.slice(c.lines.length - c.trail));
    }
  });

  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }
  const lines = kept.length > 0 ? [...kept, "", ...block, ""] : [...block, ""];
  const updated = scan.bom + lines.join(scan.eol);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeFileAtomicSync(target, updated, mode === undefined ? {} : { mode });
  return true;
}
