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

/** Only double-quoted TOML strings treat a backslash as an escape. */
function closingQuote(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length && text[i] !== quote) {
    i += quote === '"' && text[i] === "\\" ? 2 : 1;
  }
  return i;
}

function advance(line: string, state: ScanState): void {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (state.quote) {
      if (state.quote === '"""' && ch === "\\") i++;
      else if (line.startsWith(state.quote, i)) {
        state.quote = null;
        i += 2;
      }
    } else if (ch === '"' || ch === "'") {
      if (line.startsWith(ch.repeat(3), i)) {
        state.quote = ch === '"' ? '"""' : "'''";
        i += 2;
      } else {
        i = closingQuote(line, i);
      }
    } else if (ch === "#") return;
    else if (ch === "[" || ch === "{") state.depth++;
    else if (ch === "]" || ch === "}") state.depth = Math.max(0, state.depth - 1);
  }
}

function stripTomlComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "#") return line.slice(0, i);
    if (line[i] === '"' || line[i] === "'") i = closingQuote(line, i);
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
      const end = closingQuote(text, i);
      if (end >= text.length) return null;
      const value = text.slice(i + 1, end);
      segments.push(ch === '"' ? value.replace(/\\([\s\S])/g, "$1") : value);
      i = end + 1;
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

function parseTableHeader(trimmed: string): { segments: string[]; isArray: boolean } | null {
  const isArray = trimmed.startsWith("[[");
  const open = isArray ? 2 : 1;
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]".repeat(open))) return null;
  const parsed = parseDottedKey(trimmed.slice(open, trimmed.length - open));
  if (!parsed || parsed.rest.trim() !== "") return null;
  return { segments: parsed.segments, isArray };
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r" };

function parseTomlString(s: string): string | undefined {
  if (s.length < 2 || s[0] !== s.at(-1)) return undefined;
  if (s[0] === "'") return s.slice(1, -1);
  if (s[0] === '"') return s.slice(1, -1).replace(/\\(["\\ntr])/g, (_, ch: string) => ESCAPES[ch] ?? ch);
  return undefined;
}

function parseTomlStringArray(s: string): string[] | undefined {
  if (!s.startsWith("[") || !s.endsWith("]")) return undefined;
  const items: string[] = [];
  for (let i = 1; i < s.length - 1; i++) {
    if (/[\s,]/.test(s[i])) continue;
    if (s[i] !== '"' && s[i] !== "'") return undefined;
    const end = closingQuote(s, i);
    if (end >= s.length - 1) return undefined;
    const item = parseTomlString(s.slice(i, end + 1));
    if (item === undefined) return undefined;
    items.push(item);
    i = end;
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
  /** The first plain `[mcp_servers.brightspace]` table, if any. */
  entryTable?: Chunk;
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
    const cleaned = state.quote ? line : stripTomlComment(line).trim();
    const header = atStatementStart ? parseTableHeader(cleaned) : null;
    if (header) {
      chunk = { table: header.segments, isArray: header.isArray, lines: [], trail: 0, statements: [] };
      chunks.push(chunk);
    }
    chunk.lines.push(line);
    if (atStatementStart && !cleaned) {
      chunk.trail++;
      continue;
    }
    chunk.trail = 0;
    advance(line, state);
    if (header) continue;
    statement = atStatementStart ? cleaned : `${statement} ${cleaned}`;
    if (state.quote === null && state.depth === 0) chunk.statements.push(statement);
  }

  let entryTable: Chunk | undefined;
  let declaredElsewhere = false;
  let serversAssigned = false;
  for (const section of chunks) {
    const { table, isArray, statements } = section;
    if (isBrightspaceTable(table)) {
      if (isArray) declaredElsewhere = true;
      else if (table.length === 2) entryTable ??= section;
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

  return { chunks, eol, bom, entryTable, declaredElsewhere, serversAssigned };
}

function readEntry(table: Chunk): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  for (const statement of table.statements) {
    const key = parseDottedKey(statement);
    if (!key || key.segments.length !== 1 || !key.rest.startsWith("=")) continue;
    const name = key.segments[0];
    const value = key.rest.slice(1).trim();
    if (name === "enabled" && value === "false") {
      entry.enabled = false;
    } else if (name === "command" || name === "url" || name === "type" || name === "args") {
      const parsed = name === "args" ? parseTomlStringArray(value) : parseTomlString(value);
      if (parsed !== undefined) entry[name] = parsed;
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
  if (!scan.entryTable) return { state: "missing" };
  return classifyRegistration(readEntry(scan.entryTable), platform);
}

/**
 * Where to write so a symlinked `config.toml` stays a link: the file the link
 * points at. A link that points nowhere is refused, because renaming over it
 * would replace the link.
 */
function writeTarget(configPath: string): string {
  try {
    if (!fs.lstatSync(configPath).isSymbolicLink()) return configPath;
  } catch {
    return configPath;
  }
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
    (c) => !!scan.entryTable && !c.isArray && isBrightspaceTable(c.table),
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

