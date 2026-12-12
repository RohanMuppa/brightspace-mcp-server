import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { toolFixtures } from "./tool-fixtures.mjs";

// Multiple connections to the same home represent different apps on one computer.
export function studentSession(t, scenario = "batch", { shared = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "student-"));
  const downloadPath = join(home, "study notes");
  mkdirSync(downloadPath);
  const clients = [];
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  async function connect({ elapsedMs = 0 } = {}) {
    const client = new Client({ name: "student", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: home, stderr: "pipe",
      args: [fileURLToPath(new URL("stdio.mjs", import.meta.url)), "-y", "brightspace-mcp-server@latest"],
      env: {
        HOME: home, USERPROFILE: home, TMPDIR: home, PATH: home, CODEX_HOME: join(home, ".codex"),
        D2L_BASE_URL: "https://school.invalid", D2L_USERNAME: "student", D2L_PASSWORDLESS: "1",
        D2L_NO_UPDATE_CHECK: "1", D2L_NOTIFY: "0", SCENARIO: scenario,
        NODE_OPTIONS: "--import=" + new URL("provider.mjs", import.meta.url).href,
        TEST_ELAPSED_MS: String(elapsedMs),
        ...(shared ? { TEST_SHARED_HOME: "1" } : {}),
      },
    }), { timeout: 20000 });
    return client;
  }

  return { connect, home, downloadPath, tools: toolFixtures(downloadPath), attempts: join(home, "attempts") };
}
