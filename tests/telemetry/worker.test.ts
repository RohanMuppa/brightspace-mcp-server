import { afterAll, describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { execFileSync } from "node:child_process";
import worker from "../../telemetry/worker.mjs";
import { createMcpServer } from "../../src/server.js";
import { createTelemetry } from "../../src/utils/telemetry.js";
import { getConfigStorePath } from "../../src/utils/config-store.js";
import { runtime, sessionDir } from "../contract/fixtures.js";

afterAll(() => rmSync(sessionDir, { recursive: true, force: true }));

const today = new Date().toISOString().slice(0, 10);
const tool = { kind: "tool", name: "get_my_courses", outcome: "success", reason: "none", duration: "lt100ms", count: 3 };
const report = {
  v: 1, day: today, batch: crypto.randomUUID(), installation: crypto.randomUUID(),
  version: "8.1.3", client: "codex-cli", os: "macos", nodeMajor: 22, protocol: "legacy", rows: [tool],
};

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("telemetry/schema.sql", "utf8"));
  const DB = {
    prepare: (sql: string) => ({
      bind: (...values: (string | number | ArrayBuffer)[]) => () =>
        db.prepare(sql).run(...values.map(value => typeof value === "object" ? new Uint8Array(value) : value)),
    }),
    batch: (writes: (() => void)[]) => writes.forEach(write => write()),
  };
  const send = (body: unknown) => worker.fetch(new Request("https://example.test/v1/counts", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), { DB });
  const dashboard = () => readFileSync("telemetry/dashboard.sql", "utf8").split(";")
    .filter(sql => sql.trim()).map(sql => ({ success: true, results: db.prepare(sql).all() }));
  return { db, DB, send, dashboard };
}

describe("local telemetry collector", () => {
  it("counts MCP calls but not discovery, and sends no course, account or arbitrary client text", async () => {
    const { db, send, dashboard } = fixture();
    mkdirSync(dirname(getConfigStorePath()), { recursive: true });
    const reports: string[] = [];
    const telemetry = createTelemetry(true, "8.1.3", async batch => {
      await send(batch);
      reports.push(JSON.stringify(batch));
    });
    const server = createMcpServer({ ...runtime, telemetry }, { era: "legacy" });
    const client = new Client({ name: "private-app-label", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      await client.listTools();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      for (let call = 0; call < 2; call++) {
        const result = await client.callTool({ name: "get_my_courses", arguments: {} });
        expect(JSON.stringify(result)).toContain("Calculus II");
      }
      expect(reports).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(reports).toHaveLength(1));
      expect(reports[0]).not.toMatch(/Calculus|school\.example|student42|private-app-label|hunter2/);
      expect(dashboard()[3].results).toMatchObject([{ client: "unknown", protocol: "legacy", tool_calls: 2 }]);
    } finally {
      vi.useRealTimers();
      await client.close();
      await server.close();
      db.close();
    }
  });

  it("counts retries once, separates installations from tool data and expires both", async () => {
    const { db, send, DB, dashboard } = fixture();
    expect((await send(report)).status).toBe(204);
    await send(report);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    await send({ ...report, day: yesterday, batch: crypto.randomUUID() });
    await send({ ...report, batch: crypto.randomUUID(), installation: crypto.randomUUID() });
    const snapshot = dashboard();
    expect(snapshot[0].results[0]).toEqual({ today: 2, last_7_days: 2, last_30_days: 2, multiple_days: 1, one_day: 1 });
    expect(snapshot[1].results[0]).toMatchObject({ day: today, first_in_window: 1, returning_installations: 1 });
    expect(snapshot[2].results[0]).toMatchObject({ name: tool.name, observations: 9 });
    expect(snapshot[3].results[0]).toMatchObject({ client: "codex-cli", node_major: 22, protocol: "legacy", tool_calls: 9 });
    expect(db.prepare("SELECT * FROM reports").get()).not.toHaveProperty("installation");
    expect(db.prepare("SELECT length(installation) AS bytes FROM activity").get()).toEqual({ bytes: 32 });
    const html = execFileSync(process.execPath, ["telemetry/dashboard.mjs"], { input: JSON.stringify(snapshot), encoding: "utf8" });
    expect(html).toContain(tool.name);
    expect(html).not.toContain(report.installation);
    await worker.scheduled({ scheduledTime: Date.now() + 30 * 86400000 }, { DB });
    expect(dashboard()[0].results[0].today).toBe(0);
    expect(dashboard()[2].results).toEqual([]);
    db.close();
  });

  it("counts only final outcomes in the success rate and leaves pending-only rates unknown", async () => {
    const { db, send, dashboard } = fixture();
    const pending = { ...tool, outcome: "pending", reason: "mfaPending", count: 6 };
    await send({ ...report, rows: [
      tool, pending, { ...tool, outcome: "error", reason: "permission", count: 1 },
      { ...pending, name: "sign_in" },
    ] });
    expect(dashboard()[4].results).toMatchObject([
      { name: tool.name, success_pct: 75, pending: 6, failed: 1 },
      { name: "sign_in", success_pct: null },
    ]);
    db.close();
  });

  it("does not count sign-in phases as active installations or expose a read route", async () => {
    const { db, DB, send, dashboard } = fixture();
    await send({ ...report, rows: [{ ...tool, kind: "auth", name: "approvalWait" }] });
    expect(dashboard()[0].results[0].today).toBe(0);
    expect(dashboard()[2].results[0].name).toBe("approvalWait");
    expect((await worker.fetch(new Request("https://example.test/dashboard"), { DB })).status).toBe(404);
    db.close();
  });

  it("skips D1 when the collector reaches its write limit", async () => {
    const { db, DB, dashboard } = fixture();
    const request = new Request("https://example.test/v1/counts", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report),
    });
    const INGEST = { limit: async () => ({ success: false }) };
    expect((await worker.fetch(request, { DB, INGEST })).status).toBe(429);
    expect(dashboard()[0].results[0].today).toBe(0);
    db.close();
  });

  it("rejects unexpected fields, arbitrary strings, stale dates and oversized reports", async () => {
    const { db, send, dashboard } = fixture();
    for (const change of [
      { email: "fake@example.test" }, { client: "custom name" }, { day: "2001-01-01" },
      { protocol: "private label" }, { nodeMajor: "22.1" }, { rows: [{ ...tool, reason: "raw error" }] },
      { installation: "not-an-id" }, { version: ["8.1.3"] }, { rows: Array(101).fill(tool) },
      { rows: [{ ...tool, arguments: {} }] }, { rows: [{ ...tool, name: "course-title" }] },
      { rows: [{ ...tool, count: -1 }] }, { rows: [{ ...tool, outcome: "x".repeat(20000) }] },
    ]) expect((await send({ ...report, ...change })).status).toBe(400);
    expect(dashboard()[2].results).toEqual([]);
    db.close();
  });
});
