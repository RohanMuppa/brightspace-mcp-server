import { readFileSync } from "node:fs";

const results = JSON.parse(readFileSync(0, "utf8"));
const headings = ["Active installations", "Daily activity", "Tool calls and sign-in phases", "Client mix", "Daily outcomes"];
if (results.length !== headings.length || !results.every(query => query.success)) {
  throw new Error("Expected all aggregate results from dashboard.sql");
}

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

process.stdout.write(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Brightspace usage | Local report</title>
<style>
body{max-width:940px;margin:3rem auto;padding:0 1rem;color:#17293c;background:#f5f8fa;font:16px/1.5 system-ui}
h2{margin:2rem 0 .6rem;font-size:1.2rem}p{color:#465c70}div{overflow:auto;border:1px solid #dce3eb;border-radius:10px}
table{border-collapse:collapse;width:100%;background:white;font-variant-numeric:tabular-nums}
td,th{text-align:left;padding:.6rem 1rem;white-space:nowrap;border-bottom:1px solid #ebeff3}
th{background:#153953;color:white;text-transform:capitalize}tr:hover{background:#edf8f6}
div:first-of-type td{font-weight:700;font-size:1.6rem;color:#086956}
</style><h1>Brightspace usage</h1>
<p>Local snapshot · ${new Date().toISOString().slice(0, 10)} UTC · Last 30 days</p>
<p>Active means an installation reported a tool call. Counts are not verified people.
Returning means seen on an earlier day in this window. First seen does not prove a new install.</p>
<p>Success rates count only completed successes and errors. Pending and unknown outcomes do not enter the denominator.</p>
${results.map(table).join("")}</html>`);
