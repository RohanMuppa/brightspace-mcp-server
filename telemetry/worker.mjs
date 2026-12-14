import { validDiagnostic, workflows } from "../src/utils/diagnostic-schema.ts";

const tools = new Set(Object.keys(workflows));
const phases = new Set(["launch", "navigation", "silentSso", "credentials", "approvalWait", "token", "signIn"]);
const reasons = new Set([
  "none", "unknown", "invalidInput", "destination", "notFound", "permission", "auth", "rateLimited",
  "http", "transport", "providerBlocked", "unsupportedFormat", "rejectedFile", "busy", "cooldown",
  "unsupported", "secureStorage", "timeout", "failed", "mfaPending", "automaticPending", "inProgress",
  "browserInstall", "dependencyMissing", "cancelled", "mfaHeld", "stuck",
]);
const durations = new Set(["lt100ms", "100to500ms", "500msTo1s", "1to5s", "5to30s", "30to120s", "gte120s"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maxBytes = 16384;

const schools = new Set([
  "TU Delft", "Leiden University", "Utrecht University", "Purdue University", "SUNY",
  "Western University", "CUNY", "Ngee Ann Polytechnic", "McGill University",
  "Memorial University of Newfoundland", "Pontificia Universidad Javeriana Cali", "Other",
]);
const arches = new Set(["arm", "arm64", "ia32", "x64", "ppc64", "riscv64", "s390x", "loong64", "other"]);
const clients = new Set(["claude-code", "claude-desktop", "codex-cli", "codex-desktop", "unknown"]);
const fields = new Set(["v", "day", "installation", "batch", "version", "client", "nodeMajor", "protocol", "os", "rows",
  "school", "arch", "details", "history", "age"]);

function validRow(row, details) {
  if (!row || !Number.isInteger(row.count) || row.count <= 0 || row.count > 100000) return false;
  const keys = Object.keys(row).length;
  if (details?.mode === "setup") {
    return keys === 3 && row.kind === "setup" && ["started", "fresh", "completed"].includes(row.name) && row.count === 1;
  }
  if (details && row.kind === "session") {
    return keys === 3 && ["<1 min", "1-5 min", "5-15 min", "15-60 min", "60+ min"].includes(row.name);
  }
  if (details && row.kind === "file") {
    return keys === 4 && ["download_file", "download_course_files", "download_dropbox_submission_file", "get_syllabus"].includes(row.name)
      && Number.isInteger(row.units) && row.units >= 0 && row.units <= 1000000000;
  }
  return keys === 6 &&
    ((row.kind === "tool" && tools.has(row.name)) || (row.kind === "auth" && phases.has(row.name)) ||
      (details && row.kind === "method" && ["sso", "local", "saved", "unknown"].includes(row.name))) &&
    ["success", "error", "pending", "unknown"].includes(row.outcome) &&
    reasons.has(row.reason) && durations.has(row.duration);
}

function validExtras(report) {
  if (report.school !== undefined && !schools.has(report.school)) return false;
  if (report.arch !== undefined && !arches.has(report.arch)) return false;
  const { details, history, age } = report;
  if (details === undefined) return history === undefined && age === undefined && clients.has(report.client);
  if (!details || Object.keys(details).length !== 4 ||
      !["new", "existing", "unknown"].includes(details.telemetryInstallation) ||
      !["stdio", "http", "unknown", "setup"].includes(details.mode) ||
      !["npx", "global-npm", "docker", "unknown"].includes(details.install) ||
      !["browser", "token", "cookie", "unknown"].includes(details.access)) return false;
  if (!clients.has(report.client) && !["claude", "cursor", "chatgpt", "codex"].includes(report.client)) return false;
  if (details.mode === "setup" && (report.rows.length !== 1 || report.client !== "unknown" ||
      report.protocol !== "unknown" || details.access !== "unknown")) return false;
  if (!report.rows.some(row => row?.kind === "tool")) return history === undefined && age === undefined;
  if (history === "firstFresh" || history === "firstUnknown") return age === 0;
  if (history === "returning") return age === undefined || [1, 7, 30].includes(age);
  return history === "unknown" && age === undefined;
}

function valid(report) {
  const now = Date.now();
  const recent = [now, now - 86400000].map(time => new Date(time).toISOString().slice(0, 10));
  return report && Object.keys(report).every(key => fields.has(key)) && report.v === 1 && recent.includes(report.day) &&
    Number.isInteger(report.nodeMajor) && report.nodeMajor >= 22 && report.nodeMajor <= 99 &&
    ["legacy", "modern", "unknown"].includes(report.protocol) &&
    typeof report.installation === "string" && uuid.test(report.installation) &&
    typeof report.batch === "string" && uuid.test(report.batch) && report.batch !== report.installation &&
    typeof report.version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(report.version) &&
    ["macos", "windows", "linux", "other"].includes(report.os) &&
    Array.isArray(report.rows) && report.rows.length > 0 && report.rows.length <= 100 && validExtras(report) &&
    report.rows.every(row => validRow(row, report.details));
}

async function readReport(request) {
  if (!request.body || Number(request.headers.get("content-length")) > maxBytes) return null;
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  for await (const chunk of request.body) {
    if (length + chunk.length > maxBytes) return null;
    bytes.set(chunk, length);
    length += chunk.length;
  }
  return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
}

function validDiagnostics(report) {
  return report && Object.keys(report).length === 4 && report.v === 2 &&
    typeof report.version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(report.version) &&
    ["macos", "windows", "linux", "other"].includes(report.os) &&
    Array.isArray(report.rows) && report.rows.length > 0 && report.rows.length <= 40 &&
    report.rows.every(validDiagnostic);
}

async function aggregate(DB, report) {
  // Aggregate at ingestion. Neither the request boundary nor a link to reports survives.
  await DB.batch([DB.prepare(`INSERT INTO diagnostics
    (day, version, os, tool, operation, stage, outcome, event, reason, mode, size_range, size_source, size_limit, observations)
    SELECT date('now'), ?, ?, value ->> '$.name', value ->> '$.operation', value ->> '$.stage',
      value ->> '$.outcome', value ->> '$.event', value ->> '$.reason', value ->> '$.mode',
      value ->> '$.size', value ->> '$.source', value ->> '$.limit', value ->> '$.count'
    FROM json_each(?) WHERE true
    ON CONFLICT DO UPDATE SET observations = observations + excluded.observations`)
    .bind(report.version, report.os, JSON.stringify(report.rows))]);
}

export default {
  async fetch(request, { DB, INGEST }) {
    const path = new URL(request.url).pathname;
    const diagnostic = path === "/v1/diagnostics";
    if (request.method !== "POST" || (!diagnostic && path !== "/v1/counts")) {
      return new Response(null, { status: 404 });
    }
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
      return new Response(null, { status: 415 });
    }
    const report = await readReport(request).catch(() => null);
    if (!(diagnostic ? validDiagnostics(report) : valid(report))) return new Response(null, { status: 400 });
    if (INGEST && !(await INGEST.limit({ key: diagnostic ? "diagnostics" : "counts" })).success) return new Response(null, { status: 429 });
    if (diagnostic) {
      await aggregate(DB, report);
      return new Response(null, { status: 204 });
    }
    const { installation, batch, day, version, client, os, protocol, nodeMajor, rows } = report;
    const { school, arch, details, history, age } = report;
    const writes = [];
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(installation));
    if (rows.some(row => row.kind === "tool")) {
      // D1 executes the batch in one transaction. Check both keys before
      // inserting today's activity so retries and a second app count once.
      if (age !== undefined) {
        writes.push(DB.prepare(`INSERT INTO cohorts (first_day, observed, fresh, d1, d7, d30)
          SELECT date(?, ?), ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM activity WHERE day = ? AND installation = ? AND history IS NOT NULL AND history <> 'unknown')
            AND NOT EXISTS (SELECT 1 FROM reports WHERE batch = ?)
          ON CONFLICT(first_day) DO UPDATE SET observed = observed + excluded.observed,
            fresh = fresh + excluded.fresh, d1 = d1 + excluded.d1, d7 = d7 + excluded.d7, d30 = d30 + excluded.d30`)
          .bind(day, `-${age} days`, Number(age === 0), Number(history === "firstFresh"),
            Number(age === 1), Number(age === 7), Number(age === 30), day, digest, batch));
      }
      writes.push(DB.prepare(`INSERT INTO activity (day, installation, history)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM reports WHERE batch = ?)
        ON CONFLICT(day, installation) DO UPDATE SET history = excluded.history
          WHERE activity.history IS NULL OR (activity.history = 'unknown' AND excluded.history IS NOT NULL)`)
        .bind(day, digest, history ?? null, batch));
    }
    writes.push(DB.prepare(`INSERT OR IGNORE INTO reports
      (batch, day, version, client, os, protocol, node_major, counters, school, arch, details, installation_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(batch, day, version, client, os, protocol, nodeMajor, JSON.stringify(rows),
        school ?? null, arch ?? null, details ? JSON.stringify(details) : null, details ? digest : null));
    await DB.batch(writes);
    return new Response(null, { status: 204 });
  },

  async scheduled(event, { DB }) {
    const cutoff = new Date(event.scheduledTime - 29 * 86400000).toISOString().slice(0, 10);
    await DB.batch([
      DB.prepare("DELETE FROM diagnostics WHERE day < ?").bind(cutoff),
      DB.prepare("DELETE FROM activity WHERE day < ?").bind(cutoff),
      DB.prepare("DELETE FROM reports WHERE day < ?").bind(cutoff),
      DB.prepare("DELETE FROM cohorts WHERE first_day < date(?, '-30 days')").bind(cutoff),
    ]);
  },
};
