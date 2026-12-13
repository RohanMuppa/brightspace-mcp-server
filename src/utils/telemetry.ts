import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AUTH_PHASES, type AuthPhase } from "../auth/auth-phases.js";
import type { AuthFailureKind } from "../auth/auth-runner.js";
import { getConfigStorePath } from "./config-store.js";
import { ERROR_KINDS, type ErrorKind } from "./error-kind.js";
import { clientLabel, ENDPOINT, reportingAvailable, type Client } from "./telemetry-settings.js";

type Protocol = "legacy" | "modern" | "unknown";
type Reason = "none" | ErrorKind | AuthFailureKind;
const REASONS = new Set<Reason>(["none", ...ERROR_KINDS, "busy", "cooldown", "unsupported", "secureStorage",
  "transport", "timeout", "failed", "mfaPending", "automaticPending", "inProgress", "browserInstall",
  "dependencyMissing", "cancelled", "mfaHeld", "stuck"]);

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
interface Row {
  kind: "tool" | "auth";
  name: string;
  outcome: Outcome;
  reason: Reason;
  duration: ReturnType<typeof duration>;
  count: number;
}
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
  rows: Row[];
}

type Transport = (report: Report) => Promise<void>;
const post: Transport = async report => {
  const response = await fetch(ENDPOINT, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(report),
    redirect: "error", credentials: "omit", signal: AbortSignal.timeout(3000),
  });
  await response.body?.cancel();
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function installationId(): Promise<string | undefined> {
  const file = join(dirname(getConfigStorePath()), "telemetry-id");
  // Setup already created the directory. Concurrent runtimes must adopt the same id.
  const id = randomUUID();
  try {
    await writeFile(file, id, { flag: "wx", mode: 0o600 });
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await readFile(file, "utf8");
    return UUID.test(existing) ? existing : undefined;
  }
}

export interface ToolUsage {
  authFailure?: AuthFailureKind;
  finish(outcome: "success" | "error", elapsedMs: number, reason?: ErrorKind): void;
  auth(name: AuthPhase | "signIn", outcome: Outcome, elapsedMs: number, reason?: AuthFailureKind): void;
}
export type Telemetry = (tool: string, clientName: unknown, era?: Protocol) => ToolUsage;

/** One buffer per runtime, shared by all of its short-lived MCP servers. */
export function createTelemetry(
  enabled: boolean | undefined, version: string, send: Transport | undefined = reportingAvailable ? post : undefined,
): Telemetry | undefined {
  if (!enabled || !send || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) return;
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 22 || nodeMajor > 99) return;
  const os = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows"
    : process.platform === "linux" ? "linux" : "other";
  const groups = new Map<string, Row[]>();
  let id: Promise<string | undefined> | undefined;

  const flush = async (client: Client, protocol: Protocol, day: string, rows: Row[]) => {
    const installation = await (id ??= installationId());
    if (!installation) return;
    for (let i = 0; i < rows.length; i += 100) {
      await send({ v: 1, day, installation, batch: randomUUID(), version, client, os, nodeMajor, protocol, rows: rows.slice(i, i + 100) });
    }
  };

  return (tool, clientName, era) => {
    const protocol = era === "legacy" || era === "modern" ? era : "unknown";
    const client = clientLabel(clientName);
    function count(kind: Row["kind"], name: string, outcome: Outcome, elapsedMs: number, reason: Reason = "none") {
      if (!REASONS.has(reason)) reason = "unknown";
      const bucket = duration(elapsedMs);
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
      const row = rows.find(r => r.kind === kind && r.name === name && r.outcome === outcome
        && r.reason === reason && r.duration === bucket);
      if (row) row.count = Math.min(row.count + 1, 100_000);
      else rows.push({ kind, name, outcome, reason, duration: bucket, count: 1 });
    }
    return {
      finish(outcome, elapsedMs, reason) {
        const failure = this.authFailure;
        const pending = failure === "mfaPending" || failure === "automaticPending" || failure === "inProgress";
        count("tool", tool, pending ? "pending" : outcome, elapsedMs, failure ?? reason);
      },
      auth(name, outcome, elapsedMs, reason) {
        if (name === "signIn" || AUTH_PHASES.includes(name)) count("auth", name, outcome, elapsedMs, reason);
      },
    };
  };
}
