import { afterAll, describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { SCHOOL_PRESETS } from "../../src/setup/presets.js";
import worker from "../../telemetry/worker.mjs";
import { createMcpServer } from "../../src/server.js";
import { createTelemetry } from "../../src/utils/telemetry.js";
import { getConfigStorePath } from "../../src/utils/config-store.js";
import { fakeBrightspace, fileTopic, module_, pdf, tempRoot } from "../sync/harness.js";
import { runtime, sessionDir } from "../contract/fixtures.js";

afterAll(() => rmSync(sessionDir, { recursive: true, force: true }));

const today = new Date().toISOString().slice(0, 10);
const tool = { kind: "tool", name: "get_my_courses", outcome: "success", reason: "none", duration: "lt100ms", count: 3 };
const report = {
  v: 1, day: today, batch: crypto.randomUUID(), installation: crypto.randomUUID(),
  version: "8.1.3", client: "codex-cli", os: "macos", nodeMajor: 22, protocol: "legacy", rows: [tool],
};

const details = { telemetryInstallation: "new", mode: "stdio", install: "npx", access: "browser" };

function fixture(migrate = false) {
  const db = new DatabaseSync(":memory:");
  if (migrate) {
    db.exec(`CREATE TABLE reports (batch TEXT PRIMARY KEY, day TEXT, version TEXT, client TEXT, protocol TEXT,
      node_major INTEGER, os TEXT, counters TEXT);
      CREATE TABLE activity (day TEXT, installation TEXT, PRIMARY KEY (day, installation)) WITHOUT ROWID;`);
    db.prepare("INSERT INTO reports VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(crypto.randomUUID(), today,
      report.version, report.client, report.protocol, report.nodeMajor, report.os, JSON.stringify([tool]));
    db.exec(readFileSync("telemetry/migrations/0001_optional_reporting.sql", "utf8"));
  }
  db.exec(readFileSync("telemetry/schema.sql", "utf8"));
  const DB = {
    prepare: (sql: string) => ({
      bind: (...values: (string | number | ArrayBuffer | null)[]) => () =>
        db.prepare(sql).run(...values.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value)),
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
    const telemetry = createTelemetry({ telemetry: true, baseUrl: "https://school.invalid" }, "8.1.3", async batch => {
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

  it("keeps a 45-day return after the original report and activity have expired", async () => {
    const { db, DB, send, dashboard } = fixture();
    const root = dirname(getConfigStorePath());
    mkdirSync(root, { recursive: true });
    const body = { telemetry: true, baseUrl: "https://school.invalid", telemetryExtras: { school: false, arch: false, stats: true } };
    const now = Date.now();
    const accepted: number[] = [];
    const transmit = async (batch: unknown) => { accepted.push((await send(batch)).status); };
    try {
      vi.useFakeTimers({ now: now - 45 * 86400000, toFake: ["Date", "setTimeout", "clearTimeout"] });
      createTelemetry(body, "8.2.0", transmit)!("get_my_courses", "Cursor").finish("success", 1);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(accepted).toEqual([204]));
      vi.clearAllTimers();
      vi.setSystemTime(now);
      await worker.scheduled({ scheduledTime: now }, { DB });
      expect(db.prepare("SELECT * FROM activity").all()).toEqual([]);
      expect(db.prepare("SELECT * FROM reports").all()).toEqual([]);
      const next = createTelemetry(body, "8.3.0", transmit)!;
      next("get_my_courses", "Cursor").finish("success", 1);
      next("get_my_courses", "Cursor").finish("success", 2);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(accepted).toEqual([204, 204]));
      const snapshot = dashboard();
      expect(snapshot[1].results).toMatchObject([{ returning_installations: 1, first_tool_after_fresh_setup: 0 }]);
      expect(snapshot.at(-1)!.results).toMatchObject([{ original_setup: "unknown", activity: "Returning", tool_calls: 2 }]);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it("counts published course files once, excluding dry runs, skips, failures and file names", async () => {
    const { db, send, dashboard } = fixture();
    mkdirSync(dirname(getConfigStorePath()), { recursive: true });
    const fake = await fakeBrightspace({ Modules: [module_(1, "Secret Course", [
      fileTopic(10, "/content/enforced/42-C/Private.pdf"), fileTopic(11, "/content/enforced/42-C/Missing.pdf"),
    ])] }, { 10: { body: pdf("private", 131072) } });
    const dir = await tempRoot();
    const batches: string[] = [];
    const telemetry = createTelemetry({ ...runtime.config, telemetry: true, serverMode: "stdio",
      telemetryExtras: { school: true, arch: true, stats: true } }, "8.2.0", async batch => {
      const response = await send(batch);
      if (response.ok) batches.push(JSON.stringify(batch));
    });
    const server = createMcpServer({ ...runtime, apiClient: fake.client, telemetry }, { era: "legacy" });
    const client = new Client({ name: "Cursor", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      for (const dryRun of [true, false, false]) {
        await client.callTool({ name: "download_course_files", arguments: { courseId: 42, downloadPath: dir, dryRun } });
      }
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(batches).toHaveLength(1));
      expect(batches[0]).not.toMatch(/Private|Missing|Secret Course|school\.example|student42|hunter2|\.pdf/i);
      expect(dashboard()[12].results).toEqual([{ tool: "download_course_files", files_saved: 1, approx_mib: 0.13 }]);
    } finally {
      vi.useRealTimers();
      await client.close();
      await server.close();
      await fake.close();
      rmSync(dir, { recursive: true, force: true });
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
    expect(snapshot[1].results[0]).toMatchObject({ day: today, history_unknown: 2, returning_installations: 0 });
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

  it("upgrades old rows without linking them, then joins only consenting tool calls by full digest and UTC day", async () => {
    const { db, DB, send, dashboard } = fixture(true);
    const first = { ...report, details, history: "firstUnknown", age: 0, client: "cursor" };
    const second = { ...first, school: "SUNY", arch: "x64", details: { ...details, telemetryInstallation: "existing" }, installation: crypto.randomUUID(), batch: crypto.randomUUID(),
      rows: [{ ...tool, outcome: "error", count: 1 }] };
    for (const body of [first, first, second, { ...first, batch: crypto.randomUUID() },
      { ...report, batch: crypto.randomUUID() }, { ...report, batch: crypto.randomUUID(), school: "SUNY", arch: "x64" }]) {
      expect((await send(body)).status).toBe(204);
    }
    const snapshot = dashboard();
    expect(snapshot[1].results[0]).toMatchObject({ active_installations: 2, first_observed_prior_history_unknown: 2 });
    expect(snapshot[5].results).toEqual([{ school: "SUNY", tool_calls: 4 }]);
    expect(snapshot[6].results).toEqual([{ node_architecture: "x64", tool_calls: 4 }]);
    expect(db.prepare("SELECT count(*) AS unlinked FROM reports WHERE installation_hash IS NULL").get()).toEqual({ unlinked: 3 });
    const linked = snapshot.at(-1)!.results;
    expect(linked).toHaveLength(2);
    expect(linked).toEqual(expect.arrayContaining([
      expect.objectContaining({ day: today, original_setup: "new", school: null, arch: null, client: "cursor", activity: "First observed, earlier history unknown",
        tool: tool.name, tool_calls: 6, successes: 6, errors: 0 }),
      expect.objectContaining({ day: today, original_setup: "existing", school: "SUNY", arch: "x64", tool: tool.name, tool_calls: 1, successes: 0, errors: 1 }),
    ]));
    expect(new Set(linked.map(row => row.installation_label)).size).toBe(2);
    const html = execFileSync(process.execPath, ["telemetry/dashboard.mjs"], { input: JSON.stringify(snapshot), encoding: "utf8" });
    for (const row of linked) {
      expect(row.installation_label).toMatch(/^[A-F0-9]{12}$/);
      expect(html).toContain(row.installation_label);
    }
    expect(html).not.toContain(report.installation);
    expect(html).not.toMatch(/[0-9A-F]{64}/i);
    await worker.scheduled({ scheduledTime: Date.now() + 30 * 86400000 }, { DB });
    for (const table of ["reports", "activity"]) expect(db.prepare("SELECT * FROM " + table).all()).toEqual([]);
    expect(dashboard().at(-1)!.results).toEqual([]);
    db.close();
  });

  it("counts exact return days once, waits for maturity, and forgets cohort totals after 60 UTC days", async () => {
    const { db, DB, send, dashboard } = fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    const day = (offset: number) => new Date(now + offset * 86400000).toISOString().slice(0, 10);
    try {
      for (const age of [0, 1, 7, 30]) {
        clock.mockReturnValue(now + (age - 31) * 86400000);
        const body = { ...report, day: day(age - 31), details, history: age ? "returning" : "firstFresh", age };
        for (let i = 0; i < 2; i++) expect((await send({ ...body, batch: crypto.randomUUID() })).status).toBe(204);
        if (!age) await send({ ...body, installation: crypto.randomUUID(), batch: crypto.randomUUID(), history: "firstUnknown" });
      }
      clock.mockReturnValue(now);
      await send({ ...report, details, history: "firstUnknown", age: 0 });
      await worker.scheduled({ scheduledTime: now }, { DB });
      const retention = dashboard()[15].results;
      expect(retention).toHaveLength(6);
      for (const row of retention.slice(0, 3)) {
        expect(row).toMatchObject({ mature: "No", denominator: null, retained_pct: null, returned: null });
      }
      expect(retention.slice(3)).toEqual([1, 7, 30].map(return_day =>
        expect.objectContaining({ return_day, after_fresh_setup: 1, mature: "Yes", denominator: 2, returned: 1, retained_pct: 50 })));
      await worker.scheduled({ scheduledTime: now + 60 * 86400000 }, { DB });
      expect(db.prepare("SELECT * FROM cohorts").all()).toEqual([]);
    } finally {
      clock.mockRestore();
      db.close();
    }
  });

  it("shows outcomes, version shares, saved files, sessions and setup denominators without counting phases as sign-ins", async () => {
    const { db, send, dashboard } = fixture();
    const rows = [
      tool, { ...tool, name: "get_my_grades", count: 8 },
      { ...tool, kind: "auth", name: "signIn" }, { ...tool, kind: "auth", name: "signIn", outcome: "error", count: 1 },
      { ...tool, kind: "auth", name: "approvalWait" }, { ...tool, kind: "method", name: "sso" },
      { kind: "file", name: "download_course_files", count: 4, units: 40 },
      { kind: "session", name: "<1 min", count: 1 },
    ];
    expect((await send({ ...report, details, history: "returning", rows, school: "Purdue University" })).status).toBe(204);
    for (const name of ["fresh", "started", "completed"]) {
      expect((await send({ ...report, batch: crypto.randomUUID(), client: "unknown", protocol: "unknown",
        details: { ...details, mode: "setup", access: "unknown" }, rows: [{ kind: "setup", name, count: 1 }] })).status).toBe(204);
    }
    const snapshot = dashboard();
    expect(snapshot[7].results[0]).toMatchObject({ tool: "get_my_grades", tool_calls: 8 });
    expect(snapshot[8].results[0]).toMatchObject({ attempts: 4, success_pct: 75 });
    expect(snapshot[9].results[0]).toMatchObject({ login_method: "sso", attempts: 3 });
    expect(snapshot[10].results[0]).toMatchObject({ server_mode: "stdio", install_method: "npx", access_method: "browser", tool_calls: 11 });
    expect(snapshot[11].results[0]).toMatchObject({ version: report.version, daily_call_share_pct: 100 });
    expect(snapshot[12].results[0]).toMatchObject({ files_saved: 4, approx_mib: 2.5 });
    expect(snapshot[13].results[0]).toMatchObject({ session_duration: "<1 min", sessions: 1 });
    expect(snapshot[14].results[0]).toMatchObject({ starts: 2, fresh_setups: 1, completions: 1, completion_pct: 50 });
    db.close();
  });

  it("accepts each preset and refuses arbitrary labels, location, extra keys and invalid combinations before storage", async () => {
    const { db, send } = fixture();
    const extended = { ...report, history: "returning", details };
    for (const change of [
      { school: "purdue.brightspace.com" }, { school: "constructor" }, { school: null }, { school: ["SUNY"] },
      { arch: "x64\n" }, { arch: {} }, { country: "US" }, { location: "x" }, { installation_hash: "a" },
      { details: { ...details, telemetryInstallation: "student" } }, { details: null }, { details: { ...details, region: "x" } }, { details: { ...details, mode: "private" } },
      { details: { ...details, install: "/Users/example" } }, { details: { ...details, access: "hunter2" } },
      { age: 3 }, { history: "other" }, { history: "firstFresh" }, { history: "returning", age: 0 },
      { rows: [{ kind: "file", name: "download_file", count: 1, units: -1 }] },
      { rows: [{ kind: "file", name: "course.pdf", count: 1, units: 2 }] },
      { rows: [{ kind: "session", name: "2 seconds", count: 1 }] },
      { rows: [{ ...tool, kind: "method", name: "student" }] },
      { rows: [{ kind: "setup", name: "started", count: 1 }] },
    ]) expect((await send({ ...extended, ...change })).status).toBe(400);
    expect((await send({ ...report, client: "cursor" })).status).toBe(400);
    expect((await send({ ...report, rows: [{ kind: "session", name: "<1 min", count: 1 }] })).status).toBe(400);
    expect(db.prepare("SELECT * FROM reports").all()).toEqual([]);
    for (const { name } of Object.values(SCHOOL_PRESETS)) {
      expect((await send({ ...report, batch: crypto.randomUUID(), school: name })).status).toBe(204);
    }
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
