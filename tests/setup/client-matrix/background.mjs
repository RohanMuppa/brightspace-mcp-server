import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { AuthRunner } from "../../../build/auth/auth-runner.js";
import { registerSignIn } from "../../../build/tools/sign-in.js";
import { loadConfig } from "../../../build/utils/config.js";
import { TokenManager } from "../../../build/auth/token-manager.js";

const config = await loadConfig();
const runner = new AuthRunner({ sessionDir: config.sessionDir });
const tokens = new TokenManager({ sessionDir: config.sessionDir, baseUrl: config.baseUrl });
const server = new McpServer({ name: "test-server", version: "1" });
registerSignIn(server, {
  baseUrl: process.env.D2L_BASE_URL, username: "student", password: "fake", headless: true,
}, tokens, runner);
const client = new Client({ name: "test-client", version: "1" });
const [chat, tools] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(tools), client.connect(chat)]);

const answers = [];
let now = Date.now();
Date.now = () => now;
try {
  const steps = {
    duo: [[]], "duo-long": [[]],
    push: [[], [0]], "save-failure": [[], [0]],
    held: [[], [0], [1]],
  }[process.env.SCENARIO] ?? [[], [0], [1, 2], [3]];
  for (const proceed of steps) {
    now += 2000; // A follow-up after the queued sibling window.
    const answer = client.callTool({ name: "sign_in", arguments: {} }, { timeout: 3000 });
    for (const screen of proceed) writeFileSync("advance-" + screen, "");
    const reply = await answer;
    const reportedSuccess = /Signed in to Brightspace/.test(reply.content[0].text);
    assert.equal((await tokens.getToken())?.accessToken === "synthetic-session", reportedSuccess);
    answers.push(reply);
  }
  console.log(JSON.stringify(answers));
} finally {
  if (runner.busy()) await runner.cancel();
  await client.close();
  await server.close();
}
