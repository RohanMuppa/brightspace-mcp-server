import { afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { D2LApiClient } from "../../src/api/client.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import { runtimeDirectory, serveSharedRuntime, type SharedRuntime } from "../../src/shared-runtime.js";
import { relaySharedRuntime } from "../../src/runtime-relay.js";
import { currentApprovalPrompt } from "../../src/tools/mfa-relay.js";
import { signInWithApprovalPrompt } from "../../src/tools/mfa-prompt.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import { BASE_URL, school, stubVersions } from "./school.js";

export function approvalRelay(protocol: "legacy" | "2026-07-28") {
  const modern = protocol === "2026-07-28";
  let sessionDir: string;
  let dir: string;
  let served: SharedRuntime[];
  const outcomes: string[] = [];
  const release: Array<() => void> = [];
  /** Every POST the relay sent the runtime: its headers and its body as text. */
  const posted: Array<{ headers: Record<string, string>; body: string }> = [];
  const clients: Client[] = [];

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubVersions(init => {
      posted.push({ headers: { ...(init.headers as Record<string, string>) }, body: String(init.body) });
    });
    sessionDir = mkdtempSync(join(tmpdir(), modern ? "bs-modern-relay-" : "bs-prompt-"));
    dir = runtimeDirectory(school(sessionDir), "test");
    served = [];
    outcomes.length = release.length = posted.length = 0;
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
    await Promise.all(served.splice(0).map((runtime) => runtime.stop()));
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(sessionDir, { recursive: true, force: true });
  });

  function startRuntime(): void {
    const tokenManager = { getToken: async () => null } as unknown as TokenManager;
    const apiClient = new D2LApiClient({
      baseUrl: BASE_URL,
      tokenManager,
      onAuthExpired: async () => {
        const prompt = currentApprovalPrompt();
        const resumed = prompt?.roundTrip?.resume;
        try {
          await signInWithApprovalPrompt(
            () => Promise.reject(new AuthProcessError("mfaPending", "enter 57", "57")),
            prompt,
            () => new Promise<boolean>((resolve) => release.push(() => resolve(true))),
            // Each call is the retry of one already told this number: only a retry is prompted.
            () => new AuthProcessError("mfaPending", "enter 57", "57"),
          );
          outcomes.push("signed in");
        } catch {
          outcomes.push(!modern || resumed || !prompt ? "answered with the number" : "stopped to ask");
        }
        return false;
      },
    });
    void serveSharedRuntime({ config: school(sessionDir), version: "test", tokenManager, apiClient }, { dir, idleMs: 60_000 }).then((shared) => {
      if (shared) served.push(shared);
    });
  }

  async function chat(capabilities: Record<string, unknown>, action?: "accept" | "decline" | "error") {
    const client = new Client({ name: "chat", version: "1" }, {
      capabilities, ...(modern && { versionNegotiation: { mode: { pin: "2026-07-28" as const } } }),
    });
    const asked: string[] = [];
    if (action) {
      client.setRequestHandler("elicitation/create", async (request) => {
        asked.push(request.params.message);
        if (action === "error") throw new Error("no dialog available");
        return { action };
      });
    }
    await client.connect(await transport());
    clients.push(client);
    return { client, asked };
  }

  async function transport(start = startRuntime) {
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, { dir, startRuntime: start });
    return clientSide;
  }

  const call = (client: Client) => client.callTool({ name: "get_my_courses", arguments: {} });

  return { call, chat, transport, startRuntime, outcomes, release, posted };
}

