import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { studentSession } from "./student-session.mjs";

// Exercise the installed Codex MCP client offline. No model turn is started.
test("Codex app-server presents a single form and returns both tool results", { timeout: 30000 }, async t => {
  const { home } = studentSession(t);
  const codex = join(home, ".codex");
  mkdirSync(codex);
  mkdirSync(join(home, ".brightspace-mcp"));
  const settings = join(home, ".brightspace-mcp/config.json");
  writeFileSync(settings, JSON.stringify({ baseUrl: "https://school.invalid", username: "student" }));
  const file = name => fileURLToPath(new URL(name, import.meta.url));
  writeFileSync(join(codex, "config.toml"), [
    "[mcp_servers.brightspace]",
    "command = " + JSON.stringify(process.execPath),
    "args = " + JSON.stringify([file("stdio.mjs"), "-y", "brightspace-mcp-server@latest"]),
    "[mcp_servers.brightspace.env]",
    "HOME = " + JSON.stringify(home),
    "NODE_OPTIONS = " + JSON.stringify("--import=" + new URL("provider.mjs", import.meta.url).href),
  ].join("\n"));
  const child = spawn(process.env.CODEX_TEST_BIN, ["app-server"], {
    cwd: home, env: { HOME: home, CODEX_HOME: codex, TMPDIR: home, PATH: "/usr/bin:/bin" },
  });
  t.after(() => child.kill());
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = data => child.stdin.write(JSON.stringify(data) + "\n");
  let prompts = 0;
  async function request(id, method, params) {
    send({ id, method, params });
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, "Codex exited during " + method);
      const msg = JSON.parse(line.value);
      if (msg.method === "mcpServer/elicitation/request") {
        prompts++;
        assert.match(msg.params.message, /usage reports/);
        assert.equal(msg.params.requestedSchema.properties.share.default, false);
        send({ id: msg.id, result: { action: "accept", content: { share: true }, _meta: null } });
      } else if (msg.id === id && !msg.method) {
        assert.equal(msg.error, undefined, JSON.stringify(msg.error));
        return msg.result;
      }
    }
  }
  await request(1, "initialize", { clientInfo: { name: "fixture", version: "1" }, capabilities: { experimentalApi: true } });
  send({ method: "initialized" });
  const { thread } = await request(2, "thread/start", { cwd: home, ephemeral: true });
  assert.equal(prompts, 0);
  for (const id of [3, 4]) {
    const answer = await request(id, "mcpServer/tool/call", { threadId: thread.id, server: "brightspace", tool: "get_server_info", arguments: {} });
    assert.match(JSON.stringify(answer), /school\.invalid/);
    assert.equal(prompts, 1);
  }
  assert.equal(JSON.parse(readFileSync(settings, "utf8")).telemetryConsent, true);
});
