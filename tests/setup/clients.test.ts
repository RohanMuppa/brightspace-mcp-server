import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { detectMcpClients, getClaudeDesktopConfigPath, registerAll } from "../../src/setup/clients.js";
import { serverCommand, type CommandRunner } from "../../src/utils/mcp-client-cli.js";

/**
 * The list of AI apps the wizard asks about and `setup --prepare` registers
 * without asking. Runs against a temporary home folder and a fake CLI runner,
 * so no real app is touched.
 */

let home: string;
const silent = () => {};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "clients-"));
  // Keep both clients in the temporary home even when the test runner sets CODEX_HOME.
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  // Claude Code's registration is read from here, never the real ~/.claude.json.
  vi.stubEnv("CODEX_HOME", undefined);
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** A machine with no CLI apps installed. */
const noCli: CommandRunner = () => ({ status: null, stdout: "" });

const detect = (runCommand = noCli) => detectMcpClients({ platform: "darwin", home, runCommand, warn: silent });
const desktopConfig = () => path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
const readServers = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8")).mcpServers;

describe("detectMcpClients", () => {
  it("always lists Claude Desktop, marked detected only when its folder exists", () => {
    const [before] = detect();
    expect(before).toMatchObject({ id: "claude-desktop", detected: false });

    fs.mkdirSync(path.dirname(desktopConfig()), { recursive: true });
    const [after] = detect();
    expect(after.detected).toBe(true);
  });

  it("lists Cursor and Antigravity only when their folders exist", () => {
    expect(detect().map((t) => t.id))
      .toEqual(["claude-desktop"]);
    fs.mkdirSync(path.join(home, ".cursor"));
    fs.mkdirSync(path.join(home, ".gemini", "antigravity"), { recursive: true });
    expect(detect().map((t) => t.id))
      .toEqual(["claude-desktop", "cursor", "antigravity"]);
  });

  it("registers Antigravity in the current global config and leaves the legacy file alone", () => {
    const current = path.join(home, ".gemini", "config", "mcp_config.json");
    const legacy = path.join(home, ".gemini", "antigravity", "mcp_config.json");
    fs.mkdirSync(path.dirname(current), { recursive: true });
    expect(detect().some((target) => target.id === "antigravity")).toBe(true);

    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, "{}");
    const target = detect().find((client) => client.id === "antigravity");
    expect(target?.write(false)).toBe(true);
    expect(readServers(current).brightspace).toBeDefined();
    expect(fs.readFileSync(legacy, "utf8")).toBe("{}");
  });

  it("backs up an unreadable config before replacing it", () => {
    const current = path.join(home, ".gemini", "config", "mcp_config.json");
    const configDir = path.dirname(current);
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(current, "{bad json");
    const target = detectMcpClients({ home, runCommand: noCli, warn: silent })
      .find((client) => client.id === "antigravity");

    expect(target?.write(false)).toBe(true);
    const backupDir = fs.readdirSync(configDir).find((name) => name.startsWith(".brightspace-mcp-backup-"));
    expect(backupDir).toBeDefined();
    expect(fs.readFileSync(path.join(configDir, backupDir!, "mcp_config.json"), "utf8")).toBe("{bad json");
    expect(readServers(current).brightspace).toBeDefined();
  });

  it("lists a CLI app only when its command runs", () => {
    const onlyClaude: CommandRunner = (command) => ({ status: command === "claude" ? 0 : null, stdout: "" });
    const ids = detect(onlyClaude).map((t) => t.id);
    expect(ids).toEqual(["claude-desktop", "claude-code"]);
  });
});

describe("getClaudeDesktopConfigPath on Windows", () => {
  const winEnv = () => ({ APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local") });
  const configPath = () => getClaudeDesktopConfigPath("win32", home, winEnv());
  const legacy = () => path.join(home, "Roaming", "Claude", "claude_desktop_config.json");
  const dataRoot = () => path.join(home, "Local", "Claude-Data");
  const pkg = (name: string, withConfig = true) => {
    const dir = path.join(dataRoot(), name);
    fs.mkdirSync(dir, { recursive: true });
    if (withConfig) fs.writeFileSync(path.join(dir, "claude_desktop_config.json"), "{}");
    return path.join(dir, "claude_desktop_config.json");
  };
  const marker = (name: string) => {
    fs.mkdirSync(path.join(home, "Roaming", "Claude"), { recursive: true });
    fs.writeFileSync(path.join(home, "Roaming", "Claude", `.user-data-left.${name}`), "");
  };
  const age = (file: string, secondsAgo: number) => {
    const t = new Date(Date.now() - secondsAgo * 1000);
    fs.utimesSync(file, t, t);
  };

  it("uses %APPDATA%\\Claude when there is no Claude-Data folder", () => {
    expect(configPath()).toBe(legacy());
  });

  it("uses the Claude-Data package folder the app moved its data to", () => {
    const relocated = pkg("claude_pzs8sxrjxfjjc");
    marker("claude_pzs8sxrjxfjjc");
    expect(configPath()).toBe(relocated);
  });

  it("prefers the package the marker names over a more recently written one", () => {
    const named = pkg("claude_aaa");
    const other = pkg("claude_bbb");
    age(named, 3600);
    age(other, 0);
    marker("claude_aaa");
    expect(configPath()).toBe(named);
  });

  it("without a marker, picks the package whose config was written last", () => {
    const older = pkg("claude_aaa");
    const newer = pkg("claude_bbb");
    age(older, 3600);
    age(newer, 0);
    expect(configPath()).toBe(newer);
  });

  it("uses a lone package folder that has no config yet", () => {
    const fresh = pkg("claude_pzs8sxrjxfjjc", false);
    expect(configPath()).toBe(fresh);
  });

  it("registers into the relocated config and keeps the app's own settings", () => {
    const relocated = pkg("claude_pzs8sxrjxfjjc");
    fs.writeFileSync(relocated, JSON.stringify({ preferences: { sidebarMode: "x" } }));
    marker("claude_pzs8sxrjxfjjc");

    const targets = detectMcpClients({ platform: "win32", home, env: winEnv(), runCommand: noCli, warn: silent })
      .filter((t) => t.id === "claude-desktop");
    expect(targets[0].detected).toBe(true);
    expect(registerAll(targets, { replace: false })[0].outcome).toBe("added");

    const written = JSON.parse(fs.readFileSync(relocated, "utf-8"));
    expect(written.preferences).toEqual({ sidebarMode: "x" });
    expect(written.mcpServers.brightspace).toBeDefined();
    expect(fs.existsSync(legacy())).toBe(false);
  });
});

describe("registerAll", () => {
  const desktop = () => {
    fs.mkdirSync(path.dirname(desktopConfig()), { recursive: true });
    return detect();
  };

  it("adds a missing entry, then reports it current", () => {
    expect(registerAll(desktop(), { replace: false })[0].outcome).toBe("added");
    const [command, ...args] = serverCommand();
    expect(readServers(desktopConfig()).brightspace).toEqual({ command, args });
    expect(registerAll(desktop(), { replace: false })[0].outcome).toBe("current");
  });

  it("leaves a different entry without replace, and replaces it with", () => {
    fs.mkdirSync(path.dirname(desktopConfig()), { recursive: true });
    fs.writeFileSync(desktopConfig(), JSON.stringify({ mcpServers: { brightspace: { command: "node", args: ["/old.js"] }, other: { command: "x" } } }));

    expect(registerAll(desktop(), { replace: false })[0]).toMatchObject({ outcome: "different_left", current: "node [1 argument hidden]" });
    expect(readServers(desktopConfig()).brightspace).toEqual({ command: "node", args: ["/old.js"] });

    expect(registerAll(desktop(), { replace: true })[0].outcome).toBe("replaced");
    expect(readServers(desktopConfig()).other).toEqual({ command: "x" });
  });

  it("keeps an entry that uses the shared server by URL, byte for byte, unless replace", () => {
    fs.mkdirSync(path.dirname(desktopConfig()), { recursive: true });
    const url = "http://127.0.0.1:18765/mcp";
    const original = JSON.stringify({ mcpServers: { brightspace: { url, headers: { Authorization: "Bearer secret" } } } });
    fs.writeFileSync(desktopConfig(), original);

    expect(registerAll(desktop(), { replace: false })[0]).toMatchObject({ outcome: "shared_http", url });
    expect(fs.readFileSync(desktopConfig(), "utf-8")).toBe(original);

    expect(registerAll(desktop(), { replace: true })[0].outcome).toBe("replaced");
    const [command, ...args] = serverCommand();
    expect(readServers(desktopConfig()).brightspace).toEqual({ command, args });
  });

  it("passes replace to a CLI app and reports its failure", () => {
    const calls: string[][] = [];
    const runner: CommandRunner = (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === "--version") return { status: command === "claude" ? 0 : null, stdout: "" };
      return { status: 1, stdout: "" };
    };
    const targets = detect(runner)
      .filter((t) => t.id === "claude-code");

    const [result] = registerAll(targets, { replace: false });

    expect(result).toMatchObject({ id: "claude-code", outcome: "failed" });
    expect(calls.some((c) => c.join(" ").startsWith("claude mcp add --scope user brightspace"))).toBe(true);
  });

  function codexConfig(text: string, custom = false, mode?: number) {
    const dir = path.join(home, custom ? "custom-codex" : ".codex");
    const configToml = path.join(dir, "config.toml");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(configToml, text, { mode });
    const env = custom ? { CODEX_HOME: dir } : {};
    const targets = detectMcpClients({ platform: "darwin", home, env, runCommand: noCli, warn: silent })
      .filter((t) => t.id === "codex");
    return { configToml, targets };
  }

  it("registers Codex in config.toml when the CLI is unavailable and ~/.codex exists", () => {
    const { configToml, targets } = codexConfig(
      '# user comment\n[mcp_servers.other]\ncommand = "npx"\nargs = ["-y", "other"]\n', false, 0o600,
    );
    expect(targets).toHaveLength(1);

    expect(registerAll(targets, { replace: false })[0]).toMatchObject({ id: "codex", outcome: "added" });
    const written = fs.readFileSync(configToml, "utf-8");
    expect(written).toContain("# user comment");
    expect(written).toContain("[mcp_servers.other]");
    expect(written).toContain("[mcp_servers.brightspace]");
    expect(written).toContain('command = "npx"');
    if (process.platform !== "win32") expect(fs.statSync(configToml).mode & 0o777).toBe(0o600);

    expect(registerAll(targets, { replace: false })[0]).toMatchObject({ id: "codex", outcome: "current" });
  });

  it("leaves a different Codex config.toml entry unless replace, and drops subtables on replace", () => {
    const { configToml, targets } = codexConfig([
      "[mcp_servers.brightspace]", 'command = "node"', 'args = ["/old/build/index.js"]', "",
      "[mcp_servers.brightspace.env]", 'TOKEN = "keep-private"', "",
      '[projects."/tmp/app"]', 'trust_level = "trusted"', "",
    ].join("\n"), true);

    expect(registerAll(targets, { replace: false })[0]).toMatchObject({
      id: "codex", outcome: "different_left", current: "node [1 argument hidden]",
    });

    expect(registerAll(targets, { replace: true })[0]).toMatchObject({ id: "codex", outcome: "replaced" });
    const updated = fs.readFileSync(configToml, "utf-8");
    expect(updated).not.toContain("/old/build/index.js");
    expect(updated).not.toContain("[mcp_servers.brightspace.env]");
    expect(updated).toContain('[projects."/tmp/app"]');
    expect(registerAll(targets, { replace: false })[0]).toMatchObject({ id: "codex", outcome: "current" });
  });

  it("preserves a shared-server Codex config.toml entry unless replace", () => {
    const original = [
      "[mcp_servers.brightspace]",
      'type = "streamable_http"',
      'url = "http://127.0.0.1:18765/mcp"',
      'bearer_token_env_var = "D2L_HTTP_TOKEN"',
      "",
    ].join("\n");
    const { configToml, targets } = codexConfig(original);

    expect(registerAll(targets, { replace: false })[0]).toMatchObject({
      id: "codex",
      outcome: "shared_http",
      url: "http://127.0.0.1:18765/mcp",
    });
    expect(fs.readFileSync(configToml, "utf-8")).toBe(original);
  });
});

