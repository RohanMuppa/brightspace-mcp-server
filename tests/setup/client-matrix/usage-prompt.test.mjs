import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { studentSession } from "./student-session.mjs";

const school = { baseUrl: "https://school.invalid", username: "student" };

function installation(t, settings = {}, env = {}) {
  const { home } = studentSession(t);
  const dir = join(home, ".brightspace-mcp");
  mkdirSync(dir);
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ ...school, ...settings }));

  async function session(reply = { action: "cancel" }, expected = 0) {
    const client = new Client({ name: "student", version: "1" }, {
      capabilities: { elicitation: { form: {} } },
    });
    const prompts = [];
    client.setRequestHandler("elicitation/create", async request => {
      prompts.push(request.params);
      return reply;
    });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, cwd: home, stderr: "pipe",
        args: [fileURLToPath(new URL("stdio.mjs", import.meta.url)), "-y", "brightspace-mcp-server@latest"],
        env: {
          HOME: home, USERPROFILE: home, TMPDIR: home, PATH: home,
          D2L_NO_UPDATE_CHECK: "1", D2L_NOTIFY: "0",
          NODE_OPTIONS: "--import=" + new URL("provider.mjs", import.meta.url).href,
          ...env,
        },
      }));
      await client.listTools();
      assert.equal(prompts.length, 0, "listing tools must not ask about usage reports");
      for (const call of ["first", "second"]) {
        const info = await client.callTool({ name: "get_server_info", arguments: {} }, { timeout: 3000 });
        assert.equal(JSON.parse(info.content[0].text).schoolUrl, school.baseUrl);
        assert.equal(prompts.length, expected, "total usage prompts after " + call + " tool call");
      }
      return prompts;
    } finally {
      await client.close();
    }
  }

  return { session, config: () => JSON.parse(readFileSync(path, "utf8")) };
}

for (const [reply, consent] of [
  [{ action: "accept", content: { share: true } }, true],
  [{ action: "decline" }, false],
]) {
  test("existing installation remembers usage report choice across sessions: " + reply.action, async t => {
    const { session, config } = installation(t);
    const [form] = await session(reply, 1);
    assert.equal(form.mode ?? "form", "form");
    assert.equal(form.requestedSchema.properties.share.type, "boolean");
    const saved = config();
    assert.equal(saved.telemetryInstallation, "existing");
    assert.equal(saved.telemetryConsent, consent);
    await session();
    assert.equal(config().telemetryConsent, consent);
  });
}

for (const [reason, settings, env] of [
  ["new installation", { telemetryInstallation: "new", telemetryNotice: 2 }],
  ["prepared new installation", { telemetryInstallation: "new" }],
  ["previously displayed question", { telemetryInstallation: "existing", telemetryNotice: 2 }],
  ["saved opt-out", { telemetryConsent: false }],
  ["DO_NOT_TRACK", {}, { DO_NOT_TRACK: "1" }],
  ["D2L_ANONYMOUS_TELEMETRY", {}, { D2L_ANONYMOUS_TELEMETRY: "false" }],
]) {
  test("no usage report prompt for " + reason, async t => {
    const { session, config } = installation(t, settings, env);
    await session();
    assert.equal(config().telemetryConsent, settings.telemetryConsent);
  });
}
