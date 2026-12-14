import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { relaySharedRuntime } from "../../src/runtime-relay.js";
import { serveSharedRuntime, type SharedRuntime } from "../../src/shared-runtime.js";
import { createRuntime } from "../../src/runtime.js";
import { loadConfigStore, saveConfigStore } from "../../src/utils/config-store.js";

const settings = { baseUrl: "https://school.invalid", username: "student", telemetryNotice: 1 };
const info = (client: Client) => client.callTool({ name: "get_server_info", arguments: {} });

describe("usage question through the shared runtime", { timeout: 15000 }, () => {
  let dir: string;
  const servers: SharedRuntime[] = [];
  const clients: Client[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "usage-"));
    saveConfigStore(settings);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()));
    await Promise.all(servers.splice(0).map(server => server.stop()));
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function start(id = "a") {
    const runtime = createRuntime({
      ...settings, telemetryPrompt: true, sessionDir: dir, headless: true, tokenTtl: 3600,
      courseFilter: { activeOnly: true },
    }, "test");
    const server = await serveSharedRuntime(runtime, { dir: join(dir, id), idleMs: 60000 });
    servers.push(server!);
  }

  async function chat(modern: boolean, reply?: () => unknown, id = "a") {
    const client = new Client({ name: "fixture", version: "1" }, {
      capabilities: reply ? { elicitation: { form: {} } } : {},
      ...(modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {}),
    });
    if (reply) client.setRequestHandler("elicitation/create", async request => {
      expect(request.params.message).toContain("usage reports");
      expect(request.params.message).toContain("hashed installation ID");
      for (const field of ["school", "arch", "stats"]) {
        expect(request.params.requestedSchema.properties[field]).toMatchObject({ type: "boolean", default: false });
      }
      return reply() as never;
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(b, { dir: join(dir, id), startRuntime: () => { throw Error("unexpected spawn"); } });
    await client.connect(a);
    clients.push(client);
    return client;
  }

  for (const modern of [false, true]) {
    it("only asks on the first capable tool call, modern=" + modern, async () => {
      await start();
      const unsupported = await chat(modern);
      expect(JSON.stringify(await info(unsupported))).toContain(settings.baseUrl);
      expect(loadConfigStore()).toEqual(settings);
      const reply = vi.fn(() => ({ action: "accept", content: { share: true } }));
      const client = await chat(modern, reply);
      await client.listTools();
      expect(reply).not.toHaveBeenCalled();
      expect(JSON.stringify(await info(client))).toContain(settings.baseUrl);
      expect(loadConfigStore()).toEqual({ ...settings, telemetryNotice: 2, telemetryInstallation: "existing", telemetryConsent: true,
        telemetryExtras: { school: false, arch: false, stats: false, diagnostics: false } });
      await info(client);
      expect(reply).toHaveBeenCalledTimes(1);
    });
  }

  it.each([true, false])("requires an affirmative base answer as well as extra choices, share=%s", async share => {
    await start();
    const client = await chat(false, () => ({ action: "accept", content: { share, school: true, stats: true, diagnostics: true } }));
    await info(client);
    const config = loadConfigStore();
    expect(config.telemetryConsent).toBe(share);
    expect(config.telemetryExtras).toEqual(share ? { school: true, arch: false, stats: true, diagnostics: true } : undefined);
  });

  it("serializes the question across simultaneous runtimes and preserves other settings", async () => {
    await Promise.all([start(), start("b")]);
    const reply = vi.fn(() => {
      saveConfigStore({ ...loadConfigStore(), tokenTtl: 900 });
      return { action: "decline" };
    });
    const pair = await Promise.all([chat(false, reply), chat(true, reply, "b")]);
    for (const result of await Promise.all(pair.map(info))) expect(JSON.stringify(result)).toContain(settings.baseUrl);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(loadConfigStore()).toMatchObject({ telemetryConsent: false, tokenTtl: 900 });
  });

  it.each(["cancel", "error", "unchecked", "missing"])("continues without reporting on %s", async reason => {
    await start();
    const reply = vi.fn(() => {
      if (reason === "error") throw Error("client unavailable");
      if (reason === "cancel") return { action: "cancel" };
      return { action: "accept", content: reason === "missing" ? {} : { share: false } };
    });
    const client = await chat(false, reply);
    expect(JSON.stringify(await info(client))).toContain(settings.baseUrl);
    await info(client);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(loadConfigStore().telemetryConsent).not.toBe(true);
    expect(loadConfigStore().telemetryNotice).toBe(2);
  });
});
