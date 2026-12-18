import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { AppConfig } from "../../src/types/index.js";

export const authConfig = (sessionDir: string, overrides: Partial<AppConfig> = {}): AppConfig => ({
  baseUrl: "https://school.example",
  sessionDir,
  tokenTtl: 3600,
  headless: true,
  username: "student42",
  password: "hunter2-secret",
  courseFilter: { activeOnly: true },
  ...overrides,
});

export async function withClient<T>(
  testName: string,
  register: (server: McpServer) => void,
  use: (client: Client) => Promise<T>,
) {
  const server = new McpServer({ name: testName, version: "1" });
  register(server);
  const client = new Client({ name: testName, version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return await use(client);
  } finally {
    await client.close();
    await server.close();
  }
}

/** Read one tool's advertised schema over MCP, then close both ends of the connection. */
export function listedTool(name: string, register: (server: McpServer) => void) {
  return withClient(name, register, async client => (await client.listTools()).tools.find(tool => tool.name === name)!);
}

export function authTool(
  name: "sign_in" | "sign_out",
  register: (server: McpServer) => void,
  testName = name === "sign_in" ? "sign-in-test" : "sign-out-test",
) {
  const use = <T>(callback: (client: Client) => Promise<T>) => withClient(testName, register, callback);

  return {
    listed: () => use(async client => (await client.listTools()).tools.find(tool => tool.name === name)!),
    call: (args?: Record<string, unknown>) => use(async client => {
      const result = await client.callTool({ name, ...(args ? { arguments: args } : {}) });
      const text = (result.content as Array<{ text: string }>)[0].text;
      return { result, text, isError: result.isError === true, fields: result.structuredContent };
    }),
  };
}
