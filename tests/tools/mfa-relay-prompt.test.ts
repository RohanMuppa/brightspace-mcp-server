import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { currentApprovalPrompt, relayMfaChallenges, type RelayMfaOptions } from "../../src/tools/mfa-relay.js";

type Action = "accept" | "decline" | "cancel";
type Ask = { message: string; requestedSchema: unknown };

/**
 * The prompt a tool call gets from relayMfaChallenges, against a real SDK
 * client over an in-memory pair. The client's declared capability and what
 * its user does with the prompt are the variables.
 */
describe("the approval prompt on a tool call", () => {
  let client: Client;

  /**
   * A tool that reads the call's prompt the way the re-auth hook does and
   * reports what came back.
   */
  async function connect(
    declare: Record<string, unknown> | undefined,
    answer: (ask: Ask) => { action: Action },
    options: RelayMfaOptions = {},
  ) {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    relayMfaChallenges(server, options);
    server.registerTool("prompted", { description: "test", inputSchema: {} }, async () => {
      const prompt = currentApprovalPrompt();
      if (!prompt) return { content: [{ type: "text" as const, text: "no prompt" }] };
      const accepted = await prompt.ask("57", new AbortController().signal).catch(() => "failed");
      return { content: [{ type: "text" as const, text: `accepted: ${accepted}` }] };
    });
    client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: declare ? { elicitation: declare } : {} });
    const asked: Ask[] = [];
    if (declare) {
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        asked.push(request.params as Ask);
        return answer(request.params as Ask);
      });
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return asked;
  }

  const call = async () => ((await client.callTool({ name: "prompted", arguments: {} })).content as Array<{ text: string }>)[0].text;

  afterEach(async () => { await client?.close(); });

  it("asks the client that made the call, with the number and no fields", async () => {
    const asked = await connect({ form: {} }, () => ({ action: "accept" }));
    expect(await call()).toBe("accepted: true");
    expect(asked).toHaveLength(1);
    expect(asked[0].message).toBe("Open Microsoft Authenticator and enter 57, then accept this prompt to continue.");
    expect(asked[0].requestedSchema).toEqual({ type: "object", properties: {} });
  });

  it("treats an empty elicitation capability as form mode", async () => {
    await connect({}, () => ({ action: "accept" }));
    expect(await call()).toBe("accepted: true");
  });

  it.each(["decline", "cancel"] as const)("reports a %s as not accepted", async (action) => {
    await connect({ form: {} }, () => ({ action }));
    expect(await call()).toBe("accepted: false");
  });

  it("reports a client that errors as a failure the caller treats as not accepted", async () => {
    await connect({ form: {} }, () => { throw new Error("no dialog available"); });
    expect(await call()).toBe("accepted: failed");
  });

  it("offers no prompt to a client that did not declare elicitation", async () => {
    await connect(undefined, () => ({ action: "accept" }));
    expect(await call()).toBe("no prompt");
  });

  it("offers no prompt to a client that declared URL mode only", async () => {
    await connect({ url: {} }, () => ({ action: "accept" }));
    expect(await call()).toBe("no prompt");
  });

  it("uses the capabilities it was given when the server never saw the client connect", async () => {
    // What the shared runtime does: the relay's header stands in for initialize.
    await connect(undefined, () => ({ action: "accept" }), { clientCapabilities: { elicitation: { form: {} } } });
    expect(await call()).toBe("accepted: failed");
    // The prompt exists (it was sent; this client simply cannot answer one).
  });

  it("offers no prompt outside a tool call", () => {
    expect(currentApprovalPrompt()).toBeUndefined();
  });
});
