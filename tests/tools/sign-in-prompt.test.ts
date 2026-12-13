import { describe, expect, it, vi, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";

import { registerSignIn } from "../../src/tools/sign-in.js";
import { relayMfaChallenges } from "../../src/tools/mfa-relay.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * sign_in with a client that can show a prompt, called again after an answer
 * carried the number: the number goes to the prompt and the call waits,
 * instead of answering "approve it and call again". A window the user is
 * already typing in never gets a prompt.
 */
const config: AppConfig = {
  baseUrl: "https://school.example",
  sessionDir: "/tmp/sign-in-prompt-test",
  tokenTtl: 3600,
  headless: true,
  username: "student42",
  password: "hunter2-secret",
  courseFilter: { activeOnly: true },
};

describe("sign_in with an approval prompt", () => {
  let client: Client;
  afterEach(async () => { await client?.close(); });

  async function signIn(options: { capabilities: Record<string, unknown>; action: "accept" | "decline"; phoneApproved?: boolean; args?: Record<string, unknown>; password?: boolean; firstCall?: boolean }) {
    // The sign-in is waiting on 57, which an earlier answer already carried
    // (unless this is the first call); the join is what an approval ends.
    const number = new AuthProcessError("mfaPending", "Open Microsoft Authenticator or Duo Mobile and enter 57 within 5 minutes, then try again.", "57");
    const run = vi.fn().mockRejectedValue(number);
    const toldApproval = vi.fn(() => (options.firstCall ? undefined : number));
    // Declining does not approve anything: the sign-in is still waiting on the phone.
    const joinApproval = vi.fn(() => (options.phoneApproved === false ? new Promise<boolean>(() => {}) : Promise.resolve(true)));
    const server = new McpServer({ name: "t", version: "1" });
    relayMfaChallenges(server);
    registerSignIn(
      server,
      options.password === false ? { ...config, password: undefined } : config,
      { getToken: async () => joinApproval.mock.calls.length ? { accessToken: "synthetic" } : null, isValid: () => true } as never,
      { run, busy: () => false, requestVisibleBrowser: vi.fn(), joinApproval, toldApproval } as never,
    );
    client = new Client({ name: "t", version: "1" }, { capabilities: options.capabilities });
    const asked: string[] = [];
    if (options.capabilities.elicitation) {
      client.setRequestHandler("elicitation/create", async (request) => {
        asked.push(request.params.message);
        return { action: options.action };
      });
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const result = await client.callTool({ name: "sign_in", arguments: options.args ?? {} });
    return { text: (result.content as Array<{ text: string }>)[0].text, asked, run, joinApproval };
  }

  it("waits for the approval and answers that it signed in", async () => {
    const { text, asked, run, joinApproval } = await signIn({ capabilities: { elicitation: {} }, action: "accept" });
    expect(asked).toEqual(["Open Microsoft Authenticator or Duo Mobile and enter 57, then accept this prompt to continue."]);
    expect(text).toMatch(/^Signed in to Brightspace/);
    expect(run).not.toHaveBeenCalled();
    expect(joinApproval).toHaveBeenCalledTimes(1);
  });

  it("answers the first call with the number at once and does not prompt it", async () => {
    const { text, asked, joinApproval } = await signIn({ capabilities: { elicitation: {} }, action: "accept", firstCall: true });
    expect(asked).toEqual([]);
    expect(text).toContain("enter 57");
    expect(joinApproval).not.toHaveBeenCalled();
  });

  it("keeps today's answer, with the number, when the user declines", async () => {
    const { text, asked } = await signIn({ capabilities: { elicitation: {} }, action: "decline", phoneApproved: false });
    expect(asked).toHaveLength(1);
    expect(text).toContain("57");
  });

  it("keeps today's answer, with the number, for a client with no elicitation", async () => {
    const { text, asked } = await signIn({ capabilities: {}, action: "accept", phoneApproved: false });
    expect(asked).toEqual([]);
    expect(text).toContain("57");
  });

  it("does not prompt when a window is open for the user to sign in by hand", async () => {
    const { asked } = await signIn({ capabilities: { elicitation: {} }, action: "accept", args: { visible: true } });
    expect(asked).toEqual([]);
  });
});
