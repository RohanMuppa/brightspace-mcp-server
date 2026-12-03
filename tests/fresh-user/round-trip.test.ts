import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  CREDENTIAL_SERVICE,
  credentialAccounts,
  getSessionEncryptionKey,
  getStoredPassword,
  getStoredTotpUri,
  setStoredPassword,
} from "../../src/auth/credential-store.js";
import { createHarness, type Harness } from "./harness.js";
import {
  BASE_URL,
  CLAUDE_LOCAL_ENTRY,
  CLAUDE_USER_ENTRY,
  DESKTOP_ENTRY,
  LITERAL_HEADER_SECRET,
  mainServiceEntries,
  PASSWORD,
  seedRealSetup,
  TOTP,
  USERNAME,
  world,
} from "./fixtures.js";

const PREFIX = "Brightspace MCP: ";
let harness: Harness | undefined;

function setup(options?: { withClis?: boolean }): Harness {
  harness = createHarness(options);
  return harness;
}

afterEach(() => {
  if (harness) fs.rmSync(harness.root, { recursive: true, force: true });
  harness = undefined;
});

function snapshotDir(h: Harness) {
  return path.join(h.home, ".brightspace-mcp", "fresh-user-snapshot");
}

function expectCleanOutput(h: Harness) {
  for (const { line } of h.out) expect(line.startsWith(PREFIX), line).toBe(true);
  for (const prompt of h.prompts) expect(prompt.startsWith(PREFIX)).toBe(true);
  for (const secret of [...h.backend.values(), PASSWORD, TOTP, LITERAL_HEADER_SECRET]) {
    expect(h.text()).not.toContain(secret);
  }
}

describe.skipIf(process.platform === "win32")("fresh-user round trip", { timeout: 30_000 }, () => {
  it("sets aside every app entry, file and credential, then puts each one back exactly", async () => {
    const h = setup();
    const s = await seedRealSetup(h);
    const valuesBefore = h.backend.values();

    h.answers.push("reset");
    expect(await h.run("--reset-authenticator")).toBe(0);
    expectCleanOutput(h);

    const desktop = JSON.parse(fs.readFileSync(s.desktopFile, "utf-8"));
    expect(desktop.mcpServers).toEqual({ other: { command: "other-server" } });
    expect(desktop.theme).toBe("dark");
    expect(fs.statSync(s.desktopFile).mode & 0o777).toBe(0o640);
    expect(JSON.parse(fs.readFileSync(s.cursorFile, "utf-8")).mcpServers).toEqual({});
    expect(h.codexRegistry()).toEqual({});
    const claude = h.claudeJson();
    expect(claude.mcpServers).toEqual({ other: { command: "other" } });
    expect(claude.projects[s.projectDir].mcpServers).toEqual({});
    expect(claude.projects[s.secretProjectDir].mcpServers.brightspace.headers.Authorization).toBe(LITERAL_HEADER_SECRET);
    expect(claude.numStartups).toBe(7);
    expect(h.text()).toMatch(/Leaving the Claude Code entry \(local scope, .*with-secret\) registered/);

    expect(fs.existsSync(s.configFile)).toBe(false);
    expect(fs.existsSync(s.sessionRoot)).toBe(false);
    expect(fs.existsSync(s.savedTopics)).toBe(true);
    expect(mainServiceEntries(h)).toBe(0);
    expect(await getStoredPassword(BASE_URL, USERNAME, h.backend)).toBeNull();
    expect(await getStoredTotpUri(BASE_URL, USERNAME, h.backend)).toBeNull();

    const snap = snapshotDir(h);
    expect(fs.statSync(snap).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(snap, "manifest.json")).mode & 0o777).toBe(0o600);
    const manifestText = fs.readFileSync(path.join(snap, "manifest.json"), "utf-8");
    for (const secret of [...valuesBefore, PASSWORD, TOTP, LITERAL_HEADER_SECRET]) expect(manifestText).not.toContain(secret);
    const kinds = JSON.parse(manifestText).items.map((i: { kind: string; secretKind?: string }) => i.secretKind ?? i.kind).sort();
    expect(kinds).toEqual(["claude-code-entry", "claude-code-entry", "codex-entry", "json-entry", "json-entry", "password", "path", "path", "session-key", "totp"]);

    const calls = h.calls();
    expect(calls.filter((c) => c.cmd === "codex").every((c) => c.cwd === h.home)).toBe(true);
    expect(calls).toContainEqual({ cmd: "claude", args: ["mcp", "remove", "--scope", "local", "brightspace"], cwd: s.projectDir });
    expect(calls).toContainEqual({ cmd: "claude", args: ["mcp", "remove", "--scope", "user", "brightspace"], cwd: h.home });

    h.out.length = 0;
    expect(await h.run("--status")).toBe(0);
    expect(h.text()).toContain("App entries (5)");
    expect(h.text()).toContain("Credential-store items (3): saved password, saved authenticator key, session encryption key.");
    expect(h.text()).toContain("fresh-user --restore");
    expect(h.text()).toContain("Microsoft");

    h.out.length = 0;
    h.answers.push("restore");
    expect(await h.run("--restore")).toBe(0);
    expectCleanOutput(h);
    for (const call of h.calls().filter((c) => c.cmd === "claude")) expect(call.args.join(" ")).not.toContain(LITERAL_HEADER_SECRET);

    expect(JSON.parse(fs.readFileSync(s.desktopFile, "utf-8"))).toEqual(JSON.parse(s.desktopBytes.toString()));
    expect(fs.statSync(s.desktopFile).mode & 0o777).toBe(0o640);
    expect(JSON.parse(fs.readFileSync(s.cursorFile, "utf-8")).mcpServers.brightspace).toEqual(DESKTOP_ENTRY);
    expect(h.codexRegistry()).toEqual(s.codexBefore);
    expect(h.claudeJson().mcpServers.brightspace).toEqual(CLAUDE_USER_ENTRY);
    expect(h.claudeJson().projects[s.projectDir].mcpServers.brightspace).toEqual(CLAUDE_LOCAL_ENTRY);
    expect(fs.readFileSync(s.configFile)).toEqual(s.configBytes);
    expect(fs.existsSync(path.join(s.accountDir, "session.json"))).toBe(true);
    expect(await getStoredPassword(BASE_URL, USERNAME, h.backend)).toBe(PASSWORD);
    expect(await getStoredTotpUri(BASE_URL, USERNAME, h.backend)).toBe(TOTP);
    expect((await getSessionEncryptionKey(s.accountDir, h.backend, false)).toString("hex")).toBe(s.sessionKey);
    expect(new Set(h.backend.services())).toEqual(new Set([CREDENTIAL_SERVICE]));
    expect(fs.existsSync(snapshotDir(h))).toBe(false);

    h.out.length = 0;
    expect(await h.run("--restore")).toBe(0);
    expect(h.text()).toBe(`${PREFIX}Nothing to restore.`);
    expect(await h.run("--status")).toBe(0);
    expect(h.text()).toContain("Nothing is set aside.");
  });

  it("keeps what the retest made as a backup and puts the original back", async () => {
    const h = setup();
    const s = await seedRealSetup(h);
    h.answers.push("reset");
    expect(await h.run()).toBe(0);

    // What a new-user install would leave behind.
    const newDesktopEntry = { command: "node", args: ["new.js"] };
    const desktop = JSON.parse(fs.readFileSync(s.desktopFile, "utf-8"));
    desktop.mcpServers.brightspace = newDesktopEntry;
    fs.writeFileSync(s.desktopFile, JSON.stringify(desktop));
    fs.writeFileSync(s.configFile, JSON.stringify({ baseUrl: BASE_URL, username: USERNAME, campus: "new" }));
    fs.mkdirSync(s.sessionRoot, { recursive: true });
    fs.writeFileSync(path.join(s.sessionRoot, "new-session.json"), "{}");
    await setStoredPassword(BASE_URL, USERNAME, "a-new-made-up-password", h.backend);
    const antigravity = path.join(h.home, ".gemini", "antigravity", "mcp_config.json");
    fs.mkdirSync(path.dirname(antigravity), { recursive: true });
    fs.writeFileSync(antigravity, JSON.stringify({ mcpServers: { brightspace: newDesktopEntry } }));
    const antigravityBytes = fs.readFileSync(antigravity);
    const claude = h.claudeJson();
    claude.mcpServers.brightspace = { type: "stdio", command: "npx", args: ["new"] };
    fs.writeFileSync(h.claudeJsonPath, JSON.stringify(claude));

    h.out.length = 0;
    h.answers.push("restore");
    expect(await h.run("--restore")).toBe(0);
    expectCleanOutput(h);

    const backup = path.join(h.home, ".brightspace-mcp", "fresh-user-2026-12-02T10-00-00-000Z.bak");
    expect(JSON.parse(fs.readFileSync(path.join(backup, "config.json"), "utf-8")).campus).toBe("new");
    expect(fs.existsSync(path.join(backup, "session", "new-session.json"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(backup, "claude-desktop-brightspace.json"), "utf-8"))).toEqual(newDesktopEntry);
    expect(JSON.parse(fs.readFileSync(path.join(backup, "claude-code-user-brightspace.json"), "utf-8")).args).toEqual(["new"]);
    expect(h.text()).toContain(`Kept the one the retest made at ${path.join(backup, "config.json")}`);
    expect(h.text()).toContain("credential-store service brightspace-mcp-server.fresh-user-bak");
    expect(await h.backend.getPassword("brightspace-mcp-server.fresh-user-bak", credentialAccounts("password", BASE_URL, USERNAME)[0])).toBe("a-new-made-up-password");

    expect(fs.readFileSync(s.configFile)).toEqual(s.configBytes);
    expect(fs.existsSync(path.join(s.accountDir, "session.json"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(s.desktopFile, "utf-8")).mcpServers.brightspace).toEqual(DESKTOP_ENTRY);
    expect(h.claudeJson().mcpServers.brightspace).toEqual(CLAUDE_USER_ENTRY);
    expect(await getStoredPassword(BASE_URL, USERNAME, h.backend)).toBe(PASSWORD);
    expect(fs.readFileSync(antigravity)).toEqual(antigravityBytes);
    expect(fs.existsSync(snapshotDir(h))).toBe(false);
  });

  it("needs no backup when the retest saved the same value", async () => {
    const h = setup();
    const s = await seedRealSetup(h);
    h.answers.push("reset");
    await h.run();
    fs.copyFileSync(path.join(snapshotDir(h), "config.json"), s.configFile);
    await setStoredPassword(BASE_URL, USERNAME, PASSWORD, h.backend);
    h.answers.push("restore");
    expect(await h.run("--restore")).toBe(0);
    expect(h.text()).not.toContain("fresh-user-bak");
    expect(fs.existsSync(path.join(h.home, ".brightspace-mcp", "fresh-user-2026-12-02T10-00-00-000Z.bak", "config.json"))).toBe(false);
  });

  it("--sign-in-only --reset-authenticator keeps every app entry and round-trips the authenticator key", async () => {
    const h = setup();
    const s = await seedRealSetup(h);
    h.answers.push("reset");
    expect(await h.run("--sign-in-only", "--reset-authenticator")).toBe(0);
    expect(fs.readFileSync(s.desktopFile)).toEqual(s.desktopBytes);
    expect(h.codexRegistry()).toEqual(s.codexBefore);
    expect(h.claudeJson()).toEqual(s.claudeBefore);
    expect(fs.existsSync(s.configFile)).toBe(false);
    expect(fs.existsSync(s.sessionRoot)).toBe(false);
    expect(mainServiceEntries(h)).toBe(0);
    h.answers.push("restore");
    expect(await h.run("--restore")).toBe(0);
    expect(await getStoredTotpUri(BASE_URL, USERNAME, h.backend)).toBe(TOTP);
  });

  it("keeps the saved authenticator key in place unless --reset-authenticator is given", async () => {
    const h = setup();
    await seedRealSetup(h);
    h.answers.push("reset");
    expect(await h.run()).toBe(0);
    expect(h.text()).toContain("Keeping the saved authenticator key (add --reset-authenticator to set it aside too).");
    expect(await getStoredPassword(BASE_URL, USERNAME, h.backend)).toBeNull();
    expect(await getStoredTotpUri(BASE_URL, USERNAME, h.backend)).toBe(TOTP);
    const manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir(h), "manifest.json"), "utf-8"));
    expect(manifest.items.some((i: { secretKind?: string }) => i.secretKind === "totp")).toBe(false);

    h.answers.push("restore");
    expect(await h.run("--restore")).toBe(0);
    expect(await getStoredPassword(BASE_URL, USERNAME, h.backend)).toBe(PASSWORD);
    expect(await getStoredTotpUri(BASE_URL, USERNAME, h.backend)).toBe(TOTP);
    expect(new Set(h.backend.services())).toEqual(new Set([CREDENTIAL_SERVICE]));
  });

  it.each([["--keep-keychain", "--reset-authenticator"], ["--restore", "--reset-authenticator"]])("refuses %s with %s as a usage error", async (...flags) => {
    const h = setup();
    await seedRealSetup(h);
    const before = [...h.backend.entries.entries()];
    expect(await h.run(...flags)).toBe(2);
    expect([...h.backend.entries.entries()]).toEqual(before);
  });

  it("--keep-keychain leaves the credential store alone", async () => {
    const h = setup();
    await seedRealSetup(h);
    const before = [...h.backend.entries.entries()];
    h.answers.push("reset");
    expect(await h.run("--keep-keychain")).toBe(0);
    expect([...h.backend.entries.entries()]).toEqual(before);
  });

  it("refuses a second reset until the first is restored", async () => {
    const h = setup();
    await seedRealSetup(h);
    h.answers.push("reset");
    await h.run();
    const before = world(h);
    h.out.length = 0;
    h.answers.push("reset");
    expect(await h.run()).toBe(2);
    expect(h.text()).toContain("Run `brightspace-mcp-server fresh-user --restore` first");
    expect(world(h)).toEqual(before);
  });

  it("leaves an invalid JSON file byte-identical and keeps the snapshot until it can restore", async () => {
    const h = setup();
    const s = await seedRealSetup(h);
    const antigravity = path.join(h.home, ".gemini", "antigravity", "mcp_config.json");
    fs.mkdirSync(path.dirname(antigravity), { recursive: true });
    fs.writeFileSync(antigravity, "{ \"mcpServers\": { \"brightspace\": ");
    h.answers.push("reset");
    expect(await h.run()).toBe(0);
    expect(fs.readFileSync(antigravity, "utf-8")).toBe("{ \"mcpServers\": { \"brightspace\": ");
    expect(h.text()).toContain("Leaving Antigravity alone");

    fs.writeFileSync(s.desktopFile, "not json at all");
    h.out.length = 0;
    h.answers.push("restore");
    expect(await h.run("--restore")).toBe(1);
    expect(fs.readFileSync(s.desktopFile, "utf-8")).toBe("not json at all");
    expect(h.text()).toContain("Could not put back Claude Desktop entry");
    expect(fs.existsSync(path.join(snapshotDir(h), "manifest.json"))).toBe(true);
    expect(await getStoredPassword(BASE_URL, USERNAME, h.backend)).toBe(PASSWORD);

    fs.writeFileSync(s.desktopFile, "{}");
    h.answers.push("restore");
    expect(await h.run("--restore")).toBe(0);
    expect(JSON.parse(fs.readFileSync(s.desktopFile, "utf-8")).mcpServers.brightspace).toEqual(DESKTOP_ENTRY);
    expect(fs.existsSync(snapshotDir(h))).toBe(false);
  });

  it("leaves a Codex entry the CLI could not add back exactly", async () => {
    const h = setup();
    await seedRealSetup(h);
    const registry = h.codexRegistry() as Record<string, any>;
    registry.brightspace.transport.env = { D2L_USERNAME: USERNAME };
    h.writeCodexRegistry(registry);
    h.answers.push("reset");
    expect(await h.run()).toBe(0);
    expect(h.codexRegistry()).toEqual(registry);
    expect(h.text()).toContain("Leaving the Codex entry registered");
  });

  it("round-trips a Codex entry that connects to the shared server by URL", async () => {
    const h = setup();
    const entry = {
      name: "brightspace", enabled: true, disabled_reason: null,
      transport: { type: "streamable_http", url: "http://127.0.0.1:8765/mcp", bearer_token_env_var: "BRIGHTSPACE_MCP_TOKEN", http_headers: null, env_http_headers: null, http_headers_helper: null },
      enabled_tools: null, disabled_tools: null, startup_timeout_sec: null, tool_timeout_sec: null,
    };
    h.writeCodexRegistry({ brightspace: entry });
    h.answers.push("reset");
    expect(await h.run()).toBe(0);
    expect(h.codexRegistry()).toEqual({});
    h.answers.push("restore");
    expect(await h.run("--restore")).toBe(0);
    expect(h.codexRegistry()).toEqual({ brightspace: entry });
  });

  it("says so and leaves entries when the client CLI is not installed", async () => {
    const h = setup({ withClis: false });
    await seedRealSetup(h);
    h.answers.push("reset");
    expect(await h.run("--dry-run")).toBe(0);
    expect(h.text()).toContain("Leaving Claude Code alone: it has an entry but the claude command is not installed.");
  });

  it("reports a step that failed, and --restore finishes the job", async () => {
    const h = setup();
    const s = await seedRealSetup(h);
    h.env.FAKE_CODEX_FAIL_REMOVE = "1";
    h.answers.push("reset");
    expect(await h.run()).toBe(1);
    expect(h.text()).toContain("Could not set aside Codex entry");
    expect(h.text()).toContain("fresh-user --restore");
    delete h.env.FAKE_CODEX_FAIL_REMOVE;
    h.answers.push("restore");
    expect(await h.run("--restore")).toBe(0);
    expect(h.codexRegistry()).toEqual(s.codexBefore);
    expect(fs.existsSync(snapshotDir(h))).toBe(false);
  });

  it("refuses while a shared server or a sign-in uses the session", async () => {
    const h = setup();
    const s = await seedRealSetup(h);
    const runtime = path.join(s.accountDir, "shared-runtime", "abc");
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, "state.json"), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:1/mcp", token: "t" }));
    const before = world(h);
    expect(await h.run("--yes-i-am-human")).toBe(2);
    expect(h.text()).toContain("the shared server is running");
    expect(h.text()).toContain("10 minutes idle");
    expect(world(h)).toEqual(before);

    fs.rmSync(path.join(s.accountDir, "shared-runtime"), { recursive: true });
    const lock = path.join(s.accountDir, ".auth.lock");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, host: "h", nonce: "n", mode: "explicit" }));
    h.out.length = 0;
    expect(await h.run("--yes-i-am-human")).toBe(2);
    expect(h.text()).toContain("a sign-in is in progress");
  });
});

