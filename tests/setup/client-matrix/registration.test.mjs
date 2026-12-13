import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const claudeDesktop = { name: "Claude Desktop", file: "Library/Application Support/Claude/claude_desktop_config.json" };
const codexDesktop = { name: "Codex Desktop", file: ".codex/config.toml" };
const clients = [
  { name: "Claude Code", cli: "claude", file: ".claude.json" },
  { name: "Codex CLI", cli: "codex", file: codexDesktop.file },
  claudeDesktop,
  codexDesktop,
];

const prepareScript = fileURLToPath(new URL("prepare.mjs", import.meta.url));
const latest = ["npx", "-y", "brightspace-mcp-server@latest"];
const sharedUrl = "http://127.0.0.1:18765/mcp";
const saved = {
  baseUrl: "https://school.invalid", username: "Student", headless: false, rememberMfa: true, includeCourses: [42],
};
const notes = { command: "node", args: ["notes.mjs"], env: { FORMAT: "markdown" } };
const stdioToml = 'command = "npx"\nargs = ["-y", "brightspace-mcp-server@latest"]';
const stale = {
  json: { command: "node", args: ["old-server.js", "--profile", "synthetic-private"] },
  toml: 'command = "node"\nargs = ["old-server.js", "--profile", "synthetic-private"]',
};
const shared = {
  json: { type: "http", url: sharedUrl + "?key=synthetic-private", headers: { Authorization: "Bearer synthetic-private" } },
  toml: 'url = "' + sharedUrl + '?key=synthetic-private"\nbearer_token_env_var = "D2L_HTTP_TOKEN"',
};

function fixture(t, { name, cli, file }) {
  const home = mkdtempSync(join(tmpdir(), "prepare-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, CODEX_HOME: join(home, ".codex"),
    PATH: home, TMPDIR: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1", D2L_NO_UPDATE_CHECK: "1", D2L_NOTIFY: "0",
  };
  const settingsPath = join(home, ".brightspace-mcp/config.json");
  const codex = file === codexDesktop.file;
  const path = join(home, file);
  mkdirSync(dirname(path), { recursive: true });
  if (cli) {
    const executable = process.env[cli.toUpperCase() + "_TEST_BIN"];
    assert.ok(executable, "Run with the client-matrix/run.sh sandbox");
    symlinkSync(executable, join(home, cli));
  }

  function run(command, args) {
    const result = spawnSync(command, args, {
      cwd: home, encoding: "utf8", timeout: 15000, killSignal: "SIGKILL", env,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result;
  }

  function prepare(outcome, ...flags) {
    const { stdout, stderr } = run(process.execPath, [prepareScript, ...flags]);
    assert.doesNotMatch(stdout + stderr, /synthetic-private/);
    const prepared = JSON.parse(stdout);
    const label = codex ? "Codex Desktop and CLI" : name;
    const changed = outcome === "added" || outcome === "replaced";
    if (changed || outcome === "current") checkLatest(stderr);
    assert.deepEqual(prepared.apps.map(app => [app.name, app.outcome]), [[label, outcome]], stderr);
    assert.equal(prepared.state, "ready_for_sign_in");
    assert.equal(prepared.next.needsHuman, true);
    assert.match(prepared.next.command, /setup --url https:\/\/school.invalid --sign-in/);
    assert.match(stderr, /Ready for sign-in.*terminal/s);
    assert.deepEqual(prepared.restart, changed ? [label] : []);
    const step = prepared.steps.find(step => step.id === "app");
    assert.equal(step.blocking, false);
    assert.equal(step.ok, outcome !== "different_left" && outcome !== "failed");
    if (outcome === "different_left") assert.match(step.line, /--replace/);
    if (outcome === "failed") assert.match(step.line, /could not register/);
    const config = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.equal(config.baseUrl, "https://school.invalid");
    assert.equal(config.password, undefined);
    const scope = cli === "claude" ? ["--scope", "user"] : [];
    const writes = prepared.commands.filter(args => ["add", "remove"].includes(args[2]));
    const expected = [];
    if (cli && outcome === "replaced") expected.push([cli, "mcp", "remove", ...scope, "brightspace"]);
    if (cli && (changed || outcome === "failed")) {
      expected.push([cli, "mcp", "add", ...scope, "brightspace", "--", ...latest]);
    }
    assert.deepEqual(writes, expected, stderr);
    return { app: prepared.apps[0], stderr };
  }

  function codexEntry(server) {
    // The CLI can validate Desktop's TOML without being on PATH during setup.
    const { stdout } = run(process.env.CODEX_TEST_BIN, ["mcp", "get", server, "--json"]);
    return JSON.parse(stdout);
  }

  const read = () => readFileSync(path, "utf8");
  function seed(entry) {
    mkdirSync(dirname(settingsPath));
    writeFileSync(settingsPath, JSON.stringify(saved));
    const json = {
      theme: "light",
      mcpServers: { notes, brightspace: entry?.json },
    };
    const toml = [
      'model = "gpt-5"',
      ...(entry ? ["", "[mcp_servers.brightspace]", entry.toml] : []),
      "", "[mcp_servers.notes]", 'command = "node"', 'args = ["notes.mjs"]',
      "[mcp_servers.notes.env]", 'FORMAT = "markdown"', "",
    ].join("\n");
    writeFileSync(path, codex ? toml : JSON.stringify(json));
    return read();
  }

  function checkUnrelated() {
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), { ...saved, telemetryInstallation: "existing" });
    if (codex) {
      assert.match(read(), /^model = "gpt-5"$/m);
      const { command, args, env } = codexEntry("notes").transport;
      assert.deepEqual({ command, args, env }, notes);
    } else {
      const { theme, mcpServers } = JSON.parse(read());
      assert.equal(theme, "light");
      assert.deepEqual(mcpServers.notes, notes);
    }
  }

  function checkLatest(stderr) {
    assert.doesNotMatch(read(), /synthetic-private|D2L_HTTP_TOKEN/);
    if (codex) {
      const { enabled, transport } = codexEntry("brightspace");
      assert.equal(enabled, true, "Codex must be able to start Brightspace.\n" + stderr);
      assert.deepEqual([transport.command, ...transport.args], latest);
    } else {
      const { command, args } = JSON.parse(read()).mcpServers.brightspace;
      assert.deepEqual([command, ...args], latest);
    }
  }
  return { path, prepare, codexEntry, read, seed, checkUnrelated };
}

for (const client of clients) {
  test(client.name + " registers from a fresh home and recognizes the entry on retry", t => {
    const { prepare } = fixture(t, client);
    prepare("added");
    prepare("current");
  });

  test(client.name + " adds Brightspace alongside another server and keeps user preferences", t => {
    const { seed, prepare, checkUnrelated } = fixture(t, client);
    seed();
    prepare("added");
    checkUnrelated();
  });

  for (const [kind, entry, outcome] of [
    ["stale command", stale, "different_left"],
    ["shared HTTP", shared, "shared_http"],
  ]) {
    test(client.name + " keeps a " + kind + " entry unless --replace is given", t => {
      const { seed, prepare, read, checkUnrelated } = fixture(t, client);
      const before = seed(entry);
      const { app } = prepare(outcome);
      if (outcome === "shared_http") assert.equal(app.url, sharedUrl);
      else assert.match(app.current, /arguments hidden/);
      assert.equal(read(), before);
      prepare("replaced", "--replace");
      prepare("current", "--replace");
      checkUnrelated();
    });
  }

  test(client.name + " reports an unwritable config without blocking sign-in", t => {
    const { path, prepare } = fixture(t, client);
    mkdirSync(path);
    writeFileSync(join(path, "sentinel"), "unchanged");
    assert.ok(prepare("failed").app.message);
    assert.equal(readFileSync(join(path, "sentinel"), "utf8"), "unchanged");
  });

  if (client.file === codexDesktop.file) {
    for (const [kind, transport] of [
      ["stdio", stdioToml],
      ["shared HTTP", shared.toml],
    ]) {
      test(client.name + " reports a disabled " + kind + " entry and leaves it off", t => {
        const { seed, prepare, read, codexEntry } = fixture(t, client);
        const disabled = seed({ toml: "enabled = false\n" + transport });
        assert.equal(codexEntry("brightspace").enabled, false);
        const { app } = prepare("different_left");
        assert.match(app.current, /disabled/i);
        assert.equal(read(), disabled);
      });
      test(client.name + " replaces disabled " + kind + " only when asked", t => {
        const { seed, prepare, checkUnrelated } = fixture(t, client);
        seed({ toml: "enabled = false\n" + transport });
        prepare("replaced", "--replace");
        prepare("current");
        checkUnrelated();
      });
    }
  }
}

test("Claude Desktop backs up invalid JSON and keeps the warning out of the prepare result", t => {
  const { path, prepare } = fixture(t, claudeDesktop);
  const broken = '{"mcpServers":{"notes":';
  writeFileSync(path, broken);
  const { stderr } = prepare("added");
  const backupDir = stderr.match(/\.brightspace-mcp-backup-[\w-]+/)?.[0];
  assert.ok(backupDir, stderr);
  assert.equal(readFileSync(join(dirname(path), backupDir, basename(path)), "utf8"), broken);
});

test("Codex Desktop refuses to replace a dotted Brightspace entry and preserves the file", t => {
  const { path, prepare, read } = fixture(t, codexDesktop);
  const dotted = '[mcp_servers]\nbrightspace.command = "node"\nnotes.command = "notes"\n';
  writeFileSync(path, dotted);
  prepare("different_left");
  assert.equal(read(), dotted);
  assert.match(prepare("failed", "--replace").app.message, /\[mcp_servers\.brightspace\]/);
  assert.equal(read(), dotted);
});
