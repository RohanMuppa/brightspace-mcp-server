import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { registerGetServerInfo } from "../../src/tools/get-server-info.js";
import { registerSignOut } from "../../src/tools/sign-out.js";

/**
 * MCP lets a client leave `arguments` off a tools/call (and a prompts/get)
 * entirely. SDK v1.26 through v1.31 rejected that for every tool whose inputs
 * are all optional (get_server_info, sign_out, get_my_courses, ...), and this
 * server patched it. SDK v2 reads a missing value as `{}` itself, so nothing
 * here patches anything: these tests pin that the behaviour survives, and
 * fail if a later SDK stops doing it.
 */

let client: Client | undefined;
let server: McpServer | undefined;

afterEach(async () => {
  await client?.close();
  await server?.close();
  client = server = undefined;
});

async function connect(register: (server: McpServer) => void) {
  server = new McpServer({ name: "omitted-arguments-test", version: "1" });
  register(server);
  client = new Client({ name: "omitted-arguments-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const firstText = (result: { content?: unknown }) => (result.content as Array<{ text: string }>)[0].text;

describe("a call with no arguments", () => {
  it("answers a tools/call with no arguments for a tool that takes none", async () => {
    const c = await connect((s) =>
      s.registerTool("ping", { inputSchema: z.object({}) }, async () => ({
        content: [{ type: "text" as const, text: "pong" }],
      })),
    );
    const result = await c.callTool({ name: "ping" });
    expect(result.isError).not.toBe(true);
    expect(firstText(result)).toBe("pong");
  });

  it("answers a tools/call with no arguments for a tool whose inputs are all optional", async () => {
    const c = await connect((s) =>
      s.registerTool(
        "all_optional",
        { inputSchema: z.object({ limit: z.number().optional() }) },
        async (args) => ({ content: [{ type: "text" as const, text: JSON.stringify(args) }] }),
      ),
    );
    expect(firstText(await c.callTool({ name: "all_optional" }))).toBe("{}");
  });

  it("answers the real no-argument tools when the client omits arguments", async () => {
    const c = await connect((s) => {
      registerGetServerInfo(s, {} as never, "1.0.0", { stats: () => ({}) } as never, async () => null);
      registerSignOut(s, { envAccessToken: "pasted" } as never, { clearCache() {} }, { forgetSession() {} });
    });
    const info = await c.callTool({ name: "get_server_info" });
    expect(info.isError).not.toBe(true);
    expect(firstText(info)).not.toMatch(/Input validation error/);
    const signOut = await c.callTool({ name: "sign_out" });
    expect(firstText(signOut)).toMatch(/^Nothing was signed out/);
  });

  it("still passes arguments the client did send through untouched", async () => {
    const c = await connect((s) =>
      s.registerTool("echo", { inputSchema: z.object({ word: z.string() }) }, async ({ word }) => ({
        content: [{ type: "text" as const, text: word }],
      })),
    );
    expect(firstText(await c.callTool({ name: "echo", arguments: { word: "hi" } }))).toBe("hi");
  });

  it("still rejects an omitted arguments object when the tool has a required field", async () => {
    const c = await connect((s) =>
      s.registerTool("needs_word", { inputSchema: z.object({ word: z.string() }) }, async ({ word }) => ({
        content: [{ type: "text" as const, text: word }],
      })),
    );
    const outcome = await c.callTool({ name: "needs_word" }).then(
      (result) => (result.isError ? firstText(result) : "accepted"),
      (error: unknown) => String(error),
    );
    expect(outcome).toMatch(/word/);
    expect(outcome).not.toBe("accepted");
  });

  it("serves a prompt with declared optional arguments when the client omits them", async () => {
    const c = await connect((s) =>
      s.registerPrompt(
        "planner",
        { argsSchema: { days: z.coerce.number().optional() } },
        async (args) => ({
          messages: [{ role: "user" as const, content: { type: "text" as const, text: `days=${args?.days ?? 7}` } }],
        }),
      ),
    );
    const result = await c.getPrompt({ name: "planner" });
    expect((result.messages[0].content as { text: string }).text).toBe("days=7");
  });
});
