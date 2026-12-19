import { diagnosticBuffer, type CallDiagnostic, type DiagnosticReport } from "./diagnostics.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AUTH_PHASES, type AuthPhase } from "../auth/auth-phases.js";
import type { AuthFailureKind } from "../auth/auth-runner.js";
import { getConfigStorePath } from "./config-store.js";
import { ERROR_KINDS, type ErrorKind } from "./error-kind.js";
import { presetForBaseUrl } from "../setup/presets.js";
import type { AppConfig } from "../types/index.js";
import { rememberDay, visit } from "./telemetry-history.js";
import { clientLabel, ENDPOINT, installMethod, runtimeArch, type Client } from "./telemetry-settings.js";

type Protocol = "legacy" | "modern" | "unknown";
type Reason = "none" | ErrorKind | AuthFailureKind;
const REASONS = new Set<Reason>(["none", ...ERROR_KINDS, "busy", "cooldown", "unsupported", "secureStorage",
  "transport", "timeout", "failed", "mfaPending", "automaticPending", "inProgress", "browserInstall",
  "dependencyMissing", "cancelled", "mfaHeld", "stuck"]);

/** Steps of a normal sign-in: the user is being asked to approve, or another sign-in is under way. */
const WAITING = new Set<Reason | undefined>(["mfaPending", "automaticPending", "inProgress"]);

function duration(ms: number) {
  if (ms < 100) return "lt100ms";
  if (ms < 500) return "100to500ms";
  if (ms < 1000) return "500msTo1s";
  if (ms < 5000) return "1to5s";
  if (ms < 30000) return "5to30s";
  if (ms < 120000) return "30to120s";
  return "gte120s";
}

type Outcome = "success" | "error" | "pending" | "unknown";
interface Counter {
  kind: "tool" | "auth" | "method";
  name: string;
  outcome: Outcome;
  reason: Reason;
  duration: ReturnType<typeof duration>;
  count: number;
}
type Row = Counter
  | { kind: "session"; name: string; count: number }
  | { kind: "file"; name: string; count: number; units: number }
  | { kind: "setup"; name: "started" | "fresh" | "completed"; count: 1 };
type Settings = Pick<AppConfig, "baseUrl" | "telemetry" | "telemetryExtras" | "telemetryInstallation" | "serverMode" | "envAccessToken" | "envSessionCookie">;
interface Report {
  v: 1;
  day: string;
  installation: string;
  batch: string;
  version: string;
  client: Client;
  nodeMajor: number;
  protocol: Protocol;
  os: "macos" | "windows" | "linux" | "other";
  school?: string;
  arch?: ReturnType<typeof runtimeArch>;
  details?: {
    mode: "stdio" | "http" | "setup" | "unknown";
    telemetryInstallation: "new" | "existing" | "unknown";
    install: ReturnType<typeof installMethod>;
    access: "token" | "cookie" | "browser" | "unknown";
  };
  history?: ReturnType<typeof visit>["history"];
  age?: number;
  rows: Row[];
}

type Transport = (report: Report) => Promise<void>;
const post = async (report: Report | DiagnosticReport) => {
  const endpoint = report.v === 2 ? new URL("/v1/diagnostics", ENDPOINT) : ENDPOINT;
  const response = await fetch(endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(report),
    redirect: "error", credentials: "omit", signal: AbortSignal.timeout(3000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error("Report rejected");
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function installationId(): Promise<{ id: string; created: boolean } | undefined> {
  const file = join(dirname(getConfigStorePath()), "telemetry-id");
  // Concurrent runtimes must adopt the same id.
  const id = randomUUID();
  // An installation configured only by environment variables has no directory yet.
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, id, { flag: "wx", mode: 0o600 });
    return { id, created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await readFile(file, "utf8");
    return UUID.test(existing) ? { id: existing, created: false } : undefined;
  }
}

function metadata(config: Settings, version: string, setup = false) {
  if (config.telemetry !== true || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) return;
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 22 || nodeMajor > 99) return;
  const os = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows"
    : process.platform === "linux" ? "linux" : "other";
  const choices = config.telemetryExtras;
  const data: Pick<Report, "version" | "os" | "nodeMajor" | "school" | "arch" | "details"> = { version, os, nodeMajor };
  if (choices?.school === true) data.school = presetForBaseUrl(config.baseUrl)?.preset.name ?? "Other";
  if (choices?.arch === true) data.arch = runtimeArch(process.arch);
  if (choices?.stats === true) {
    data.details = {
      telemetryInstallation: config.telemetryInstallation ?? "unknown",
      mode: setup ? "setup" : config.serverMode ?? "unknown",
      install: installMethod(fileURLToPath(import.meta.url), existsSync("/.dockerenv"),
        process.env.npm_config_prefix ?? dirname(dirname(process.execPath))),
      access: setup ? "unknown" : config.envAccessToken ? "token" : config.envSessionCookie ? "cookie" : "browser",
    };
  }
  return data;
}

// A setup attempt enters the denominator only after its settings are saved.
// Send completion only for an acknowledged start, even across UTC midnight.
export async function startSetupReport(config: Settings, version: string, fresh: boolean, send: Transport = post) {
  const data = metadata(config, version, true);
  if (!data?.details) return;
  const day = new Date().toISOString().slice(0, 10);
  const identity = await installationId();
  if (!identity) return;
  const installation = identity.id;
  const setup = (name: "started" | "fresh" | "completed") => send({
    ...data, v: 1, day, installation, batch: randomUUID(), client: "unknown", protocol: "unknown",
    rows: [{ kind: "setup", name, count: 1 }],
  });
  const recorded = fresh && identity.created && await rememberDay(installation, day, "setup").catch(() => undefined);
  await setup(recorded ? "fresh" : "started");
  return () => setup("completed");
}

export type LoginMethod = "sso" | "local" | "saved" | "unknown";
export interface ToolUsage {
  diagnostic?: CallDiagnostic;
  authFailure?: AuthFailureKind;
  finish(outcome: "success" | "error", elapsedMs: number, reason?: ErrorKind): void;
  auth(name: AuthPhase | "signIn", outcome: Outcome, elapsedMs: number, reason?: AuthFailureKind, method?: LoginMethod): void;
  file?(bytes: number): void;
}
export type Telemetry = (tool: string, clientName: unknown, era?: Protocol) => ToolUsage;

function sessionLength(ms: number) {
  return ms < 60_000 ? "<1 min" : ms < 300_000 ? "1-5 min" : ms < 900_000 ? "5-15 min"
    : ms < 3_600_000 ? "15-60 min" : "60+ min";
}

/** One buffer per runtime, shared by all of its short-lived MCP servers. */
export function createTelemetry(config: Settings, version: string, send: (report: Report | DiagnosticReport) => Promise<void> = post): Telemetry | undefined {
  const data = metadata(config, version);
  if (!data) return;
  const diagnose = config.telemetryExtras?.diagnostics === true ? diagnosticBuffer(version, data.os, send) : undefined;
  const groups = new Map<string, Row[]>();
  const sessions = new Map<string, { start: number; active: number; timer?: NodeJS.Timeout }>();
  let id: ReturnType<typeof installationId> | undefined;
  let history: ReturnType<typeof rememberDay> | undefined;

  const flush = async (client: Client, protocol: Protocol, day: string, rows: Row[]) => {
    const installation = (await (id ??= installationId()))?.id;
    if (!installation) return;
    for (let i = 0; i < rows.length;) {
      // Round once per tool and batch, so many small files still count toward volume.
      const chunk = rows.slice(i, i + 100).map(row => row.kind === "file" ? { ...row, units: Math.round(row.units) } : row);
      // Reserve 1 KiB for the bounded v1 envelope including optional Stats fields.
      if (Buffer.byteLength(JSON.stringify(chunk)) > 15 * 1024) chunk.length = Math.ceil(chunk.length / 2);
      i += chunk.length;
      const activity = data.details && chunk.some(row => row.kind === "tool")
        ? visit(await history, day) : undefined;
      await send({ ...data, ...activity, v: 1, day, installation, batch: randomUUID(), client, protocol, rows: chunk });
    }
  };

  return (tool, clientName, era) => {
    const protocol = era === "legacy" || era === "modern" ? era : "unknown";
    const client = clientLabel(clientName, !!data.details);
    const sessionKey = client + protocol;
    if (data.details) {
      const session = sessions.get(sessionKey) ?? { start: Date.now(), active: 0 };
      clearTimeout(session.timer);
      session.active++;
      sessions.set(sessionKey, session);
      id ??= installationId().catch(() => undefined);
      history ??= id.then(value => value && rememberDay(value.id, new Date(session.start).toISOString().slice(0, 10), "tool"))
        .catch(() => undefined);
    }
    function buffer() {
      const day = new Date().toISOString().slice(0, 10);
      const key = day + client + protocol;
      const rows = groups.get(key) ?? [];
      if (!rows.length) {
        groups.set(key, rows);
        setTimeout(() => {
          groups.delete(key);
          void flush(client, protocol, day, rows).catch(() => {});
        }, 60_000).unref();
      }
      return rows;
    }
    function count(kind: Counter["kind"], name: string, outcome: Outcome, elapsedMs: number, reason: Reason = "none") {
      if (!REASONS.has(reason)) reason = "unknown";
      const bucket = duration(elapsedMs);
      const rows = buffer();
      const row = rows.find(r => r.kind === kind && r.name === name && r.outcome === outcome
        && r.reason === reason && r.duration === bucket);
      if (row) row.count = Math.min(row.count + 1, 100_000);
      else rows.push({ kind, name, outcome, reason, duration: bucket, count: 1 });
    }
    return {
      diagnostic: diagnose?.(tool),
      finish(outcome, elapsedMs, reason) {
        const failure = this.authFailure;
        const status = WAITING.has(failure) ? "pending" : outcome;
        count("tool", tool, status, elapsedMs, failure ?? reason);
        this.diagnostic?.finish(status, failure ?? reason);
        const session = sessions.get(sessionKey);
        if (!session) return;
        session.active--;
        if (session.active > 0) return;
        const end = Date.now();
        session.timer = setTimeout(() => {
          sessions.delete(sessionKey);
          void flush(client, protocol, new Date(end).toISOString().slice(0, 10),
            [{ kind: "session", name: sessionLength(end - session.start), count: 1 }]).catch(() => {});
        }, 300_000).unref();
      },
      auth(name, outcome, elapsedMs, reason, method = "unknown") {
        if (outcome === "error" && WAITING.has(reason)) outcome = "pending";
        if (name === "signIn" || AUTH_PHASES.includes(name)) count("auth", name, outcome, elapsedMs, reason);
        if (name === "signIn" && data.details) count("method", method, outcome, elapsedMs, reason);
      },
      file(bytes) {
        if (!data.details || !Number.isSafeInteger(bytes) || bytes < 0) return;
        const rows = buffer();
        let row = rows.find(r => r.kind === "file" && r.name === tool);
        if (row?.kind !== "file") {
          row = { kind: "file", name: tool, count: 0, units: 0 };
          rows.push(row);
        }
        row.count = Math.min(100_000, row.count + 1);
        row.units = Math.min(1_000_000_000, row.units + bytes / 65536);
      },
    };
  };
}
