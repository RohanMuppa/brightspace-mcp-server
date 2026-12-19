import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { studentSession } from "./student-session.mjs";

const school = { baseUrl: "https://school.invalid", username: "student" };

function installation(t, settings) {
  const { home } = studentSession(t);
  const dir = join(home, ".brightspace-mcp");
  mkdirSync(dir);
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ ...school, ...settings }));

  async function session() {
    const client = new Client({ name: "student", version: "1" }, {
      capabilities: { elicitation: { form: {} } },
    });
    const prompts = [];
    client.setRequestHandler("elicitation/create", async request => {
      prompts.push(request.params);
      return { action: "cancel" };
    });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, cwd: home, stderr: "pipe",
        args: [fileURLToPath(new URL("stdio.mjs", import.meta.url)), "-y", "brightspace-mcp-server@latest"],
        env: {
          HOME: home, USERPROFILE: home, TMPDIR: home, PATH: home,
          D2L_NO_UPDATE_CHECK: "1", D2L_NOTIFY: "0",
          NODE_OPTIONS: "--import=" + new URL("provider.mjs", import.meta.url).href,
        },
      }));
      await client.listTools();
      for (let call = 0; call < 2; call++) {
        const info = await client.callTool({ name: "get_server_info", arguments: {} }, { timeout: 3000 });
        assert.equal(JSON.parse(info.content[0].text).schoolUrl, school.baseUrl);
      }
      assert.deepEqual(prompts, []);
    } finally {
      await client.close();
    }
  }

  return { session, config: () => JSON.parse(readFileSync(path, "utf8")) };
}

for (const [reason, settings] of [
  ["settings with no answer", {}],
  ["the original notice", { telemetryNotice: 1 }],
  ["a new installation", { telemetryInstallation: "new", telemetryNotice: 2 }],
  ["a saved no", { telemetryConsent: false }],
]) {
  test("an app that supports forms is never asked about usage reports, with " + reason, async t => {
    const { session, config } = installation(t, settings);
    await session();
    assert.deepEqual(config(), { ...school, ...settings });
  });
}
