import assert from "node:assert/strict";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createMcpServer, createRuntime } from "../../../build/server.js";
import { loadConfig } from "../../../build/utils/config.js";

assert.deepEqual(process.argv.slice(2), ["-y", "brightspace-mcp-server@latest"]);
const config = await loadConfig();
assert.equal(config.baseUrl, "https://school.invalid");
globalThis.fetch = async (url, options) => {
  assert.equal(options?.method ?? "GET", "GET");
  assert.equal(url, "https://school.invalid/d2l/api/versions/");
  return Response.json([
    { ProductCode: "lp", LatestVersion: "1.56" },
    { ProductCode: "le", LatestVersion: "1.91" },
  ]);
};

const runtime = createRuntime(config, "test");
process.stdin.once("end", () => runtime.authRunner.cancel());
await createMcpServer(runtime).connect(new StdioServerTransport());
