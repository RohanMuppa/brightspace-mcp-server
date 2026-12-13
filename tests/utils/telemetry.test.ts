import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer, createRuntime } from "../../src/server.js";
import { getConfigStorePath, saveConfigStore, loadConfigStore } from "../../src/utils/config-store.js";
import { createTelemetry } from "../../src/utils/telemetry.js";
import { version } from "../../package.json";
import tools from "../contract/__snapshots__/tools-list.json";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));

const root = dirname(getConfigStorePath());
const file = join(root, "telemetry-id");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const send = vi.fn<NonNullable<Parameters<typeof createTelemetry>[2]>>();
const flush = async (reports: number) => {
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(reports));
  return send.mock.calls.map(([report]) => report);
};

describe("usage reports", () => {
  beforeEach(() => {
    mkdirSync(root, { recursive: true });
    vi.mocked(readFile).mockClear();
    vi.useFakeTimers({ now: new Date("2026-01-31T23:59:59.000Z") });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unexpected network")));
    send.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(file, { force: true });
  });

  it("does nothing on startup, or with reporting disabled", async () => {
    expect(createTelemetry(true, version)).toBeDefined();
    expect(createTelemetry(false, version)).toBeUndefined();
    expect(createTelemetry(false, version, send)).toBeUndefined();
    expect(createTelemetry(true, version, send)).toBeDefined();
    await flush(0);
    expect(existsSync(file)).toBe(false);
    expect(readFile).not.toHaveBeenCalledWith(file, "utf8");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends a batch to the fixed collector without credentials or redirects", async () => {
    const usage = createTelemetry(true, version)!;
    usage("get_server_info", "unknown").finish("success", 15);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledWith("https://brightspace-analytics.goony-worker.workers.dev/v1/counts",
      expect.objectContaining({ method: "POST", credentials: "omit", redirect: "error" }));
  });

  it("starts counting only after a saved in-app yes, in the same running server", async () => {
    saveConfigStore({ baseUrl: "https://school.invalid" });
    const runtime = createRuntime({
      baseUrl: "https://school.invalid", sessionDir: root, headless: true, tokenTtl: 3600,
      courseFilter: { activeOnly: true }, telemetryPrompt: true,
    }, version);
    const server = createMcpServer(runtime);
    const client = new Client({ name: "fixture", version: "1" }, { capabilities: { elicitation: {} } });
    client.setRequestHandler("elicitation/create", async () => {
      expect(runtime.telemetry).toBeUndefined();
      return { action: "accept", content: { share: true } };
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      await client.callTool({ name: "get_server_info", arguments: {} });
      expect(loadConfigStore().telemetryConsent).toBe(true);
      expect(runtime.telemetry).toBeDefined();
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      const report = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
      expect(report.rows).toMatchObject([{ name: "get_server_info", count: 1 }]);
      expect(JSON.stringify(report)).not.toMatch(/share|consent|school\.invalid/);
    } finally {
      await client.close();
      await server.close();
      rmSync(getConfigStorePath(), { force: true });
    }
  });

  it("only counts registered calls and allowlisted sign-in stages, even after an early MFA answer", async () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    vi.mocked(spawn).mockImplementationOnce(() => {
      queueMicrotask(() => child.stdout.write("AUTH_PHASE:launch:1234\nAUTH_PHASE:private-name:12\nMFA_NUMBER:47\n"));
      return child as never;
    });
    const runtime = createRuntime({
      baseUrl: "https://private-school.invalid", sessionDir: root, username: "private-user", password: "private-secret",
      tokenTtl: 3600, headless: true, courseFilter: { activeOnly: true },
    }, version);
    vi.spyOn(runtime.tokenManager, "getToken").mockResolvedValue(null);
    runtime.telemetry = createTelemetry(true, version, send);
    const server = createMcpServer(runtime, { era: "legacy" });
    const client = new Client({ name: "codex-cli-private", version: "private-version" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(a), server.connect(b)]);
      await client.callTool({ name: "private-name" }).catch(() => {});
      await client.callTool({ name: "sign_in", arguments: { visible: "private-value" } }).catch(() => {});
      const result = await client.callTool({ name: "sign_in", arguments: { visible: false } });
      expect(JSON.stringify(result)).toContain("47");
      expect(send).not.toHaveBeenCalled();
      child.stdout.write("AUTH_PHASE:approvalWait:35789\n");
      child.emit("close", 6);
      const [report] = await flush(1);
      expect(report).toEqual({
        v: 1, day: "2026-01-31", version, client: "unknown", protocol: "legacy",
        os: expect.stringMatching(/^(macos|linux|windows|other)$/), nodeMajor: Number(process.versions.node.split(".")[0]),
        installation: readFileSync(file, "utf8"), batch: expect.stringMatching(uuid),
        rows: [
          { kind: "auth", name: "launch", outcome: "unknown", reason: "none", duration: "1to5s", count: 1 },
          { kind: "tool", name: "sign_in", outcome: "pending", reason: "mfaPending", duration: "lt100ms", count: 1 },
          { kind: "auth", name: "approvalWait", outcome: "unknown", reason: "none", duration: "30to120s", count: 1 },
          { kind: "auth", name: "signIn", outcome: "error", reason: "transport", duration: "lt100ms", count: 1 },
        ],
      });
      expect(report.installation).toMatch(uuid);
      expect(report.batch).not.toBe(report.installation);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      child.emit("close", 0);
      await client.close();
      await server.close();
    }
  });

  it("groups by UTC day, app and protocol, reuses only the installation id, and drops transport failures", async () => {
    const start = createTelemetry(true, version, send)!;
    const usage = start("get_my_courses", "codex-cli", "modern");
    for (const ms of [0, 99, 100, 500, 1000, 5000, 30000, 120000]) usage.finish("success", ms);
    start("get_my_courses", "claude-code", "modern").finish("error", 555, "permission");
    start("get_my_courses", "codex-cli", "legacy").finish("error", 555, "private-path" as never);
    vi.advanceTimersByTime(1000);
    usage.finish("success", 50);
    send.mockRejectedValueOnce(new Error("offline"));
    const reports = await flush(4);
    expect(reports.map(r => [r.day, r.client, r.protocol])).toEqual([
      ["2026-01-31", "codex-cli", "modern"], ["2026-01-31", "claude-code", "modern"],
      ["2026-01-31", "codex-cli", "legacy"], ["2026-02-01", "codex-cli", "modern"],
    ]);
    expect(reports[0].rows.map(r => [r.duration, r.count])).toEqual([
      ["lt100ms", 2], ["100to500ms", 1], ["500msTo1s", 1], ["1to5s", 1], ["5to30s", 1], ["30to120s", 1], ["gte120s", 1],
    ]);
    expect(reports[1].rows[0].reason).toBe("permission");
    expect(reports[2].rows[0].reason).toBe("unknown");
    createTelemetry(true, version, send)!("sign_out", undefined).finish("success", 400);
    const all = await flush(5);
    expect(new Set(all.map(r => r.installation)).size).toBe(1);
    expect(new Set(all.map(r => r.batch)).size).toBe(5);
    expect(all[4]).toMatchObject({ client: "unknown", protocol: "unknown" });
  });

  it("splits large batches at 100 rows without losing categories", async () => {
    const start = createTelemetry(true, version, send)!;
    for (const tool of tools) {
      for (const ms of [10, 100, 500, 1000]) start(tool.name, "claude-desktop").finish("success", ms);
    }
    const reports = await flush(2);
    expect(reports.map(r => r.rows.length)).toEqual([100, tools.length * 4 - 100]);
    expect(reports[0].batch).not.toBe(reports[1].batch);
  });

  it("never sends untrusted text from the installation file", async () => {
    writeFileSync(file, "private-value");
    createTelemetry(true, version, send)!("sign_in", undefined).finish("error", 10, "auth");
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(vi.mocked(readFile).mock.settledResults)
      .toContainEqual({ type: "fulfilled", value: "private-value" }));
    expect(send).not.toHaveBeenCalled();
  });
});
