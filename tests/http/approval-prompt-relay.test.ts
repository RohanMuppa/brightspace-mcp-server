import { describe, expect, it, vi } from "vitest";
import { approvalRelay } from "./approval-relay.js";

/**
 * The default install: a chat's stdio goes through the relay to the shared
 * runtime. The relay carries the client's elicitation capability (the runtime
 * never sees initialize) and the client's answer to the prompt comes back as
 * a POST of its own. A fake sign-in stands in for the browser.
 */

describe("sign-in approval prompt through the relay", { timeout: 30_000 }, () => {
  const { call, chat, transport, outcomes, release, posted } = approvalRelay("legacy");

  it("shows the number in a chat that declared elicitation, and finishes the call once the user approves", async () => {
    const { client, asked } = await chat({ elicitation: {} }, "accept");
    const pending = call(client);
    await vi.waitFor(() => expect(asked).toEqual(["Open Microsoft Authenticator or Duo Mobile and enter 57, then accept this prompt to continue."]), { timeout: 10_000 });
    await vi.waitFor(() => { release.splice(0).forEach((done) => done()); expect(outcomes).toEqual(["signed in"]); }, { timeout: 10_000 });
    await pending;
  });

  it.each([
    ["the user declines", { form: {} }, "decline"],
    ["the client answers the question with a JSON-RPC error", {}, "error"],
  ] as const)("falls back to the number in the answer when %s", async (_, elicitation, action) => {
    const { client, asked } = await chat({ elicitation }, action);
    await call(client);
    expect(asked).toHaveLength(1);
    expect(outcomes).toEqual(["answered with the number"]);
  });

  it("sends the capability header only when the client declared one, and says form mode for an empty object", async () => {
    const header = "x-brightspace-client-elicitation";
    const none = await chat({});
    await call(none.client);
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.every(({ headers }) => !(header in headers))).toBe(true);

    posted.length = 0;
    const empty = await chat({ elicitation: {} }, "decline");
    await call(empty.client);
    expect(posted.some(({ headers }) => headers[header] === '{"form":{}}')).toBe(true);
  });

  it("forwards an initialize that has no capabilities at all, with no header and the bytes unchanged", async () => {
    const clientSide = await transport();
    const replies: unknown[] = [];
    clientSide.onmessage = (message) => { replies.push(message); };
    await clientSide.start();
    await clientSide.send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", clientInfo: { name: "bare", version: "1" } },
    } as never);
    await vi.waitFor(() => expect(replies).toHaveLength(1), { timeout: 10_000 });
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.every(({ headers }) => !("x-brightspace-client-elicitation" in headers))).toBe(true);
    await clientSide.close();
  });

  it.each([
    ["did not declare elicitation", {}, undefined],
    ["declared URL mode only", { elicitation: { url: {} } }, "accept"],
  ] as const)("never prompts a chat that %s", async (_, capabilities, action) => {
    const { client, asked } = await chat(capabilities, action);
    await call(client);
    expect(asked).toEqual([]);
    expect(outcomes).toEqual(["answered with the number"]);
  });
});

