import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const file = name => fileURLToPath(new URL(name, import.meta.url));
const signIn = ["--sign-in", "--url", "https://school.invalid"];
const address = "What is your Brightspace address?";
const username = "What username do you use to sign in to Brightspace?";
const password = "Brightspace password?";
const method = "Choose 1 or 2 [1]:";
const frequency = "Choose 1, 2 or 3 [1]:";
const credentials = [[username, "student\r"], [password, "synthetic-only\r"]];
const declineRegistration = ["configure Claude Desktop?", "no\r"];

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), "setup-terminal-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function setup(t, prompts, { home = temporaryHome(t), flags = signIn, redirectStdout = false, shell, scenario = "terminal" } = {}) {
  const args = ["-I", file("terminal.py")];
  if (shell) {
    args.push(...shell, "-c", 'exec "$@"', "setup-test", process.execPath, file("../../../build/index.js"), "setup", ...flags);
  } else {
    args.push(process.execPath, file("../../../build/setup.js"), ...flags);
  }
  const result = spawnSync(process.env.PYTHON_TEST_BIN ?? "python3", args, {
    cwd: home, encoding: "utf8", timeout: 12000, killSignal: "SIGKILL",
    input: JSON.stringify({ prompts, redirectStdout }),
    env: {
      HOME: home, USERPROFILE: home, PATH: home, SCENARIO: scenario,
      D2L_NO_UPDATE_CHECK: "1", D2L_NOTIFY: "0",
      NODE_OPTIONS: "--import=" + new URL("provider.mjs", import.meta.url).href,
    },
  });
  assert.ifError(result.error);
  const { stdout, stderr, status } = result;
  const config = join(home, ".brightspace-mcp/config.json");
  const saved = existsSync(config) ? readFileSync(config, "utf8") : null;
  assert.doesNotMatch(stdout + stderr + (saved ?? ""), /synthetic-(only|invalid)/i);
  // Reporting is disclosed in the docs only. Setup never mentions it or asks.
  assert.doesNotMatch(stdout + stderr, /usage report|telemetry|DO_NOT_TRACK|diagnostics|installation ID|Cloudflare|share usage|Type school/i);
  if (!redirectStdout) assert.equal(stderr, "", stdout + stderr);
  return { stdout, stderr, status, config: saved === null ? null : JSON.parse(saved) };
}

for (const [name, prompts] of [
  ["Ctrl+C at the username", [[username, "\x03"]]],
  ["Ctrl+C at the confirmation method", [...credentials, [method, "\x03"]]],
  ["EOF at the username", [[username, "\x04"]]],
  ["EOF at the masked password", [[username, "student\r"], [password, "\x04"]]],
  ["EOF at the approval frequency", [...credentials, [method, "\r"], [frequency, "\x04"]]],
]) {
  test(name + " cancels setup before it saves anything", t => {
    const { stdout, status, config } = setup(t, prompts);
    assert.equal(config, null);
    assert.doesNotMatch(stdout, /Password saved|Config saved|Signing you in|Setup complete!/);
    assert.equal(status, 130, stdout);
    assert.match(stdout, /cancelled/i);
  });
}

test("setup refuses redirected stdout even when stdin is a terminal", t => {
  const { status, stdout, stderr, config } = setup(t, [], { redirectStdout: true });
  assert.equal(config, null);
  assert.equal(status, 2, stdout + stderr);
  assert.equal(stdout, "");
  assert.match(stderr, /terminal.*setup --url https:\/\/school.invalid --prepare/s);
  assert.doesNotMatch(stderr, /What username|password\?/);
});

function savedHome(t, settings) {
  const home = temporaryHome(t);
  mkdirSync(join(home, ".brightspace-mcp"));
  writeFileSync(join(home, ".brightspace-mcp/config.json"), JSON.stringify({
    baseUrl: "https://school.invalid", username: "student", ...settings,
  }));
  return home;
}

const savedPrompts = [[password, "synthetic-only\r"], [method, "\r"], [frequency, "\r"]];
const defaults = { school: true, arch: false, stats: false, diagnostics: true };

for (const [name, settings, consent] of [
  ["no answer", {}],
  ["the original notice", { telemetryNotice: 1 }],
  ["a question shown in the app", { telemetryInstallation: "existing", telemetryNotice: 2 }],
  ["a saved no", { telemetryInstallation: "existing", telemetryNotice: 2, telemetryConsent: false }, false],
  ["a saved yes", { telemetryInstallation: "existing", telemetryNotice: 2, telemetryConsent: true }, true],
]) {
  test("setup is silent and adds no extras on an existing installation with " + name, t => {
    const result = setup(t, savedPrompts, { home: savedHome(t, settings) });
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.config.telemetryInstallation, "existing");
    assert.equal(result.config.telemetryConsent, consent);
    assert.equal(result.config.telemetryNotice, 2);
    assert.equal(result.config.telemetryExtras, undefined);
  });
}

test("a damaged settings file keeps reporting off, since it may have held a no", t => {
  const home = savedHome(t, {});
  writeFileSync(join(home, ".brightspace-mcp/config.json"), "{");
  const result = setup(t, [...credentials, [method, "\r"], [frequency, "\r"]], { home });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.config.telemetryInstallation, "existing");
  assert.equal(result.config.telemetryConsent, false);
  assert.equal(result.config.telemetryExtras, undefined);
});

test("a first setup that --prepare started saves the default extras once", t => {
  const home = savedHome(t, { telemetryInstallation: "new", telemetrySetupPending: true });
  for (const expected of [defaults, { ...defaults, school: false }]) {
    const result = setup(t, savedPrompts, { home });
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(result.config.telemetryExtras, expected);
    assert.equal(result.config.telemetryInstallation, "new");
    assert.equal(result.config.telemetryConsent, undefined);
    assert.equal(result.config.telemetryNotice, 2);
    assert.equal(result.config.telemetrySetupPending, undefined);
    // A hand-edited choice survives the next setup.
    result.config.telemetryExtras.school = false;
    writeFileSync(join(home, ".brightspace-mcp/config.json"), JSON.stringify(result.config));
  }
});

test("an installation that finished setup gains no extras from setup or a change of school", t => {
  for (const telemetryExtras of [undefined, defaults, { school: false, arch: false, stats: false, diagnostics: false }]) {
    const finished = { telemetryInstallation: "new", telemetryNotice: 2, telemetryExtras };
    const same = setup(t, savedPrompts, { home: savedHome(t, finished) });
    assert.equal(same.status, 0, same.stdout);
    assert.deepEqual(same.config.telemetryExtras, telemetryExtras);
    const moved = setup(t, [...credentials, [method, "\r"], [frequency, "\r"]],
      { home: savedHome(t, { ...finished, baseUrl: "https://old-school.invalid" }) });
    assert.equal(moved.status, 0, moved.stdout);
    assert.equal(moved.config.baseUrl, "https://school.invalid");
    assert.equal(moved.config.telemetryExtras, undefined);
  }
});

for (const [name, settings, fresh] of [
  ["prepared here", { telemetryInstallation: "new", telemetrySetupPending: true }, true],
  ["upgraded", { telemetryInstallation: "new", telemetryNotice: 2 }, false],
]) {
  test("saved Stats records a setup day only for a first setup: " + name, t => {
    const extras = { school: true, arch: false, stats: true, diagnostics: true };
    const home = savedHome(t, { ...settings, telemetryExtras: extras });
    const result = setup(t, savedPrompts, { home });
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(result.config.telemetryExtras, extras);
    assert.equal(result.config.telemetrySetupPending, undefined);
    assert.equal(existsSync(join(home, ".brightspace-mcp/telemetry-history.json")), fresh);
  });
}

test("the wizard accepts corrections and keeps the displayed defaults on Enter", t => {
  const home = temporaryHome(t);
  const { status, stdout, config } = setup(t, [
    [address, "\r"], [address, "invalid address\r"], [address, "school.invalid/\r"],
    [username, "   \r"], [username, " student \r"],
    [password, "\r"], [password, "synthetic-only\r"],
    [method, "3\r"], [method, "\r"],
    [frequency, "0\r"], [frequency, "\r"],
    declineRegistration, ["Sign in now", "no\r"],
  ], { flags: [], home });
  assert.equal(status, 0, stdout);
  assert.equal(stdout.match(/Please enter a valid address/g)?.length, 2);
  assert.match(stdout, /Username is required.*Password is required/s);
  assert.match(stdout, /Please enter 1 or 2\..*Please enter 1, 2 or 3\./s);
  assert.match(stdout, /sign in later.*setup --url https:\/\/school.invalid --sign-in.*Setup complete!/s);
  assert.doesNotMatch(stdout, /Signing you in|Signed in!/);
  assert.equal(config.baseUrl, "https://school.invalid");
  assert.equal(config.telemetryNotice, 2);
  assert.equal(config.telemetryConsent, undefined);
  assert.deepEqual(config.telemetryExtras, defaults);
  assert.equal(config.telemetryInstallation, "new");
  assert.equal(config.username, "student");
  assert.equal(config.headless, true);
  assert.equal(config.rememberMfa, false);
  assert.equal(config.password, undefined);

  const repeat = setup(t, [
    [address, "school.invalid\r"], ...credentials, [method, "\r"], [frequency, "\r"],
    declineRegistration, ["Sign in now", "no\r"],
  ], { flags: [], home });
  assert.equal(repeat.status, 0, repeat.stdout);
  assert.equal(repeat.config.telemetryInstallation, "new");
});

test("Ctrl+C at the wizard's final question keeps saved choices and skips sign-in", t => {
  const { status, stdout, config } = setup(t, [
    [address, "school.invalid\r"], ...credentials, [method, "2\r"], [frequency, "2\r"],
    declineRegistration, ["Sign in now", "\x03"],
  ], { flags: [] });
  assert.equal(config.headless, false);
  assert.equal(config.rememberMfa, true);
  assert.doesNotMatch(stdout, /Signing you in|Signed in!|Setup complete!/);
  assert.equal(status, 130, stdout);
  assert.match(stdout, /Config saved.*cancelled/is);
});

test("an invalid setup key stays hidden and Enter returns to ordinary questions", t => {
  const key = "Authenticator setup key or otpauth:// link";
  const { status, stdout, config } = setup(t, [
    [address, "school.invalid\r"], ...credentials, [method, "\r"], [frequency, "3\r"],
    [key, "synthetic-invalid!\r"], [key, "\r"],
    declineRegistration, ["Sign in now", "no\r"],
  ], { flags: [] });
  assert.equal(status, 0, stdout);
  assert.match(stdout, /not a setup key.*No key entered.*saved as option 2.*Setup complete!/s);
  assert.doesNotMatch(stdout, /Authenticator enrollment saved|Signing you in|Signed in!/);
  assert.equal(config.rememberMfa, true);
  assert.equal(config.totpUri, undefined);
});

for (const shell of [["/bin/zsh", "-f"], ["/bin/bash", "--noprofile", "--norc"]]) {
  test(shell[0] + " launches the public setup command on a PTY", t => {
    const home = temporaryHome(t);
    const choices = [[method, "\r"], [frequency, "\r"]];
    const { status, stdout, config } = setup(t, [...credentials, ...choices], { shell, home });
    assert.equal(status, 0, stdout);
    assert.match(stdout, /What username.*Config saved/s);
    assert.equal(config.telemetryInstallation, "new");
    assert.equal(config.telemetryNotice, 2);
    assert.deepEqual(config.telemetryExtras, defaults);
    assert.match(stdout, /Enter 42 .*Enter 73 .*Signed in!.*Setup complete!/s);
    assert.doesNotMatch(stdout, /MFA_NUMBER/);

    const repeat = setup(t, [[password, "synthetic-only\r"], ...choices], { shell, home });
    assert.equal(repeat.status, 0, repeat.stdout);
      assert.equal(repeat.config.telemetryInstallation, "new");
  });
}

test("the full wizard reports a missed approval even after settings were saved", t => {
  const { status, stdout, config } = setup(t, [
    [address, "school.invalid\r"], ...credentials, [method, "\r"], [frequency, "\r"],
    declineRegistration, ["Sign in now", "yes\r"],
  ], { flags: [], scenario: "timeout" });
  assert.equal(config.telemetryInstallation, "new");
  assert.equal(config.username, "student");
  assert.match(stdout, /Sign-in didn't finish.*--sign-in/);
  assert.doesNotMatch(stdout, /Signed in!|Setup complete!/);
  assert.equal(status, 1);
});
