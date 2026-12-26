import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CredentialBackend } from "../../src/auth/credential-store.js";
import { spawnRunner, type FreshUserDeps } from "../../src/fresh-user/context.js";
import { runFreshUser } from "../../src/fresh-user/cli.js";

/**
 * A temp home with fake `claude` and `codex` on a PATH that holds nothing
 * else, so no real client CLI, config or credential store is ever touched.
 *
 * The fakes are sh scripts that start Node only to write JSON. The tests call
 * them 230 times, mostly to ask something, and starting Node for each of those
 * took 20 seconds of processor time.
 */

const FAKE_CLI = `#!/bin/sh
printf '%s\\0' "$#" "$PWD" "\${0##*/}" "$@" >> "$FAKE_LOG"
[ "$1" = "--version" ] && { echo "0.0.0 (fake)"; exit 0; }
`;

const CLAUDE_EDIT = `
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const file = path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, ".claude.json");
let config = {};
try { config = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
const at = args.indexOf("--scope");
const scope = at >= 0 ? args[at + 1] : "local";
const [, sub, name, json] = args.filter((_, i) => at < 0 || (i !== at && i !== at + 1));
const servers = () => {
  if (scope === "user") return (config.mcpServers ??= {});
  config.projects ??= {};
  const project = (config.projects[process.cwd()] ??= {});
  return (project.mcpServers ??= {});
};
const save = () => fs.writeFileSync(file, JSON.stringify(config, null, 2));
if (sub === "remove") { const s = servers(); if (!(name in s)) process.exit(1); delete s[name]; save(); process.exit(0); }
if (sub === "add-json") { const s = servers(); if (name in s) process.exit(1); s[name] = JSON.parse(json); save(); process.exit(0); }
process.exit(2);
`;

// One file per entry, on one line.
const CODEX_ASK = `entry="$FAKE_CODEX_REGISTRY/$3.json"
case "$2" in
  get) [ -f "$entry" ] || exit 1; read -r json < "$entry"; printf '%s\\n' "$json"; exit 0 ;;
  remove) [ -z "$FAKE_CODEX_FAIL_REMOVE" ] && [ -f "$entry" ] || exit 1; /bin/rm "$entry"; exit 0 ;;
esac
`;

const CODEX_ADD = `
import fs from "node:fs";
const [, sub, name, ...rest] = process.argv.slice(2);
const file = process.env.FAKE_CODEX_REGISTRY + "/" + name + ".json";
if (sub !== "add") process.exit(2);
if (fs.existsSync(file)) process.exit(1);
let transport;
if (rest[0] === "--") {
  transport = { type: "stdio", command: rest[1], args: rest.slice(2), env: null, env_vars: [], cwd: null };
} else if (rest[0] === "--url") {
  const at = rest.indexOf("--bearer-token-env-var");
  transport = { type: "streamable_http", url: rest[1], bearer_token_env_var: at >= 0 ? rest[at + 1] : null, http_headers: null, env_http_headers: null, http_headers_helper: null };
} else process.exit(2);
fs.writeFileSync(file, JSON.stringify(codexEntry(name, transport)) + "\\n");
function codexEntry(name, transport) {
  return { name, enabled: true, disabled_reason: null, transport, enabled_tools: null, disabled_tools: null, startup_timeout_sec: null, tool_timeout_sec: null };
}
`;

export function codexStdioEntry(command: string, args: string[], extra: Record<string, unknown> = {}) {
  return {
    name: "brightspace",
    enabled: true,
    disabled_reason: null,
    transport: { type: "stdio", command, args, env: null, env_vars: [], cwd: null, ...extra },
    enabled_tools: null,
    disabled_tools: null,
    startup_timeout_sec: null,
    tool_timeout_sec: null,
  };
}

export class MemoryBackend implements CredentialBackend {
  readonly entries = new Map<string, string>();
  private key = (service: string, account: string) => `${service}\u0000${account}`;
  async getPassword(service: string, account: string) {
    return this.entries.get(this.key(service, account)) ?? null;
  }
  async setPassword(service: string, account: string, password: string) {
    this.entries.set(this.key(service, account), password);
  }
  async deletePassword(service: string, account: string) {
    this.entries.delete(this.key(service, account));
  }
  services(): string[] {
    return [...this.entries.keys()].map((k) => k.split("\u0000")[0]);
  }
  values(): string[] {
    return [...this.entries.values()];
  }
}

export interface Harness {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  backend: MemoryBackend;
  out: { line: string; stream: "out" | "err" }[];
  answers: string[];
  prompts: string[];
  deps: FreshUserDeps;
  run(...argv: string[]): Promise<number>;
  text(): string;
  calls(): { cmd: string; args: string[]; cwd: string }[];
  codexRegistry(): Record<string, unknown>;
  writeCodexRegistry(registry: Record<string, unknown>): void;
  claudeJson(): Record<string, any>;
  claudeJsonPath: string;
}

/**
 * The folder with the fake CLIs. They keep nothing themselves, so a test file makes it once:
 * macOS takes 0.1 seconds to check a new program before its first start.
 */
export function writeFakeClis(): string {
  const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fresh-user-clis-")));
  for (const [name, ask, write] of [["claude", "", CLAUDE_EDIT], ["codex", CODEX_ASK, CODEX_ADD]] as const) {
    const script = path.join(bin, `${name}.mjs`);
    fs.writeFileSync(script, write);
    fs.writeFileSync(path.join(bin, name), `${FAKE_CLI}${ask}exec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  return bin;
}

/** `bin` is the folder writeFakeClis made. Without it no client CLI is installed. */
export function createHarness(bin?: string): Harness {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fresh-user-")));
  const home = path.join(root, "home");
  const claudeDir = path.join(root, "claude-config");
  const codexRegistry = path.join(root, "codex-registry");
  for (const dir of [home, claudeDir, codexRegistry]) fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(root, "calls.log");
  fs.writeFileSync(logPath, "");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: bin ?? path.join(root, "no-clis"),
    CLAUDE_CONFIG_DIR: claudeDir,
    FAKE_CODEX_REGISTRY: codexRegistry,
    FAKE_LOG: logPath,
  };
  const backend = new MemoryBackend();
  const out: Harness["out"] = [];
  const answers: string[] = [];
  const prompts: string[] = [];
  const deps: FreshUserDeps = {
    home,
    env,
    platform: "linux",
    isTTY: { stdin: true, stdout: true },
    prompt: async (question) => {
      prompts.push(question);
      return answers.shift() ?? "";
    },
    print: (line, stream) => out.push({ line, stream }),
    backend,
    runCommand: (command, args, options) => spawnRunner(deps.env)(command, args, options),
    now: () => new Date("2026-12-02T10:00:00.000Z"),
  };
  const claudeJsonPath = path.join(claudeDir, ".claude.json");
  return {
    root,
    home,
    env,
    backend,
    out,
    answers,
    prompts,
    deps,
    run: (...argv) => runFreshUser(argv, deps),
    text: () => out.map((o) => o.line).join("\n"),
    calls: () => {
      const words = fs.readFileSync(logPath, "utf-8").split("\0").slice(0, -1);
      const calls: ReturnType<Harness["calls"]> = [];
      while (words.length) {
        const [count, cwd, cmd] = words.splice(0, 3);
        calls.push({ cmd, args: words.splice(0, Number(count)), cwd });
      }
      return calls;
    },
    codexRegistry: () => Object.fromEntries(fs.readdirSync(codexRegistry).map((file) => [path.parse(file).name, JSON.parse(fs.readFileSync(path.join(codexRegistry, file), "utf-8"))])),
    writeCodexRegistry: (registry) => {
      for (const file of fs.readdirSync(codexRegistry)) fs.rmSync(path.join(codexRegistry, file));
      for (const [name, entry] of Object.entries(registry)) fs.writeFileSync(path.join(codexRegistry, `${name}.json`), JSON.stringify(entry) + "\n");
    },
    claudeJson: () => JSON.parse(fs.readFileSync(claudeJsonPath, "utf-8")),
    claudeJsonPath,
  };
}

/** Every file under a folder with its bytes and mode, to prove a run changed nothing. */
export function treeState(dir: string): Record<string, string> {
  const state: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else state[path.relative(dir, full)] = `${fs.statSync(full).mode.toString(8)}:${fs.readFileSync(full, "base64")}`;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return state;
}
