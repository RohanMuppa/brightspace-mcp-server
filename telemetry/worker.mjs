const tools = new Set([
  "download_course_files", "download_dropbox_submission_file", "download_file",
  "export_due_dates_calendar", "get_announcement_files", "get_announcements",
  "get_assignment_files", "get_assignment_rubric", "get_assignments", "get_available_groups",
  "get_calendar_events", "get_classlist_emails", "get_course_content", "get_discussions",
  "get_dropbox_feedback", "get_dropbox_folders", "get_dropbox_submissions",
  "get_dropbox_user_submissions", "get_my_courses", "get_my_grades", "get_my_groups",
  "get_roster", "get_rubrics_for_object", "get_server_info", "get_syllabus",
  "get_upcoming_due_dates", "get_video_transcript", "get_whats_new",
  "mark_course_files_saved", "search_course", "sign_in", "sign_out",
]);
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

function validRow(row) {
  return row && Object.keys(row).length === 6 &&
    ((row.kind === "tool" && tools.has(row.name)) || (row.kind === "auth" && phases.has(row.name))) &&
    ["success", "error", "pending", "unknown"].includes(row.outcome) &&
    reasons.has(row.reason) && durations.has(row.duration) &&
    Number.isInteger(row.count) && row.count > 0 && row.count <= 100000;
}

function valid(report) {
  const now = Date.now();
  const recent = [now, now - 86400000].map(time => new Date(time).toISOString().slice(0, 10));
  return report && Object.keys(report).length === 10 && report.v === 1 && recent.includes(report.day) &&
    Number.isInteger(report.nodeMajor) && report.nodeMajor >= 22 && report.nodeMajor <= 99 &&
    ["legacy", "modern", "unknown"].includes(report.protocol) &&
    typeof report.installation === "string" && uuid.test(report.installation) &&
    typeof report.batch === "string" && uuid.test(report.batch) && report.batch !== report.installation &&
    typeof report.version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(report.version) &&
    ["claude-code", "claude-desktop", "codex-cli", "codex-desktop", "unknown"].includes(report.client) &&
    ["macos", "windows", "linux", "other"].includes(report.os) &&
    Array.isArray(report.rows) && report.rows.length > 0 && report.rows.length <= 100 && report.rows.every(validRow);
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

export default {
  async fetch(request, { DB, INGEST }) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/counts") {
      return new Response(null, { status: 404 });
    }
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
      return new Response(null, { status: 415 });
    }
    const report = await readReport(request).catch(() => null);
    if (!valid(report)) return new Response(null, { status: 400 });
    if (INGEST && !(await INGEST.limit({ key: "counts" })).success) return new Response(null, { status: 429 });
    const { installation, batch, day, version, client, os, protocol, nodeMajor, rows } = report;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(installation));
    const writes = [
      DB.prepare("INSERT OR IGNORE INTO reports (batch, day, version, client, os, protocol, node_major, counters) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(batch, day, version, client, os, protocol, nodeMajor, JSON.stringify(rows)),
    ];
    if (rows.some(row => row.kind === "tool")) {
      writes.push(DB.prepare("INSERT OR IGNORE INTO activity (day, installation) VALUES (?, ?)").bind(day, digest));
    }
    await DB.batch(writes);
    return new Response(null, { status: 204 });
  },

  async scheduled(event, { DB }) {
    const cutoff = new Date(event.scheduledTime - 29 * 86400000).toISOString().slice(0, 10);
    await DB.batch([
      DB.prepare("DELETE FROM activity WHERE day < ?").bind(cutoff),
      DB.prepare("DELETE FROM reports WHERE day < ?").bind(cutoff),
    ]);
  },
};
