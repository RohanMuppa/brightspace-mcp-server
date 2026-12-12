import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configureCodexConfig, inspectCodexConfig } from "../../src/setup/codex-config.js";

const python = spawnSync("python3", ["-I", "-c", "import tomllib"], { stdio: "ignore" });
const hasTomlParser = python.status === 0;

/** The file still parses as TOML. Skipped where no Python 3.11+ is on PATH. */
function expectValidToml(file: string): void {
  if (!hasTomlParser) return;
  const result = spawnSync("python3", ["-I", "-c", "import tomllib,sys; tomllib.load(open(sys.argv[1],'rb'))", file], {
    encoding: "utf-8",
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("codex config.toml", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-config-"));
    file = path.join(dir, "config.toml");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("checks enabled on the server table, ignoring comments and other tables", () => {
    const url = "http://localhost:18765/mcp";
    const header = `[mcp_servers.brightspace]\nurl = "${url}"\n`;
    fs.writeFileSync(file, header + 'enabled = false # turned off\n');
    expect(inspectCodexConfig(file, "darwin")).toMatchObject({ state: "different", current: expect.stringMatching(/disabled/) });
    fs.writeFileSync(file, header + '# enabled = false\n[mcp_servers.other]\nenabled = false\n');
    expect(inspectCodexConfig(file, "darwin")).toEqual({ state: "shared_http", url });
  });

  describe("an entry written in a form setup cannot rewrite", () => {
    const forms: Record<string, string> = {
      "dotted keys under [mcp_servers]": [
        "[mcp_servers]",
        'brightspace.command = "npx"',
        'brightspace.args = ["-y", "brightspace-mcp-server@latest"]',
        'other.command = "foo"',
        "",
      ].join("\n"),
      "dotted keys at the top of the file": [
        'mcp_servers.brightspace.command = "node"',
        'mcp_servers.brightspace.args = ["/old.js"]',
        "",
      ].join("\n"),
      "an inline mcp_servers table": [
        'mcp_servers = { brightspace = { command = "node", args = ["/old.js"] }, other = { command = "foo" } }',
        "",
      ].join("\n"),
      "an inline entry under [mcp_servers]": [
        "[mcp_servers]",
        'brightspace = { command = "node", args = ["/old.js"] }',
        "",
      ].join("\n"),
      "a quoted key": ["[mcp_servers]", '"brightspace" = { command = "node" }', ""].join("\n"),
      "an array of tables": ["[[mcp_servers.brightspace]]", 'command = "node"', ""].join("\n"),
    };

    for (const [name, original] of Object.entries(forms)) {
      it(`sees ${name} and leaves the file untouched`, () => {
        fs.writeFileSync(file, original);

        expect(inspectCodexConfig(file, "darwin")).toEqual({
          state: "different",
          current: "(an entry setup could not read)",
        });
        expect(() => configureCodexConfig(file, "darwin")).toThrow(/cannot edit safely/);
        expect(fs.readFileSync(file, "utf-8")).toBe(original);
      });
    }

    it("refuses an inline mcp_servers table that has no brightspace entry, since a table cannot be added after it", () => {
      const original = 'mcp_servers = { other = { command = "foo" } }\n';
      fs.writeFileSync(file, original);

      expect(inspectCodexConfig(file, "darwin")).toEqual({ state: "missing" });
      expect(() => configureCodexConfig(file, "darwin")).toThrow(/cannot edit safely/);
      expect(fs.readFileSync(file, "utf-8")).toBe(original);
    });

    it("does not mistake another server's dotted keys for brightspace", () => {
      fs.writeFileSync(file, '[mcp_servers]\nother.command = "foo"\n\n[mcp_servers.x]\nbrightspace.y = 1\n');

      expect(inspectCodexConfig(file, "darwin")).toEqual({ state: "missing" });
      expect(configureCodexConfig(file, "darwin")).toBe(true);
      expectValidToml(file);
      expect(inspectCodexConfig(file, "darwin")).toEqual({ state: "current" });
    });

    it("writes beside another server declared with dotted keys at the top of the file", () => {
      fs.writeFileSync(file, 'mcp_servers.other.command = "foo"\n');

      expect(configureCodexConfig(file, "darwin")).toBe(true);
      expectValidToml(file);
      expect(inspectCodexConfig(file, "darwin")).toEqual({ state: "current" });
    });
  });

  describe("replacing [mcp_servers.brightspace]", () => {
    it("keeps comments that sit above the next table", () => {
      fs.writeFileSync(
        file,
        [
          'model = "gpt-5"',
          "",
          "[mcp_servers.brightspace]",
          'command = "node"',
          'args = ["/old/index.js"]',
          "",
          "[mcp_servers.brightspace.env]",
          'D2L_BASE_URL = "https://x.edu"',
          "",
          "# --- my other server, keep this comment ---",
          "[mcp_servers.other]",
          'command = "foo"',
          "",
        ].join("\n"),
      );

      expect(configureCodexConfig(file, "darwin")).toBe(true);

      const updated = fs.readFileSync(file, "utf-8");
      expect(updated).toContain('model = "gpt-5"');
      expect(updated).toContain("# --- my other server, keep this comment ---\n[mcp_servers.other]\ncommand = \"foo\"");
      expect(updated).not.toContain("/old/index.js");
      expect(updated).not.toContain("D2L_BASE_URL");
      expect(count(updated, "[mcp_servers.brightspace]")).toBe(1);
      expectValidToml(file);
      expect(inspectCodexConfig(file, "darwin")).toEqual({ state: "current" });
    });

    it("drops a comment that belongs to a removed subtable", () => {
      fs.writeFileSync(
        file,
        [
          "[mcp_servers.brightspace]",
          'command = "node"',
          "",
          "# secrets for brightspace",
          "[mcp_servers.brightspace.env]",
          'TOKEN = "x"',
          "",
        ].join("\n"),
      );

      expect(configureCodexConfig(file, "darwin")).toBe(true);
      const updated = fs.readFileSync(file, "utf-8");
      expect(updated).not.toContain("secrets for brightspace");
      expect(updated).not.toContain("TOKEN");
    });

    it("keeps a subtable when there is no entry table to replace", () => {
      fs.writeFileSync(file, '[mcp_servers.brightspace.env]\nD2L_BASE_URL = "https://x.edu"\n');

      expect(configureCodexConfig(file, "darwin")).toBe(true);
      const updated = fs.readFileSync(file, "utf-8");
      expect(updated).toContain('D2L_BASE_URL = "https://x.edu"');
      expect(count(updated, "[mcp_servers.brightspace]")).toBe(1);
      expectValidToml(file);
    });

    it("is not fooled by an array of arrays whose rows look like table headers", () => {
      fs.writeFileSync(
        file,
        ["[tool]", "matrix = [", '  ["a"],', '  ["b"]', "]", "", "[mcp_servers.brightspace]", 'command = "x"', ""].join("\n"),
      );

      expect(configureCodexConfig(file, "darwin")).toBe(true);
      const updated = fs.readFileSync(file, "utf-8");
      expect(updated).toContain('  ["b"]\n]');
      expect(updated).not.toContain('command = "x"');
      expectValidToml(file);
    });

    it("keeps Windows line endings and a byte order mark", () => {
      fs.writeFileSync(file, "﻿# c\r\n[mcp_servers.brightspace]\r\ncommand = \"node\"\r\n");

      expect(inspectCodexConfig(file, "darwin")).toMatchObject({ state: "different" });
      expect(configureCodexConfig(file, "darwin")).toBe(true);
      const updated = fs.readFileSync(file, "utf-8");
      expect(updated.startsWith("﻿# c\r\n")).toBe(true);
      expect(updated.replace(/\r\n/g, "")).not.toContain("\n");
      expect(inspectCodexConfig(file, "darwin")).toEqual({ state: "current" });
    });
  });

  describe("a symlinked config.toml", () => {
    const canLink = process.platform !== "win32";

    it.skipIf(!canLink)("writes through to the target and keeps the link and the target's mode", () => {
      const real = path.join(dir, "dotfiles", "codex.toml");
      fs.mkdirSync(path.dirname(real));
      fs.writeFileSync(real, "[x]\na = 1\n", { mode: 0o640 });
      fs.symlinkSync(real, file);

      expect(configureCodexConfig(file, "darwin")).toBe(true);

      expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(real, "utf-8")).toContain("[mcp_servers.brightspace]");
      expect(fs.readFileSync(real, "utf-8")).toContain("[x]\na = 1");
      expect(fs.statSync(real).mode & 0o777).toBe(0o640);
      expect(inspectCodexConfig(file, "darwin")).toEqual({ state: "current" });
      expect(fs.readdirSync(path.dirname(real))).toEqual(["codex.toml"]);
    });

    it.skipIf(!canLink)("refuses a link that points nowhere instead of replacing it", () => {
      fs.symlinkSync(path.join(dir, "missing.toml"), file);

      expect(() => configureCodexConfig(file, "darwin")).toThrow(/link to a file that does not exist/);
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    });
  });
});
