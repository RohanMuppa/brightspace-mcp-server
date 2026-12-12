import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { studentSession } from "./student-session.mjs";

const file = name => fileURLToPath(new URL(name, import.meta.url));
const groups = JSON.parse(readFileSync(file("student-prompts.json"), "utf8"));

// The host has already identified the course, assignment, topic and destination.
// These are the calls that can run together before any of them returns.
const batches = groups.filter(({ tools }) => tools.length > 1);
for (const { tools, prompts, allCourses } of batches) {
  test("Signed-out batch: " + prompts[0], { timeout: 35000 }, async t => {
    const { connect, home, downloadPath: study, tools: fixtures } = studentSession(t);
    writeFileSync(join(study, "Week 2.pdf"), "my existing annotations");
    const client = await connect();
    const call = (name, args) => client.callTool({ name, arguments: args }, { timeout: 10000 });
    fixtures.download_file.customFilename = "Week 2.pdf";
    const replies = await Promise.all(tools.map(name => call(name, allCourses ? {} : fixtures[name])));
    const texts = replies.map(reply => reply.content.map(block => block.text).join("\n"));
    for (const [i, text] of texts.entries()) {
      assert.match(text, /enter 42 within 5 minutes/i, tools[i] + ": " + text);
      assert.doesNotMatch(text, /MFA_NUMBER|MFA_PENDING|Signed in to Brightspace|successfully downloaded/i);
    }
    assert.equal(texts.filter(text => text.includes("Show the user")).length, 1, JSON.stringify(texts));
    assert.equal(readFileSync(join(home, "attempts"), "utf8"), "1");
    assert.deepEqual(readdirSync(study), ["Week 2.pdf"]);
    assert.equal(readFileSync(join(study, "Week 2.pdf"), "utf8"), "my existing annotations");
    const cancel = await call("sign_out", { scope: "this_computer" });
    assert.match(cancel.content[0].text, /cancelled/i);
  });
}

// Tool selection belongs to the host model. Compare its choices separately from
// the MCP responses above. Never give it the answer key or run generated code.
const model = process.env.BRIGHTSPACE_TEST_MLX_MODEL;
if (model) test("Offline student language", { timeout: 600_000 }, async t => {
  const { connect, home } = studentSession(t);
  const client = await connect();
  const { tools } = await client.listTools();
  const catalog = tools.map(({ name, description }) => [name, description]);
  const cases = groups.flatMap(({ tools, prompts }) => prompts.map(prompt => ({ prompt, tools })));
  const result = spawnSync(process.env.PYTHON_TEST_BIN ?? "python3", [file("select-tools.py"), model], {
    input: JSON.stringify([catalog, cases.map(c => c.prompt)]), encoding: "utf8",
    env: { HOME: home, PATH: "/usr/bin:/bin", HF_HUB_OFFLINE: "1", TOKENIZERS_PARALLELISM: "false" },
    timeout: 540_000, killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const answers = result.stdout.trim().split("\n");
  assert.equal(answers.length, cases.length);
  for (const [i, { prompt, tools }] of cases.entries()) {
    await t.test(prompt, () => {
      const plan = JSON.parse(JSON.parse(answers[i]));
      assert.deepEqual(plan.toSorted(), tools.toSorted());
    });
  }
});
