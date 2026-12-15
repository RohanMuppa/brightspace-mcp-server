import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { studentSession } from "./student-session.mjs";

test("approval changes for grades, the essay rubric and a file before sign-in", { timeout: 30000 }, mixedRequests);
test("approval changes when a plain push expires and another client retries before and after cooldown", { timeout: 20000 }, plainPush);
test("sign_in sends a new prompt while other tools are still paused after a missed one", { timeout: 20000 }, askedToSignIn);
test("approval changes across two clients after one cancels", { timeout: 20000 }, twoClients);
test("approval changes while a second client relays an earlier number", { timeout: 20000 }, changedWhileRelaying);

const tools = ["get_my_grades", "get_assignment_rubric", "download_file", "get_assignments", "get_announcements"];

function student(t, scenario) {
  const session = studentSession(t, scenario, { shared: !scenario.endsWith("timeout") });
  const { home, downloadPath, tools: requests } = session;
  const { courseId, assignmentId } = requests.get_assignment_rubric;
  if (scenario === "timeout") {
    requests.download_file = {
      courseId, folderId: assignmentId, fileId: 707, source: "assignmentAttachment",
      downloadPath, customFilename: "Essay instructions.pdf",
    };
  }

  async function connect(options) {
    const client = await session.connect(options);
    async function ask(name) {
      const answer = await client.callTool({ name, arguments: requests[name] }, { timeout: 10000 });
      assert.deepEqual(readdirSync(downloadPath), []);
      assert.equal(existsSync(join(home, ".brightspace-mcp/saved-topics.json")), false);
      return notice(name, answer, courseId);
    }
    async function retry(name, screens, beforeChange) {
      await delay(1600); // A retry arrives after the 1.5 s window for queued calls.
      await beforeChange?.();
      const answer = ask(name);
      for (const screen of screens) writeFileSync(join(home, "advance-" + screen), "");
      return answer;
    }
    async function signIn() {
      const answer = await client.callTool({ name: "sign_in", arguments: {} }, { timeout: 10000 });
      return answer.content[0].text;
    }
    async function cancel() {
      const result = await client.callTool({ name: "sign_out", arguments: { scope: "this_computer" } }, { timeout: 10000 });
      assert.notEqual(result.isError, true);
      assert.match(result.content[0].text, /cancelled/i);
    }
    return { ask, retry, signIn, cancel };
  }
  return { connect, holdScreen: screen => rmSync(join(home, "advance-" + screen)), attempts: () => readFileSync(join(home, "attempts"), "utf8") };
}

function notice(name, answer, courseId) {
  const blocks = answer.content.map(block => {
    assert.equal(block.type, "text", name);
    return block.text;
  });
  assert.doesNotMatch(blocks.join("\n"), /Signed in to Brightspace|MFA_(NUMBER|PENDING)|"rubrics"|"success":true/i);
  assert.equal(blocks.length, name === "get_announcements" ? 3 : 1, name);
  if (name === "get_my_grades" || name === "get_assignments") {
    assert.notEqual(answer.isError, true, blocks[0]);
    const report = JSON.parse(blocks[0]);
    assert.equal(report.courseId, courseId);
    assert.equal(report.authPending, true);
    assert.deepEqual(report[name === "get_my_grades" ? "grades" : "assignments"], []);
    assert.match(report.notice, /could not be fetched/i);
    return report.notice;
  }
  if (name === "get_announcements") {
    assert.notEqual(answer.isError, true, blocks[0]);
    assert.deepEqual(JSON.parse(blocks[0]), []);
    const { pagination } = JSON.parse(blocks[2]);
    assert.equal(pagination.coverageComplete, false);
    assert.equal(pagination.total, null);
    assert.deepEqual(pagination.unavailableCourseIds, [courseId]);
    return blocks[1];
  }
  assert.equal(answer.isError, true, blocks[0]);
  if (/enter \d+/.test(blocks[0])) assert.match(blocks[0], /^Open .*enter \d+/i);
  return blocks[0];
}

function checkNumber(message, number) {
  assert.match(message, new RegExp("enter " + number + "\\b", "i"));
  assert.deepEqual(message.match(/\b(?:42|73|09|99)\b/g), [number], message);
}

function checkPush(message) {
  assert.match(message, /Approve .*phone/i);
  assert.doesNotMatch(message, /enter (?:\d+|null)|\b(?:42|73)\b/i);
}

function checkTimeout(message) {
  assert.match(message, /paused.*no prompt.*@latest auth.*terminal/is);
  assert.doesNotMatch(message, /\b(?:42|73)\b|enter \d+|again right away/i);
}

async function mixedRequests(t) {
  const { ask, retry } = await student(t, "timeout").connect();
  const push = await Promise.all(tools.map(ask));
  push.forEach(checkPush);
  assert.equal(push.filter(message => /again right away/.test(message)).length, 1, push.join("\n"));

  // The provider cannot leave the current screen until the next retry.
  for (const [first, screens, number] of [
    ["get_my_grades", [0], "42"],
    ["get_assignment_rubric", [1, 2], "73"],
  ]) {
    const latest = await retry(first, screens);
    checkNumber(latest, number);
    assert.match(latest, /Show the user.*again right away/is);
    for (const name of tools) {
      if (name !== first) checkNumber(await ask(name), number);
    }
  }
  checkTimeout(await retry("download_file", [3]));
}

async function plainPush(t) {
  const { connect, attempts } = student(t, "push-timeout");
  const { ask, retry } = await connect();
  checkPush(await ask("download_file"));
  checkPush(await ask("get_assignment_rubric"));
  checkTimeout(await retry("get_my_grades", [0]));
  const other = await connect();
  checkTimeout(await other.ask("get_assignment_rubric"));
  assert.equal(attempts(), "1");
  const later = await connect({ elapsedMs: 301000 });
  checkNumber(await later.ask("download_file"), "73");
  assert.equal(attempts(), "11");
}

async function askedToSignIn(t) {
  const { connect, attempts, holdScreen } = student(t, "push-timeout");
  const { ask, retry, signIn } = await connect();
  checkPush(await ask("download_file"));
  checkTimeout(await retry("get_my_grades", [0]));
  holdScreen(0); // Keep the next prompt open, as a phone does.
  const asked = await signIn();
  assert.doesNotMatch(asked, /paused/i);
  checkPush(asked);
  assert.equal(attempts(), "11");
  // Another app joins the prompt that is still open. Nothing more is sent.
  const other = await connect();
  checkPush(await other.signIn());
  checkPush(await other.ask("get_assignment_rubric"));
  assert.equal(attempts(), "11");
}

async function twoClients(t) {
  const { connect, attempts } = student(t, "batch");
  const [first, second] = await Promise.all([connect(), connect()]);
  checkNumber(await first.ask("get_assignment_rubric"), "42");
  const replies = await Promise.all([second.ask("download_file"), second.ask("get_my_grades")]);
  for (const message of replies) checkNumber(message, "42");
  assert.equal(attempts(), "1");
  await first.cancel();
  checkNumber(await second.ask("get_assignment_rubric"), "73");
  assert.equal(attempts(), "11");
}

async function changedWhileRelaying(t) {
  const { connect } = student(t, "passwordless");
  const [first, second] = await Promise.all([connect(), connect()]);
  checkNumber(await first.ask("get_assignment_rubric"), "09");
  const fresh = await first.retry("download_file", [0], async () => {
    checkNumber(await second.ask("get_my_grades"), "09");
  });
  checkNumber(fresh, "99");
  checkNumber(await second.ask("get_assignment_rubric"), "99");
}
