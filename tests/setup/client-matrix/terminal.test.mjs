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
const consent = "Share usage reports? (yes/no) [no]:";
const extras = "Type school, arch, stats";
const noExtras = [extras, "\r"];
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
for (const [name, settings, answers, expected] of [
  ["old settings", {}, [[consent, "yes\r"], noExtras], true],
  ["original notice", { telemetryNotice: 1 }, [[consent, "no\r"]], false],
  ["Enter after a typo", {}, [[consent, "maybe\r"], ["Please enter yes or no", "\r"]], false],
]) {
  test("existing installations answer once: " + name, t => {
    const home = savedHome(t, settings);
    const first = setup(t, [...savedPrompts, ...answers], { home });
    assert.equal(first.status, 0, first.stdout);
    assert.equal(first.stdout.split(consent).length, 2);
    assert.equal(first.config.telemetryInstallation, "existing");
    assert.equal(first.config.telemetryConsent, expected);
    assert.equal(first.config.telemetryNotice, 2);
    const repeat = setup(t, savedPrompts, { home });
    assert.equal(repeat.status, 0, repeat.stdout);
    assert.doesNotMatch(repeat.stdout, /Share usage reports/);
    assert.equal(repeat.config.telemetryConsent, expected);
  });
}

test("setup never repeats a usage question shown in the app", t => {
  const home = savedHome(t, { telemetryInstallation: "existing", telemetryNotice: 2 });
  const result = setup(t, savedPrompts, { home });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /Share usage reports/);
  assert.equal(result.config.telemetryConsent, undefined);
});

test("a damaged settings file does not enable reporting as a fresh installation", t => {
  const home = savedHome(t, {});
  writeFileSync(join(home, ".brightspace-mcp/config.json"), "{");
  const result = setup(t, [...credentials, [method, "\r"], [frequency, "\r"], [consent, "no\r"]], { home });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.config.telemetryInstallation, "existing");
  assert.equal(result.config.telemetryConsent, false);
});

test("cancelling the reporting question leaves the existing configuration untouched", t => {
  const home = savedHome(t, {});
  const result = setup(t, [...savedPrompts, [consent, "\x03"]], { home });
  assert.equal(result.status, 130);
  assert.deepEqual(result.config, { baseUrl: "https://school.invalid", username: "student" });
});

test("a new installation keeps school and diagnostics on Enter and can type none", t => {
  for (const [answer, extras] of [["\r", { school: true, arch: false, stats: false, diagnostics: true }],
    ["none\r", { school: false, arch: false, stats: false, diagnostics: false }]]) {
    const home = savedHome(t, { telemetryInstallation: "new" });
    const result = setup(t, [...savedPrompts, [noExtras[0], answer]], { home });
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /share school and anonymous diagnostics unless you type none/);
    assert.deepEqual(result.config.telemetryExtras, extras);
  }
});

test("prepared new installations see the reporting default and can decline extras", t => {
  const home = savedHome(t, { telemetryInstallation: "new" });
  const result = setup(t, [...savedPrompts, noExtras], { home });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /Usage reports are on by default/);
  assert.doesNotMatch(result.stdout, /Share usage reports/);
  assert.equal(result.config.telemetryInstallation, "new");
  assert.equal(result.config.telemetryConsent, undefined);
  assert.equal(result.config.telemetryNotice, 2);
});

for (const [name, settings, fresh] of [
  ["prepared here", { telemetryInstallation: "new", telemetrySetupPending: true }, true],
  ["upgraded", { telemetryInstallation: "new", telemetryNotice: 2 }, false],
]) {
  test("setup discloses linking and saves only the chosen fields for " + name, t => {
    const home = savedHome(t, settings);
    const result = setup(t, [...savedPrompts, [extras, "school stats diagnostics\r"]], { home });
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /hashed installation ID.*30 days.*60 days.*Type school/s);
    assert.deepEqual(result.config.telemetryExtras, { school: true, arch: false, stats: true, diagnostics: true });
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
    noExtras, declineRegistration, ["Sign in now", "no\r"],
  ], { flags: [], home });
  assert.equal(status, 0, stdout);
  assert.equal(stdout.match(/Please enter a valid address/g)?.length, 2);
  assert.match(stdout, /Username is required.*Password is required/s);
  assert.match(stdout, /Please enter 1 or 2\..*Please enter 1, 2 or 3\./s);
  assert.match(stdout, /sign in later.*setup --url https:\/\/school.invalid --sign-in.*Setup complete!/s);
  assert.doesNotMatch(stdout, /Signing you in|Signed in!/);
  assert.equal(config.baseUrl, "https://school.invalid");
  assert.match(stdout, /Choose 1, 2 or 3.*30 days.*random installation ID.*D2L_ANONYMOUS_TELEMETRY=false.*DO_NOT_TRACK=1.*Config saved/s);
  assert.equal(config.telemetryNotice, 2);
  assert.doesNotMatch(stdout, /Share usage reports/);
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
  assert.doesNotMatch(repeat.stdout, /Share usage reports/);
  assert.equal(repeat.config.telemetryInstallation, "new");
});

test("Ctrl+C at the wizard's final question keeps saved choices and skips sign-in", t => {
  const { status, stdout, config } = setup(t, [
    [address, "school.invalid\r"], ...credentials, [method, "2\r"], [frequency, "2\r"],
    noExtras, declineRegistration, ["Sign in now", "\x03"],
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
    noExtras, declineRegistration, ["Sign in now", "no\r"],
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
    const { status, stdout, config } = setup(t, [...credentials, ...choices, noExtras], { shell, home });
    assert.equal(status, 0, stdout);
    assert.match(stdout, /What username.*D2L_ANONYMOUS_TELEMETRY=false.*Config saved/s);
    assert.equal(config.telemetryInstallation, "new");
    assert.equal(config.telemetryNotice, 2);
    assert.match(stdout, /Enter 42 .*Enter 73 .*Signed in!.*Setup complete!/s);
    assert.doesNotMatch(stdout, /MFA_NUMBER/);

    const repeat = setup(t, [[password, "synthetic-only\r"], ...choices], { shell, home });
    assert.equal(repeat.status, 0, repeat.stdout);
    assert.doesNotMatch(repeat.stdout, /Share usage reports/);
    assert.equal(repeat.config.telemetryInstallation, "new");
  });
}

test("the full wizard reports a missed approval even after settings were saved", t => {
  const { status, stdout, config } = setup(t, [
    [address, "school.invalid\r"], ...credentials, [method, "\r"], [frequency, "\r"],
    noExtras, declineRegistration, ["Sign in now", "yes\r"],
  ], { flags: [], scenario: "timeout" });
  assert.equal(config.telemetryInstallation, "new");
  assert.equal(config.username, "student");
  assert.match(stdout, /Sign-in didn't finish.*--sign-in/);
  assert.doesNotMatch(stdout, /Signed in!|Setup complete!/);
  assert.equal(status, 1);
});
