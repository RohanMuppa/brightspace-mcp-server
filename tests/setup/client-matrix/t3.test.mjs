import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const file = name => fileURLToPath(new URL(name, import.meta.url));
const text = answer => answer.content.map(block => block.text).join("\n");

test("T3 Code simulation hands one manual registration to new provider sessions", async t => {
  const home = mkdtempSync(join(tmpdir(), "t3-mcp-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home, USERPROFILE: home, PATH: home, TMPDIR: home,
    CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: home,
    D2L_NO_UPDATE_CHECK: "1", D2L_NOTIFY: "0",
    NODE_OPTIONS: "--import=" + new URL("provider.mjs", import.meta.url).href,
  };
  const result = spawnSync(process.execPath, [file("prepare.mjs")], {
    cwd: home, env, encoding: "utf8", timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const prepared = JSON.parse(result.stdout);
  assert.deepEqual(prepared.apps, []);
  assert.deepEqual(prepared.commands, []);
  assert.equal(prepared.next.needsHuman, true);
  assert.match(prepared.next.instructions, /terminal they can type in/);
  assert.match(prepared.next.command, /setup --url https:\/\/school.invalid --sign-in$/);

  // T3 passes these entries to providers when a session starts (https://t3.codes/docs/tools).
  const registration = result.stderr.match(/register `([^`]+)`/)?.[1];
  assert.equal(registration, "npx -y brightspace-mcp-server@latest");
  const [command, ...args] = registration.split(" ");
  const settings = { mcpServers: { brightspace: { command, args } } };
  writeFileSync(join(home, "npx"), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_SERVER" "$@"\n', { mode: 0o700 });

  for (const forms of [false, true]) {
    await t.test(forms ? "with form support" : "without forms", { timeout: 15000 }, async session => {
      const cwd = mkdtempSync(join(home, "session-"));
      const attempts = join(cwd, "attempts");
      const client = new Client({ name: "t3-provider-simulation", version: "1" }, {
        capabilities: forms ? { elicitation: { form: {} } } : {},
      });
      session.after(() => client.close());
      const prompts = [];
      if (forms) client.setRequestHandler("elicitation/create", async request => {
        prompts.push(request.params);
        return { action: "cancel" };
      });
      await client.connect(new StdioClientTransport({
        ...settings.mcpServers.brightspace, cwd, stderr: "pipe",
        env: {
          ...env, D2L_USERNAME: "student", D2L_PASSWORDLESS: "1", SCENARIO: "batch",
          TEST_NODE: process.execPath, TEST_SERVER: file("stdio.mjs"),
        },
      }));
      const call = (name, args = {}) => client.callTool({ name, arguments: args }, { timeout: 3000 });
      const info = await call("get_server_info");
      assert.equal(JSON.parse(info.content[0].text).schoolUrl, "https://school.invalid");
      assert.equal(existsSync(attempts), false);

      const answers = await Promise.all([
        call("sign_in"),
        call("get_my_courses"),
        call("get_my_grades", { courseId: 101 }),
        call("get_announcements", { courseId: 101 }),
      ]);
      for (const answer of answers) {
        assert.match(text(answer), /enter 42\b/i);
        assert.doesNotMatch(text(answer), /Signed in to Brightspace|MFA_(NUMBER|PENDING)/);
      }
      const [signIn, courses, grades, news] = answers;
      assert.notEqual(signIn.isError, true);
      assert.equal(courses.isError, true);
      assert.notEqual(grades.isError, true);
      const gradeReport = JSON.parse(grades.content[0].text);
      assert.equal(gradeReport.authPending, true);
      assert.match(gradeReport.notice, /enter 42\b/i);
      assert.notEqual(news.isError, true);
      assert.match(news.content[1].text, /enter 42\b/i);
      assert.equal(answers.filter(answer => /Show the user/.test(text(answer))).length, 1);
      assert.equal(prompts.length, 0);

      if (forms) {
        await delay(1600); // A retry after the 1.5 s window for queued calls.
        const retry = await call("sign_in");
        assert.equal(prompts.length, 1);
        assert.match(prompts[0].message, /enter 42\b/i);
        assert.deepEqual(prompts[0].requestedSchema.properties, {});
        assert.notEqual(retry.isError, true);
        assert.match(text(retry), /enter 42\b/i);
      }
      assert.equal(readFileSync(attempts, "utf8"), "1");
      const signedOut = await call("sign_out", { scope: "this_computer" });
      assert.notEqual(signedOut.isError, true);
      assert.match(text(signedOut), /cancelled/i);
      const next = await call("sign_in");
      assert.notEqual(next.isError, true);
      assert.match(text(next), /enter 73\b/i);
      assert.doesNotMatch(text(next), /enter 42\b/i);
      assert.equal(prompts.length, forms ? 1 : 0);
      assert.equal(readFileSync(attempts, "utf8"), "11");
      await call("sign_out", { scope: "this_computer" });
    });
  }
});
