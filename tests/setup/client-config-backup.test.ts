import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import { configureMcpClient } from "../../src/setup/clients.js";
import { serverCommand } from "../../src/utils/mcp-client-cli.js";

const hooks = vi.hoisted(() => ({ copies: [] as Array<[string, string]>, failCopy: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const copyFileSync = (from: string, to: string, mode?: number) => {
    hooks.copies.push([from, to]);
    if (hooks.failCopy) throw Object.assign(new Error("fixture backup failed"), { code: "EIO" });
    return real.copyFileSync(from, to, mode);
  };
  return { ...real, default: { ...real, copyFileSync }, copyFileSync };
});
// All files are synthetic and confined to this test's temporary directory.
// No app paths, CLI registration commands, school settings or credentials.
const fs = await vi.importActual<typeof import("node:fs")>("node:fs");

let directory: string;
let file: string;
const warn = vi.fn();
const [command, ...args] = serverCommand();
const entry = { command, args };
const preferences = { theme: "fixture", sidebar: "wide" };
const malformedReason = "invalid: mcpServers was not a JSON object";

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-client-config-"));
  file = path.join(directory, "fixture.json");
  hooks.copies.length = 0;
  hooks.failCopy = false;
  warn.mockClear();
});
afterEach(() => {
  hooks.failCopy = false;
  fs.rmSync(directory, { recursive: true, force: true });
});

function original(text: string) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  return Buffer.from(text);
}

function written(expected: unknown) {
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(expected);
  if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
}

function backupDirectories() {
  return fs.readdirSync(directory).filter(name => name.startsWith(".brightspace-mcp-backup-"));
}

function backup(expected: Buffer, reason: string) {
  const dirs = backupDirectories();
  expect(dirs).toHaveLength(1);
  const backupDir = path.join(directory, dirs[0]);
  const backupFile = path.join(backupDir, path.basename(file));
  expect(hooks.copies).toEqual([[file, backupFile]]);
  expect(fs.readFileSync(backupFile)).toEqual(expected);
  if (process.platform !== "win32") expect(fs.statSync(backupDir).mode & 0o777).toBe(0o700);
  expect(warn.mock.calls).toEqual([["\x1b[33m  Warning: existing config was " + reason + ". Saved a copy at " + backupFile + ".\x1b[0m"]]);
}

function noBackup() {
  expect(backupDirectories()).toEqual([]);
  expect(hooks.copies).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
}

function malformed(mcpServers: unknown) {
  const raw = original(JSON.stringify({ preferences, mcpServers }, null, 2) + "  \n");
  expect(configureMcpClient(file, warn)).toBe(true);
  written({ preferences, mcpServers: { brightspace: entry } });
  backup(raw, malformedReason);
}

describe("client JSON config backup before replacing a malformed server map", () => {
  it("backs up a malformed server array containing an entry before resetting it", () => {
    malformed([{ name: "fixture-other", command: "fixture-command" }]);
  });

  it("backs up an explicit null server map before resetting it", () => {
    malformed(null);
  });

  it("backs up a scalar server map before resetting it", () => {
    malformed("fixture-non-object");
  });

  it("leaves the original malformed server map unchanged when copying the backup fails", () => {
    const raw = original(JSON.stringify({ preferences, mcpServers: ["fixture-other"] }, null, 2) + "\n");
    hooks.failCopy = true;
    expect(() => configureMcpClient(file, warn)).toThrow("fixture backup failed");
    expect(fs.readFileSync(file)).toEqual(raw);
    expect(hooks.copies).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps creation of an absent config free of a backup", () => {
    expect(configureMcpClient(file, warn)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ mcpServers: { brightspace: entry } });
    noBackup();
  });

  it("keeps a missing server map free of a backup and preserves preferences", () => {
    original(JSON.stringify({ preferences }));
    expect(configureMcpClient(file, warn)).toBe(true);
    written({ preferences, mcpServers: { brightspace: entry } });
    noBackup();
  });

  it("keeps an empty valid server map free of a backup", () => {
    original(JSON.stringify({ preferences, mcpServers: {} }));
    expect(configureMcpClient(file, warn)).toBe(true);
    written({ preferences, mcpServers: { brightspace: entry } });
    noBackup();
  });

  it("keeps a valid server map and other entries without a backup", () => {
    const other = { command: "fixture-other", args: ["fixture-option"] };
    original(JSON.stringify({ preferences, mcpServers: { other } }));
    expect(configureMcpClient(file, warn)).toBe(true);
    written({ preferences, mcpServers: { other, brightspace: entry } });
    noBackup();
  });

  it("preserves the existing unreadable root backup and warning", () => {
    const raw = original("{fixture-invalid");
    expect(configureMcpClient(file, warn)).toBe(true);
    written({ mcpServers: { brightspace: entry } });
    backup(raw, "invalid");
  });

  it("preserves the existing non-object root backup and warning", () => {
    const raw = original('["fixture-root"]\n');
    expect(configureMcpClient(file, warn)).toBe(true);
    written({ mcpServers: { brightspace: entry } });
    backup(raw, "not a JSON object");
  });
});
