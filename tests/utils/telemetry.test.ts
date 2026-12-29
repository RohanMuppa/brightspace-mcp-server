import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer, createRuntime } from "../../src/server.js";
import * as configStore from "../../src/utils/config-store.js";
import { reportingSettings } from "../../src/utils/config.js";
import { clientLabel, installMethod, runtimeArch } from "../../src/utils/telemetry-settings.js";
import { createTelemetry, startSetupReport } from "../../src/utils/telemetry.js";
import { version } from "../../package.json";
import tools from "../contract/__snapshots__/tools-list.json";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));

const root = dirname(configStore.getConfigStorePath());
const file = join(root, "telemetry-id");
const basic = { telemetry: true, baseUrl: "https://school.invalid" };
const basicKeys = ["v", "day", "installation", "batch", "version", "client", "os", "nodeMajor", "protocol", "rows"];
const extended = { ...basic, telemetryExtras: { school: false, arch: false, stats: true } };
const historyPath = join(root, "telemetry-history.json");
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
    rmSync(historyPath, { force: true });
  });

  it("persists the first opted-in day across upgrades and inactivity without becoming fresh after a reset", async () => {
    vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
    const complete = await startSetupReport(extended, version, true, send);
    await complete!();
    expect(send.mock.calls.map(([batch]) => batch.rows[0].name)).toEqual(["fresh", "completed"]);
    expect(send.mock.calls[0][0]).not.toHaveProperty("age");
    send.mockClear();
    for (const [offset, age] of [[0, 0], [0, 0], [1, 1], [7, 7], [30, 30], [45, undefined]] as const) {
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 2 + offset, 12)));
      const runtime = createTelemetry(extended, offset === 0 ? version : "9.0.1", send)!;
      runtime("get_my_courses", "Cursor").finish("success", 20);
      const [batch] = await flush(1);
      expect(batch.history).toBe(offset === 0 ? "firstFresh" : "returning");
      expect(batch.age).toBe(age);
      expect(JSON.stringify(batch)).not.toMatch(/2026-01-01|binding|setupDay|firstDay/);
      send.mockClear();
      vi.clearAllTimers();
    }
    expect(JSON.parse(readFileSync(historyPath, "utf8"))).toMatchObject({ firstDay: "2026-01-02", setupDay: "2026-01-01" });
    rmSync(file);
    createTelemetry(extended, version, send)!("get_my_courses", "Cursor").finish("success", 20);
    const [reset] = await flush(1);
    expect(reset.history).toBe("firstUnknown");
  });

  it("does not infer fresh setup from the old new-install flag, even if setup runs again", async () => {
    const settings = { telemetryInstallation: "new", telemetryNotice: 2, baseUrl: basic.baseUrl } as const;
    const legacy = { ...basic, ...reportingSettings(settings, basic.baseUrl, {}) };
    createTelemetry(legacy, version, send)!("get_server_info", "Cursor").finish("success", 1);
    const [previous] = await flush(1);
    expect(previous).not.toHaveProperty("history");
    expect(previous.client).toBe("unknown");
    expect(existsSync(historyPath)).toBe(false);
    const upgraded = { ...basic, ...reportingSettings({ ...settings, telemetryExtras: extended.telemetryExtras }, basic.baseUrl, {}) };
    await startSetupReport(upgraded, version, false, send);
    expect(send.mock.calls[1][0].rows[0].name).toBe("started");
    createTelemetry(upgraded, version, send)!("get_server_info", "Cursor").finish("success", 1);
    const batch = (await flush(3))[2];
    expect(batch).toMatchObject({ client: "cursor", history: "firstUnknown", age: 0, details: { telemetryInstallation: "new" } });
    expect(batch.installation).toBe(previous.installation);
  });

  it("keeps each extra independent, sends only exact preset names, and never includes paths, campus or location", async () => {
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    for (const [baseUrl, expected] of [
      ["https://PURDUE.brightspace.com/d2l/home?student42", "Purdue University"],
      ["https://purdue.brightspace.com.attacker.invalid", "Other"],
      ["https://campus.purdue.brightspace.com", "Other"],
      ["https://purdue.brightspace.com:8443", "Other"],
      ["https://mylearning.suny.edu", "SUNY"],
    ]) {
      const config = { ...basic, baseUrl, campus: "Secret Campus", telemetryExtras: { school: true, arch: false, stats: false } };
      createTelemetry(config, version, send)!("get_my_courses", "ChatGPT").finish("success", 10);
      const [batch] = await flush(1);
      expect(batch).toMatchObject({ school: expected, client: "unknown" });
      expect(Object.keys(batch).sort()).toEqual([...basicKeys, "school"].sort());
      expect(JSON.stringify(batch)).not.toMatch(/brightspace|\.edu|student42|Campus|attacker/i);
      send.mockClear();
    }
    createTelemetry({ ...basic, telemetryExtras: { school: false, arch: true, stats: false } }, version, send)!
      ("get_my_courses", "ChatGPT").finish("success", 10);
    const [arch] = await flush(1);
    expect(arch.arch).toBe(runtimeArch(process.arch));
    expect(runtimeArch("private platform")).toBe("other");
    expect(Object.keys(arch).sort()).toEqual([...basicKeys, "arch"].sort());
    expect(existsSync(historyPath)).toBe(false);
  });

  it("reports only bounded install and client labels and one duration per idle session", async () => {
    expect(installMethod("/home/private/.npm/_npx/123/node_modules/server", false, undefined)).toBe("npx");
    expect(installMethod("/usr/lib/node_modules/brightspace-mcp-server/build/index.js", false, "/usr")).toBe("global-npm");
    expect(installMethod("private", true, undefined)).toBe("docker");
    expect(installMethod("/home/private/project", false, undefined)).toBe("unknown");
    expect(["Claude Code", "Claude Desktop", "cursor-vscode", "ChatGPT", "codex-mcp-client", "codex_cli_rs",
      "private-cursor", "Claude student42"].map(name => clientLabel(name)))
      .toEqual(["claude-code", "claude-desktop", "cursor", "chatgpt", "codex", "codex-cli", "unknown", "unknown"]);
    vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
    const usage = createTelemetry({ ...extended, envAccessToken: "sensitive", serverMode: "http" }, version, send)!;
    const call = usage("get_server_info", "ChatGPT");
    call.auth("signIn", "success", 12, undefined, "local");
    call.finish("success", 12);
    const [batch] = await flush(1);
    expect(batch).toMatchObject({ client: "chatgpt", details: { mode: "http", access: "token" } });
    expect(batch.rows).toContainEqual(expect.objectContaining({ kind: "method", name: "local" }));
    expect(JSON.stringify(batch)).not.toMatch(/sensitive|school|arch|location|country|latitude|longitude/);
    usage("get_server_info", "ChatGPT").finish("success", 30);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(send.mock.calls[2][0].rows).toEqual([{ kind: "session", name: "1-5 min", count: 1 }]);
  });

  it("counts a sign-in that is waiting for approval as pending and a stopped one as an error", async () => {
    const call = createTelemetry(extended, version, send)!("sign_in", "codex-cli");
    for (const reason of ["mfaPending", "automaticPending", "inProgress"] as const) {
      call.auth("signIn", "error", 40_000, reason, "sso");
    }
    call.auth("signIn", "error", 40_000, "timeout", "sso");
    call.auth("signIn", "success", 40_000, undefined, "sso");
    call.finish("success", 1);
    const [batch] = await flush(1);
    const row = (kind: string, outcome: string, reason: string) => batch.rows.find((r: { kind: string; outcome?: string; reason?: string }) =>
      r.kind === kind && r.outcome === outcome && r.reason === reason);
    for (const kind of ["auth", "method"]) {
      for (const reason of ["mfaPending", "automaticPending", "inProgress"]) {
        expect(row(kind, "pending", reason)).toMatchObject({ count: 1 });
        expect(row(kind, "error", reason)).toBeUndefined();
      }
      expect(row(kind, "error", "timeout")).toMatchObject({ count: 1 });
    }
  });

  it("does not collect optional data after a no, with either global opt-out, or for a different school", async () => {
    const store = { ...extended, telemetryConsent: true, telemetryExtras: { school: true, stats: true, arch: true, diagnostics: true } };
    for (const env of [{ DO_NOT_TRACK: "1" }, { D2L_ANONYMOUS_TELEMETRY: "off" }]) {
      const config = { ...basic, ...reportingSettings(store, basic.baseUrl, env) };
      expect(createTelemetry(config, version, send)).toBeUndefined();
      expect(await startSetupReport(config, version, true, send)).toBeUndefined();
    }
    expect(reportingSettings({ ...store, telemetryConsent: false }, basic.baseUrl, {}).telemetryExtras).toBeUndefined();
    expect(reportingSettings(store, "https://other.school.test", {}).telemetryExtras?.school).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(historyPath)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("does nothing on startup, or with reporting disabled", async () => {
    expect(createTelemetry(basic, version)).toBeDefined();
    expect(createTelemetry({ ...basic, telemetry: false }, version)).toBeUndefined();
    expect(createTelemetry({ ...basic, telemetry: false }, version, send)).toBeUndefined();
    expect(createTelemetry(basic, version, send)).toBeDefined();
    await flush(0);
    expect(existsSync(file)).toBe(false);
    expect(readFile).not.toHaveBeenCalledWith(file, "utf8");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends a batch to the fixed collector without credentials or redirects", async () => {
    const usage = createTelemetry(basic, version)!;
    usage("get_server_info", "unknown").finish("success", 15);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledWith("https://brightspace-analytics.goony-worker.workers.dev/v1/counts",
      expect.objectContaining({ method: "POST", credentials: "omit", redirect: "error" }));
  });

  it.each([
    ["no config.json", undefined],
    ["older settings with no answer", { baseUrl: "https://school.invalid", username: "student", telemetryNotice: 1 }],
  ] as const)("sends basic reports and never shows a form, with %s", async (_name, saved) => {
    rmSync(root, { recursive: true, force: true });
    if (saved) configStore.saveConfigStore(saved);
    const runtime = createRuntime({
      baseUrl: "https://school.invalid", sessionDir: join(root, "session"), headless: true, tokenTtl: 3600,
      courseFilter: { activeOnly: true }, ...reportingSettings(saved ?? null, "https://school.invalid", {}),
    }, version);
    const server = createMcpServer(runtime);
    const client = new Client({ name: "fixture", version: "1" }, { capabilities: { elicitation: { form: {} } } });
    const form = vi.fn(async () => ({ action: "decline" as const }));
    client.setRequestHandler("elicitation/create", form);
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      await client.callTool({ name: "get_server_info", arguments: {} });
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      const report = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
      expect(Object.keys(report).sort()).toEqual([...basicKeys].sort());
      expect(report.rows).toMatchObject([{ name: "get_server_info", count: 1 }]);
      expect(report.installation).toBe(readFileSync(file, "utf8"));
      expect(form).not.toHaveBeenCalled();
      if (saved) expect(configStore.loadConfigStore()).toEqual(saved);
      else expect(configStore.configStoreExists()).toBe(false);
      if (process.platform !== "win32") expect(statSync(root).mode & 0o777).toBe(0o700);
    } finally {
      await client.close();
      await server.close();
      rmSync(configStore.getConfigStorePath(), { force: true });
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
    runtime.telemetry = createTelemetry(basic, version, send);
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
    const start = createTelemetry(basic, version, send)!;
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
    createTelemetry(basic, version, send)!("sign_out", undefined).finish("success", 400);
    const all = await flush(5);
    expect(new Set(all.map(r => r.installation)).size).toBe(1);
    expect(new Set(all.map(r => r.batch)).size).toBe(5);
    expect(all[4]).toMatchObject({ client: "unknown", protocol: "unknown" });
  });

  it("splits large batches at 100 rows without losing categories", async () => {
    const start = createTelemetry(basic, version, send)!;
    for (const tool of tools) {
      for (const ms of [10, 100, 500, 1000]) start(tool.name, "claude-desktop").finish("success", ms);
    }
    const reports = await flush(2);
    expect(reports.map(r => r.rows.length)).toEqual([100, tools.length * 4 - 100]);
    expect(reports[0].batch).not.toBe(reports[1].batch);
  });

  it("sends only opted-in diagnostic counts on their own credential-free request", async () => {
    const usage = createTelemetry({ ...basic, telemetryExtras: { school: false, arch: false, stats: false, diagnostics: true } }, version)!;
    for (let i = 0; i < 2; i++) {
      const call = usage("get_server_info", "private");
      call.diagnostic!.begin("localSnapshot", "runtime");
      call.finish("success", 1);
    }
    await vi.advanceTimersByTimeAsync(110000);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const [url, init] = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/v1/diagnostics"))!;
    expect(String(url)).toBe("https://brightspace-analytics.goony-worker.workers.dev/v1/diagnostics");
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    const report = JSON.parse(String(init?.body));
    expect(Object.keys(report).sort()).toEqual(["os", "rows", "v", "version"]);
    expect(report.rows).toMatchObject([{ count: 2, outcome: "success", stage: "runtime" }]);
    // Without Stats: a Stats call starts an installation-file write this test would leave running.
    const quiet = { ...basic, telemetryExtras: { school: false, arch: false, stats: false } };
    for (const config of [quiet, basic, { ...quiet, telemetryExtras: { ...quiet.telemetryExtras, diagnostics: "true" as any } }]) {
      expect(createTelemetry(config, version, send)!("get_server_info", undefined).diagnostic).toBeUndefined();
    }
  });

  it("never sends untrusted text from the installation file", async () => {
    const isolatedRoot = mkdtempSync(join(os.tmpdir(), "telemetry-id-test-"));
    const isolatedFile = join(isolatedRoot, "telemetry-id");
    const configPath = vi.spyOn(configStore, "getConfigStorePath")
      .mockReturnValue(join(isolatedRoot, "config.json"));
    try {
      writeFileSync(isolatedFile, "private-value");
      createTelemetry(basic, version, send)!("sign_in", undefined).finish("error", 10, "auth");
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(vi.mocked(readFile).mock.settledResults)
        .toContainEqual({ type: "fulfilled", value: "private-value" }), { timeout: 10_000 });
      expect(send).not.toHaveBeenCalled();
    } finally {
      configPath.mockRestore();
      rmSync(isolatedRoot, { recursive: true, force: true });
    }
  }, 15_000);
});
