import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CredentialBackend } from "../../src/auth/credential-store.js";
import { spawnRunner, type FreshUserDeps } from "../../src/fresh-user/context.js";
import { runFreshUser } from "../../src/fresh-user/cli.js";

/**
 * A temp home with fake `claude` and `codex` on a PATH that holds nothing
 * else, so no real client CLI, config or credential store is ever touched.
 */

const FAKE_CLAUDE = `
import fs from "node:fs";
import path from "node:path";
const log = (args) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: "claude", args, cwd: process.cwd() }) + "\\n");
const args = process.argv.slice(2);
log(args);
if (args[0] === "--version") { console.log("0.0.0 (fake)"); process.exit(0); }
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

const FAKE_CODEX = `
import fs from "node:fs";
const log = (args) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: "codex", args, cwd: process.cwd() }) + "\\n");
const args = process.argv.slice(2);
log(args);
if (args[0] === "--version") { console.log("codex-cli 0.0.0 (fake)"); process.exit(0); }
const file = process.env.FAKE_CODEX_REGISTRY;
let registry = {};
try { registry = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
const save = () => fs.writeFileSync(file, JSON.stringify(registry, null, 2));
const [, sub, name, ...rest] = args;
if (sub === "get") { if (!registry[name]) process.exit(1); console.log(JSON.stringify(registry[name])); process.exit(0); }
if (sub === "remove") {
  if (process.env.FAKE_CODEX_FAIL_REMOVE) process.exit(1);
  if (!registry[name]) process.exit(1);
  delete registry[name]; save(); process.exit(0);
}
if (sub === "add") {
  if (registry[name]) process.exit(1);
  let transport;
  if (rest[0] === "--") {
    transport = { type: "stdio", command: rest[1], args: rest.slice(2), env: null, env_vars: [], cwd: null };
  } else if (rest[0] === "--url") {
    const at = rest.indexOf("--bearer-token-env-var");
    transport = { type: "streamable_http", url: rest[1], bearer_token_env_var: at >= 0 ? rest[at + 1] : null, http_headers: null, env_http_headers: null, http_headers_helper: null };
  } else process.exit(2);
  registry[name] = codexEntry(name, transport); save(); process.exit(0);
}
process.exit(2);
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

export function createHarness({ withClis = true }: { withClis?: boolean } = {}): Harness {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fresh-user-")));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const claudeDir = path.join(root, "claude-config");
  for (const dir of [home, bin, claudeDir]) fs.mkdirSync(dir, { recursive: true });
  const codexRegistryPath = path.join(root, "codex-registry.json");
  const logPath = path.join(root, "calls.log");
  fs.writeFileSync(logPath, "");
  if (withClis) {
    for (const [name, source] of [["claude", FAKE_CLAUDE], ["codex", FAKE_CODEX]] as const) {
      const script = path.join(root, `fake-${name}.mjs`);
      fs.writeFileSync(script, source);
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    }
  }
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: bin,
    CLAUDE_CONFIG_DIR: claudeDir,
    FAKE_CODEX_REGISTRY: codexRegistryPath,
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
    calls: () => fs.readFileSync(logPath, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    codexRegistry: () => (fs.existsSync(codexRegistryPath) ? JSON.parse(fs.readFileSync(codexRegistryPath, "utf-8")) : {}),
    writeCodexRegistry: (registry) => fs.writeFileSync(codexRegistryPath, JSON.stringify(registry, null, 2)),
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
