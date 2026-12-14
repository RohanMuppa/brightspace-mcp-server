import { ApiError } from "../api/errors.js";
import { DownloadError } from "./download-errors.js";
import { errorKind } from "./error-kind.js";
import {
  knownReason, ranges, validDiagnostic, workflows,
  type Diagnostic, type Limit, type Operation, type Reason, type SizeSource, type Stage, type Tool,
} from "./diagnostic-schema.js";

export interface DiagnosticReport {
  v: 2;
  version: string;
  os: "macos" | "windows" | "linux" | "other";
  rows: Diagnostic[];
}

const DISK_CODES: Partial<Record<string, Reason>> = {
  EPERM: "diskPermission", EACCES: "diskPermission", ENOSPC: "diskFull", EDQUOT: "diskFull",
  ENAMETOOLONG: "pathTooLong", EBUSY: "fileBusy", EROFS: "readOnly", ENOENT: "missing", ENOTDIR: "notDirectory",
};
const OTHER_CODES: Partial<Record<string, Reason>> = {
  ETIMEDOUT: "timeout", UND_ERR_BODY_TIMEOUT: "timeout", ABORT_ERR: "cancelled",
  ECONNRESET: "transport", EPIPE: "transport", UND_ERR_SOCKET: "transport",
};

function systemCode(error: unknown): string {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  // fetch reports a cut connection as a bare TypeError and puts the code on its cause.
  const code = failure?.code ?? failure?.cause?.code;
  return typeof code === "string" ? code : "";
}

export function failureReason(error: unknown): Reason {
  if (error instanceof DownloadError) {
    // A failed disk write also surfaces as "incomplete"; its cause says which.
    const disk = error.kind === "incomplete" ? DISK_CODES[systemCode(error.cause)] : undefined;
    return disk ?? (knownReason(error.kind) ? error.kind : "unknown");
  }
  const kind = errorKind(error);
  if (kind === "http" && error instanceof ApiError) {
    if (error.status >= 500) return "serverError";
    if (error.status >= 400) return "clientError";
  }
  if (kind !== "unknown") return kind;
  const code = systemCode(error);
  return DISK_CODES[code] ?? OTHER_CODES[code] ?? "unknown";
}

const bounds = [0, 1, 3.5, 10, 25, 50, 100, 500, 1024, 2048, Infinity].map(mib => mib * 1024 * 1024);

type Issue = Pick<Diagnostic, "outcome" | "stage" | "reason">;

export class CallDiagnostic {
  private readonly row: Diagnostic;
  private issue?: Issue;
  private finished = false;
  constructor(name: Tool, private readonly emit: (row: Diagnostic) => void) {
    this.row = { name, operation: "unknown", stage: "validate", event: "call", outcome: "success", reason: "none",
      mode: "none", limit: "unknown", size: "unknown", source: "unknown", count: 1 };
  }

  begin(operation: Operation, stage: Stage) {
    this.row.operation = operation;
    this.step(stage);
  }

  step(stage: Stage) { this.row.stage = stage; }

  file(mode: "inline" | "disk", limit: Limit) {
    this.row.mode = mode;
    this.row.limit = limit;
  }

  measure(bytes: number | undefined, source: SizeSource) {
    if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0) return;
    this.row.size = ranges[bounds.findIndex(bound => bytes <= bound)];
    this.row.source = source;
  }

  header(response: Response) {
    const length = response.headers.get("Content-Length");
    if (length && /^\d+$/.test(length)) this.measure(Number(length), "contentLength");
    this.step("header");
  }

  partial(stage: Stage, reason: Reason = "unreadable") {
    if (!this.issue || this.issue.outcome === "fallback") this.issue = { stage, outcome: "partial", reason };
  }

  caught(stage: Stage, error: unknown) { this.partial(stage, failureReason(error)); }

  fallback(stage: Stage, reason: Reason) {
    this.issue ??= { stage, outcome: "fallback", reason };
  }

  fail(reason: Reason) { this.issue = { stage: this.row.stage, outcome: "error", reason }; }

  accept() {
    this.emit({ ...this.row, stage: "task", outcome: "accepted" });
    this.row.event = "completion";
  }

  finish(outcome: "success" | "error" | "pending", reason: unknown, event: Diagnostic["event"] = "call") {
    if (this.finished || this.row.event !== event) return;
    this.finished = true;
    const cause = knownReason(reason) && reason !== "none" ? reason : "unknown";
    if (event === "call" && cause !== "unknown" && outcome === "success") {
      this.issue = { stage: "auth", outcome: "partial", reason: cause };
    }
    if (outcome === "pending") this.issue = { stage: "auth", outcome, reason: cause };
    else if (outcome === "error" && this.issue?.outcome !== "error") this.fail(cause);
    this.emit({ ...this.row, ...this.issue });
  }
}

// One independent buffer across app families and protocols. No ID, batch key, client clock or retry.
export function diagnosticBuffer(version: string, os: DiagnosticReport["os"], send: (body: DiagnosticReport) => Promise<void>) {
  const pending = new Map<string, Diagnostic>();
  async function flush() {
    const rows = [...pending.values()];
    pending.clear();
    // Fixed ASCII labels, at most 40 rows. The longest possible batch is tested against 16 KiB.
    for (let i = 0; i < rows.length; i += 40) {
      await send({ v: 2, version, os, rows: rows.slice(i, i + 40) });
    }
  }
  function record(row: Diagnostic) {
    if (!validDiagnostic(row)) return;
    const key = JSON.stringify(row);
    const existing = pending.get(key);
    if (existing) existing.count = Math.min(100000, existing.count + 1);
    else if (pending.size < 1000) {
      if (!pending.size) setTimeout(() => { void flush().catch(() => {}); }, 75_000 + Math.random() * 30_000).unref();
      pending.set(key, row);
    }
  }
  return (name: string) => Object.hasOwn(workflows, name) ? new CallDiagnostic(name as Tool, record) : undefined;
}
