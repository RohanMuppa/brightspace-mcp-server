export const headings = ["Active installations", "Daily activity", "Tool calls and sign-in phases", "Client mix", "Daily outcomes",
  "Tool calls by school", "Tool calls by Node architecture", "Most used tools by school",
  "Background sign-in by school", "Background sign-in methods", "Server, installation and access methods",
  "Version adoption by daily tool call share", "Files saved to disk", "Sessions by duration",
  "Interactive setup after settings save", "Exact-day retention over 60 days", "Anonymous tool diagnostics", "Tool history by installation"];
function escape(value) {
  return String(value ?? "N/A").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function table({ results: rows }, index) {
  const title = `<h2>${headings[index]}</h2>`;
  if (!rows.length) return title + "<p>No reports yet.</p>";
  const keys = Object.keys(rows[0]);
  const columns = keys.map(key => `<th>${escape(key.replaceAll("_", " "))}</th>`).join("");
  const body = rows.map(row => `<tr>${keys.map(key => `<td>${escape(row[key])}</td>`).join("")}</tr>`).join("");
  return `${title}<div><table><thead><tr>${columns}</tr></thead><tbody>${body}</tbody></table></div>`;
}

export function render(results, now = new Date(), source = "Local snapshot") {
  if (results.length !== headings.length || !results.every(query => query.success)) {
    throw new Error("Expected all aggregate results from dashboard.sql");
  }
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="robots" content="noindex">
<title>Brightspace usage | ${source}</title>
<style>
body{max-width:940px;margin:3rem auto;padding:0 1rem;color:#17293c;background:#f5f8fa;font:16px/1.5 system-ui}
h2{margin:2rem 0 .6rem;font-size:1.2rem}p{color:#465c70}div{overflow:auto;border:1px solid #dce3eb;border-radius:10px}
table{border-collapse:collapse;width:100%;background:white;font-variant-numeric:tabular-nums}
td,th{text-align:left;padding:.6rem 1rem;white-space:nowrap;border-bottom:1px solid #ebeff3}
th{background:#153953;color:white;text-transform:capitalize}tr:hover{background:#edf8f6}
div:first-of-type td{font-weight:700;font-size:1.6rem;color:#086956}
@media(max-width:600px){body{margin:1rem auto;font-size:15px}td,th{padding:.5rem .7rem}div:first-of-type td{font-size:1.3rem}}
</style><h1>Brightspace usage</h1>
<p>${source} · ${now.toISOString().slice(0, 10)} UTC · Last 30 days</p>
<p>Active means an installation reported a tool call. Counts are not verified people.
Returning means a later UTC day than the first opted-in tool use, even after a gap over 30 days.
A fresh setup created settings here. Earlier use on another installation is unknown.</p>
<p>Optional tables include only shared fields. School and Node architecture count calls.
Stats links 30 days of tool outcomes by hashed installation ID. Labels show only the first 12 hex digits.
Original setup is the saved new, existing or unknown label. It never dates an acquisition.
Sessions group activity by runtime, app family and protocol until five minutes idle.</p>
<p>Only cohort totals cover 60 days. The denominator is installations first observed on that day.
N/A means the return day has not ended or a reliable rate is unavailable. Missing reports can skew rates.</p>
<p>Success rates count only completed successes and errors. Pending and unknown outcomes do not enter the denominator.
Waiting for sign-in approval on a phone is pending, never an error. A sign-in that timed out unapproved is an error.</p>
<p>Diagnostics counts observations from a separate opt-in. Each call has one outcome, including partial answers
and fallbacks. Accepted syncs appear as pending in call totals. Completion rows show how background work ended.
Do not add diagnostics to call totals. Size ranges are in MiB or GiB, with the upper endpoint included.
A lower bound counts bytes received before the stream stopped.</p>
${results.map(table).join("")}</html>`;
}
