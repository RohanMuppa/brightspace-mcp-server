import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { studentSession } from "./student-session.mjs";
import { toolFixtures } from "./tool-fixtures.mjs";

const options = { timeout: 35000 };
const request = { timeout: 10000 };

async function signedOut(t) {
  const session = studentSession(t);
  const client = await session.connect();
  return { ...session, client };
}

test("signed-out fixtures cover the registered catalog", options, async t => {
  const { client, tools, attempts } = await signedOut(t);
  const catalog = await client.listTools({}, request);
  const excluded = ["get_server_info", "sign_in", "sign_out"];
  assert.deepEqual(catalog.tools.map(tool => tool.name).sort(), [...Object.keys(tools), ...excluded].sort());
  assert.equal(existsSync(attempts), false);
});

// These tools preserve a list or object even when the requested course could not be read.
const pendingLists = ["get_announcements", "get_calendar_events", "get_upcoming_due_dates"];
const pendingFields = {
  get_my_grades: "grades",
  get_assignments: "assignments",
  get_roster: "users",
  export_due_dates_calendar: "items",
};

function checkPending(name, args, answer) {
  const blocks = answer.content.map(block => {
    assert.equal(block.type, "text", name);
    return block.text;
  });
  const text = blocks.join("\n");
  assert.match(text, /enter 42\b/i, name + " returned " + text);
  assert.doesNotMatch(text, /enter (?!42\b)\d+|MFA_(NUMBER|PENDING)|Signed in to Brightspace/i);
  assert.doesNotMatch(text, /\b(?:saved|downloaded|exported)(?: successfully)? to\b/i);
  if (name === "download_course_files") {
    assert.match(text, /^Open Microsoft Authenticator or Duo Mobile and enter 42\b/i);
    assert.doesNotMatch(text, /\b0 (?:downloaded|files would be downloaded)\b/i);
  }

  const field = name === "get_announcements" && args.modifiedSince ? "announcements" : pendingFields[name];
  let notice = blocks[0];
  if (args.courseId && (field || pendingLists.includes(name))) {
    assert.notEqual(answer.isError, true, name);
    const data = JSON.parse(blocks[0]);
    if (field) {
      assert.equal(data.authPending, true, name);
      assert.deepEqual(data[field], [], name);
      notice = data.notice;
    } else {
      assert.deepEqual(data, [], name);
      notice = blocks[1];
      if (name !== "get_announcements") assert.ok(notice.includes(String(args.courseId)), name);
    }
    if (name === "export_due_dates_calendar") {
      assert.equal(data.complete, false);
      assert.equal(data.exported, false);
      assert.equal(data.path, undefined);
      assert.equal(data.fileName, undefined);
      assert.deepEqual(data.unavailableCourseIds, [args.courseId]);
      notice = blocks[1];
      assert.match(notice, /no file was written/i);
    }
    if (name === "get_announcements") {
      const { pagination } = args.modifiedSince ? data : JSON.parse(blocks[2]);
      assert.equal(pagination.coverageComplete, false);
      assert.equal(pagination.total, null);
      assert.deepEqual(pagination.unavailableCourseIds, [args.courseId]);
    }
    assert.match(notice, /could not be (?:fetched|read) yet/i, name);
  } else {
    assert.equal(answer.isError, true, name + " returned " + text);
  }
  assert.match(notice, /enter 42\b.*(?:show|tell) the user.*before you make any other tool call/is, name);
  return notice;
}

async function checkCalls({ client, attempts, home, downloadPath }, calls) {
  const results = await Promise.all(Object.entries(calls).map(async ([name, args]) => {
    const answer = await client.callTool({ name, arguments: args }, request);
    return { name, args, answer };
  }));
  assert.deepEqual(readdirSync(downloadPath), []);
  assert.equal(existsSync(join(home, ".brightspace-mcp", "saved-topics.json")), false);
  const notices = results.map(({ name, args, answer }) => checkPending(name, args, answer));
  const full = notices.filter(notice => /call this tool again right away/i.test(notice));
  assert.equal(full.length, 1, "One answer should give the full retry instructions for " + Object.keys(calls).join(", "));
  assert.equal(readFileSync(attempts, "utf8"), "1");
}

for (const name of Object.keys(toolFixtures())) {
  test("signed-out first call to " + name, options, async t => {
    const session = await signedOut(t);
    await checkCalls(session, { [name]: session.tools[name] });
  });
}

test("signed-out download_file for a linked course handout", options, async t => {
  const session = await signedOut(t);
  const { courseId, downloadPath } = session.tools.download_file;
  await checkCalls(session, { download_file: { courseId, downloadPath, coursePath: "Notes/Week 2.pdf" } });
});

test("signed-out course download preview cannot count files before approval", options, async t => {
  const session = await signedOut(t);
  await checkCalls(session, { download_course_files: { ...session.tools.download_course_files, dryRun: true } });
});

test("signed-out requests across courses report that enrollments could not be read", options, async t => {
  const session = await signedOut(t);
  await checkCalls(session, {
    get_my_grades: {}, get_assignments: {}, get_upcoming_due_dates: {}, get_calendar_events: {},
    get_announcements: {}, get_available_groups: {}, export_due_dates_calendar: {},
  });
});

test("signed-out filtered announcements and full roster keep their pending notices", options, async t => {
  const session = await signedOut(t);
  await checkCalls(session, {
    get_announcements: { ...session.tools.get_announcements, modifiedSince: "2026-01-01T00:00:00Z" },
    get_roster: { ...session.tools.get_roster, includeStudents: true },
  });
});
