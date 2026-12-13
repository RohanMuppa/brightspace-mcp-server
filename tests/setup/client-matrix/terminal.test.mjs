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
  ["Ctrl+C at the usage reports question", [...credentials, [method, "\r"], [frequency, "\r"], [consent, "\x03"]]],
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

for (const [name, settings, firstRun] of [
  ["prepared new user", { telemetryConsent: "pending" }, true],
  ["existing user without a notice", {}, false],
  ["existing user with the original notice", { telemetryNotice: 1 }, false],
]) {
  test("setup --sign-in asks only new users about reports: " + name, t => {
    const home = temporaryHome(t);
    mkdirSync(join(home, ".brightspace-mcp"));
    writeFileSync(join(home, ".brightspace-mcp/config.json"), JSON.stringify({
      baseUrl: "https://school.invalid", username: "student", ...settings,
    }));
    const prompts = [[password, "synthetic-only\r"], [method, "\r"], [frequency, "\r"]];
    if (firstRun) prompts.push([consent, "no\r"]);
    const { status, stdout, config } = setup(t, prompts, { home });
    assert.equal(status, 0, stdout);
    assert.equal(stdout.includes(consent), firstRun);
    assert.equal(config.telemetryConsent, firstRun ? false : undefined);
    assert.equal(config.telemetryNotice, firstRun ? 2 : settings.telemetryNotice);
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
    [consent, "maybe\r"], [consent, "\r"], declineRegistration, ["Sign in now", "no\r"],
  ], { flags: [], home });
  assert.equal(status, 0, stdout);
  assert.equal(stdout.match(/Please enter a valid address/g)?.length, 2);
  assert.match(stdout, /Username is required.*Password is required/s);
  assert.match(stdout, /Please enter 1 or 2\..*Please enter 1, 2 or 3\./s);
  assert.match(stdout, /sign in later.*setup --url https:\/\/school.invalid --sign-in.*Setup complete!/s);
  assert.doesNotMatch(stdout, /Signing you in|Signed in!/);
  assert.equal(config.baseUrl, "https://school.invalid");
  assert.match(stdout, /Choose 1, 2 or 3.*30 days.*random installation ID.*D2L_ANONYMOUS_TELEMETRY=false.*DO_NOT_TRACK=1.*Share usage reports.*Config saved/s);
  assert.equal(config.telemetryNotice, 2);
  assert.match(stdout, /Please enter yes or no/);
  assert.equal(config.telemetryConsent, false);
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
  assert.equal(repeat.config.telemetryConsent, false);
});

test("Ctrl+C at the wizard's final question keeps saved choices and skips sign-in", t => {
  const { status, stdout, config } = setup(t, [
    [address, "school.invalid\r"], ...credentials, [method, "2\r"], [frequency, "2\r"],
    [consent, "no\r"], declineRegistration, ["Sign in now", "\x03"],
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
    [consent, "no\r"], declineRegistration, ["Sign in now", "no\r"],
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
    const { status, stdout, config } = setup(t, [...credentials, ...choices, [consent, "yes\r"]], { shell, home });
    assert.equal(status, 0, stdout);
    assert.match(stdout, /What username.*D2L_ANONYMOUS_TELEMETRY=false.*Share usage reports.*Config saved/s);
    assert.equal(config.telemetryConsent, true);
    assert.equal(config.telemetryNotice, 2);
    assert.match(stdout, /Enter 42 .*Enter 73 .*Signed in!.*Setup complete!/s);
    assert.doesNotMatch(stdout, /MFA_NUMBER/);

    const repeat = setup(t, [[password, "synthetic-only\r"], ...choices], { shell, home });
    assert.equal(repeat.status, 0, repeat.stdout);
    assert.doesNotMatch(repeat.stdout, /Share usage reports/);
    assert.equal(repeat.config.telemetryConsent, true);
  });
}

test("the full wizard reports a missed approval even after settings were saved", t => {
  const { status, stdout, config } = setup(t, [
    [address, "school.invalid\r"], ...credentials, [method, "\r"], [frequency, "\r"],
    [consent, "no\r"], declineRegistration, ["Sign in now", "yes\r"],
  ], { flags: [], scenario: "timeout" });
  assert.equal(config.telemetryConsent, false);
  assert.equal(config.username, "student");
  assert.match(stdout, /Sign-in didn't finish.*--sign-in/);
  assert.doesNotMatch(stdout, /Signed in!|Setup complete!/);
  assert.equal(status, 1);
});
