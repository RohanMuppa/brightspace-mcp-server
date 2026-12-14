import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function replies(scenario) {
  const password = {
    paste: "\x1b[200~synthetic-only\x1b[201~\r",
    edit: "synthetic-x\x7fonly\r",
    cancel: "\x03",
  }[scenario] ?? "synthetic-only\r";
  const prompts = [["Brightspace password?", password]];
  if (scenario !== "cancel") {
    prompts.push(["Choose 1 or 2 [1]:", scenario === "visible" ? "2\r" : "1\r"], ["[1]:", "1\r"], ["Type school, arch, stats", "\r"]);
  }
  return JSON.stringify({ prompts });
}

function run(t, scenario, mode = "terminal") {
  const home = mkdtempSync(join(tmpdir(), "sign-in-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const background = mode === "background";
  const script = new URL(background ? "background.mjs" : mode === "auth" ? "../../../build/auth-cli.js" : "../../../build/setup.js", import.meta.url);
  const flags = background || mode === "auth" ? [] : ["--sign-in", "--url", "https://school.invalid", "--username", "student"];
  const args = [fileURLToPath(script), ...flags];
  const tty = mode === "terminal";
  const python = process.env.PYTHON_TEST_BIN ?? "python3";
  if (tty) args.unshift("-I", fileURLToPath(new URL("terminal.py", import.meta.url)), process.execPath);
  const result = spawnSync(tty ? python : process.execPath, args, {
    input: tty ? replies(scenario) : "",
    cwd: home, encoding: "utf8", timeout: 12000, killSignal: "SIGKILL",
    env: {
      HOME: home, USERPROFILE: home, PATH: home, SCENARIO: scenario,
      D2L_BASE_URL: "https://school.invalid", D2L_USERNAME: "student",
      D2L_NO_UPDATE_CHECK: "1", D2L_NOTIFY: "0",
      NODE_OPTIONS: "--import=" + new URL("provider.mjs", import.meta.url).href,
    },
  });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-only/);
  const failed = tty && (scenario.includes("timeout") || scenario === "locked");
  const expected = mode === "pipe" ? 2 : scenario === "cancel" ? 130 : failed ? 1 : 0;
  assert.equal(result.status, expected, result.stderr + result.stdout);
  return result;
}

test("setup displays each new number at INFO while that screen is active", t => {
  const { stdout } = run(t, "numbers");
  assert.match(stdout, /Waiting up to 5 minutes.*screen 0 finished.*Enter 42.*screen 1 finished.*screen 2 finished.*Enter 73.*screen 3 finished.*Authentication successful/s);
  assert.equal(stdout.match(/Enter (42|73)/g)?.length, 2);
  assert.match(stdout, /Signed in!.*Setup complete!/s);
  assert.doesNotMatch(stdout, /MFA_(NUMBER|PENDING)/);
});

test("a plain push asks for approval without inventing digits", t => {
  const { stdout } = run(t, "push");
  assert.match(stdout, /MFA approval.*screen 0 finished.*Authentication successful/s);
  assert.doesNotMatch(stdout, /Enter (null|\d+)|MFA_NUMBER/);
  assert.match(stdout, /Setup complete!/);
});

test("a missed approval fails setup with a terminal retry command", t => {
  const { stdout } = run(t, "timeout");
  assert.match(stdout, /timed out.*@latest auth/s);
  assert.match(stdout, /Sign-in didn't finish.*setup .*--sign-in/);
  assert.doesNotMatch(stdout, /Signed in!|Setup complete!|Authentication successful/);
  assert.doesNotMatch(stdout, /MFA_NUMBER:/);
});

test("background tool answers change from push to digits to replacement to recovery", t => {
  const { stdout } = run(t, "timeout", "background");
  const answers = JSON.parse(stdout).map((answer, i) => {
    assert.equal(answer.isError === true, i === 3);
    return answer.content.map(block => block.text).join("\n");
  });
  assert.match(answers[0], /Approve .*phone.*again right away/s);
  assert.doesNotMatch(answers[0], /enter \d+/i);
  assert.match(answers[1], /enter 42.*Show the user.*again right away/s);
  assert.match(answers[2], /enter 73.*Show the user.*again right away/s);
  assert.doesNotMatch(answers[2], /enter 42/);
  assert.match(answers[3], /paused.*@latest auth/s);
  assert.doesNotMatch(answers[3], /enter (42|73)/);
});

for (const scenario of ["paste", "edit"]) {
  test("a real terminal masks and saves the intended password during " + scenario, t => {
    const { stdout } = run(t, scenario);
    assert.match(stdout, /password\?.*\*{4}.*Password saved.*Setup complete!/s);
  });
}

test("Ctrl+C cancels before saving and returns a non-success status", t => {
  const { stdout } = run(t, "cancel");
  assert.match(stdout, /cancelled/i);
  assert.doesNotMatch(stdout, /Password saved|Signed in!|Setup complete!/);
});

test("an agent pipe gets the prepare command instead of a password prompt", t => {
  const { stderr, stdout } = run(t, "pipe", "pipe");
  assert.match(stderr, /terminal.*setup --url https:\/\/school.invalid --prepare/s);
  assert.doesNotMatch(stdout + stderr, /password\?|Setup complete!/);
});

test("visible mode leaves approval to the sign-in page", t => {
  const { stdout } = run(t, "visible");
  assert.match(stdout, /opens a browser.*Setup complete!/s);
  assert.doesNotMatch(stdout, /Enter 42|MFA_NUMBER/);
});

test("direct auth shows valid digits on stderr and keeps stdout clean", t => {
  const { stderr, stdout } = run(t, "boundaries", "auth");
  assert.match(stderr, /Enter 0\b.*Enter 01\b.*Enter 987\b.*Authentication successful/s);
  assert.equal(stdout, "");
});

test("malformed approval text never becomes a number", t => {
  const { stdout } = run(t, "malformed");
  assert.doesNotMatch(stdout, /Enter [0-9]|MFA_NUMBER/);
  assert.match(stdout, /Setup complete!/);
});

test("Duo verification codes display once per change", t => {
  const { stdout } = run(t, "duo");
  assert.deepEqual(stdout.match(/Enter (?:123|654321)\b/g), ["Enter 123", "Enter 654321"]);
  assert.match(stdout, /Setup complete!/);
});

test("a missed plain push stops without inventing a number", t => {
  const { stdout } = run(t, "push-timeout");
  assert.match(stdout, /timed out.*Sign-in didn't finish.*--sign-in/s);
  assert.doesNotMatch(stdout, /MFA_NUMBER|Enter \d+|Setup complete!/);
});

for (const scenario of ["push", "numbers"]) {
  test("background " + scenario + " reports success only after approval", t => {
    const { stdout } = run(t, scenario, "background");
    const results = JSON.parse(stdout);
    const messages = results.map(answer => answer.content.map(block => block.text).join("\n"));
    assert.equal(messages.length, scenario === "push" ? 2 : 4);
    assert.match(messages[0], /Approve .*phone/);
    for (const pending of messages.slice(0, -1)) assert.doesNotMatch(pending, /Signed in to Brightspace/);
    assert.match(messages.at(-1), /Signed in to Brightspace/);
    assert.doesNotMatch(messages.at(-1), /enter (42|73)/i);
    assert.ok(results.every(answer => !answer.isError));
  });
}

test("passwordless approval retains leading zeroes and replaces expired digits", t => {
  const { stdout } = run(t, "passwordless");
  assert.match(stdout, /Enter 09 .*screen 0 finished.*Enter 99 .*screen 1 finished/s);
});

test("an immediate number appears before the first screen closes", t => {
  const { stdout } = run(t, "immediate");
  assert.match(stdout, /Enter 42 .*screen 0 finished.*Setup complete!/s);
});

test("no challenge at all gives a bounded failure and no phantom push", t => {
  const { stdout } = run(t, "no-challenge-timeout");
  assert.match(stdout, /did not reach a supported MFA challenge.*--sign-in/s);
  assert.doesNotMatch(stdout, /Waiting up to 5 minutes|Setup complete!|Enter [0-9]/);
});

test("a locked credential store stops setup before sign-in", t => {
  const { stdout } = run(t, "locked");
  assert.match(stdout, /Setup failed.*unlock/i);
  assert.doesNotMatch(stdout, /Password saved|Signing you in|Setup complete!/);
});

test("a short Duo number points to the phone app that can approve it", t => {
  const { stdout } = run(t, "duo", "background");
  const [first] = JSON.parse(stdout);
  assert.match(first.content[0].text, /Duo Mobile.*enter 123 within 5 minutes/i);
  assert.doesNotMatch(first.content[0].text, /Signed in to Brightspace|654321/);
});

test("a long Duo push gives timely instructions instead of waiting silently", t => {
  const { stdout } = run(t, "duo-long", "background");
  const [first] = JSON.parse(stdout);
  assert.equal(first.isError, true);
  assert.match(first.content[0].text, /@latest auth.*terminal/);
  assert.doesNotMatch(first.content[0].text, /paused|cooldown/i);
  assert.doesNotMatch(first.content[0].text, /Signed in to Brightspace|654321/);
});

test("a held request explains the delay before the live number appears", t => {
  const { stdout } = run(t, "held");
  assert.match(stdout, /holding back a new prompt.*screen 0 finished.*Enter 73 .*Setup complete!/s);
  assert.doesNotMatch(stdout.split("screen 0 finished")[0], /Enter [0-9]|Waiting up to 5 minutes/);
});

test("automatic sign-in returns the held notice, then a fresh number", t => {
  const { stdout } = run(t, "held", "background");
  const [held, fresh, done] = JSON.parse(stdout);
  assert.match(held.content[0].text, /holding an earlier/i);
  assert.doesNotMatch(held.content[0].text, /enter 73/i);
  assert.match(fresh.content[0].text, /enter 73/i);
  assert.match(done.content[0].text, /Signed in to Brightspace/);
});

test("background sign-in does not report success if the synthetic session cannot be saved", t => {
  const { stdout } = run(t, "save-failure", "background");
  const [pending, failed] = JSON.parse(stdout);
  assert.match(pending.content[0].text, /enter 42/i);
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /unlock|credential store|keychain/i);
  assert.doesNotMatch(failed.content[0].text, /Signed in to Brightspace|enter 42/i);
});
