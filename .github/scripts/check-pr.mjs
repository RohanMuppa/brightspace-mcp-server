// Checks a pull request against the rules in AGENTS.md that can be read off
// its text and its diff. Run by .github/workflows/pr-rules.yml; run it by hand
// the same way:
//   BASE_REF=origin/main PR_TITLE="fix: x" PR_BODY="" node .github/scripts/check-pr.mjs
// Which rule each check belongs to is in .github/contributing-rules.json, and
// the rules are explained in docs/internals/releasing.md.
//
// A check that cannot run is an error, never a pass: a missing base ref, a
// shallow clone, an empty diff, an empty commit list or a table it cannot
// read all stop the run.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const COMMIT_TYPES = ["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"];
const CONVENTIONAL = new RegExp(`^(?:${COMMIT_TYPES.join("|")})(?:\\([^()\\s]+\\))?!?: \\S`);
// The subject GitHub's revert button writes, and the prefixes autosquash adds.
// Neither is accepted as a PR title: the title is the commit that lands on main.
const REVERT_SUBJECT = /^Revert "/;
const AUTOSQUASH_PREFIX = /^(?:fixup|squash|amend)! /;

// Names an AI tool signs a trailer with. Bare first names (Devin, Aider, Cursor) are left out of the trailer list: they are also people.
const TRAILER_NAMES = "claude(?: code)?|anthropic|(?:github )?copilot|chatgpt|openai|codex|cursor agent|gemini (?:cli|code assist)|devin ai|aider \\(";
const GENERATED_NAMES = `${TRAILER_NAMES}|cursor|gemini|devin|aider|windsurf`;
const AI_TRAILER = new RegExp(`^[ \\t]*co-authored-by:[^<\\n]*\\b(?:${TRAILER_NAMES})|^[ \\t]*co-authored-by:[^\\n]*<noreply@(?:anthropic|openai)\\.com>`, "im");
const AI_GENERATED = new RegExp(`(?:generated|made|created|written) (?:with|by|using)\\s+\\[?(?:${GENERATED_NAMES})\\b`, "i");

// What ships in the npm package, so what needs a new version.
const SHIPS = (file) => file.startsWith("src/") || file.startsWith("skills/") ||
  ["package.json", "README.md", "LICENSE", "scripts/install-browser.cjs"].includes(file);

const NOT_USER_VISIBLE = /^[ \t]*(?:[-*][ \t]*)?not user-visible\b/im;

/** The text without HTML comments. A scan, so an unclosed comment cannot make it slow. */
export function stripComments(text) {
  let out = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("<!--", from);
    if (open < 0) return out + text.slice(from);
    const close = text.indexOf("-->", open + 4);
    if (close < 0) return out + text.slice(from, open);
    out += text.slice(from, open);
    from = close + 3;
  }
}

/** The subject of a commit or PR title that is not a conventional commit, else null. */
export function badSubject(subject, { commit = false } = {}) {
  const text = commit ? subject.replace(AUTOSQUASH_PREFIX, "") : subject;
  if (CONVENTIONAL.test(text) || (commit && REVERT_SUBJECT.test(text))) return null;
  return `"${subject}" is not a conventional commit. Start it with one of ${COMMIT_TYPES.map((t) => `${t}:`).join(" ")} (a scope is fine: fix(auth): ...).`;
}

/** The first line of AI attribution in a text, else null. */
export function findAttribution(text) {
  const match = AI_TRAILER.exec(text) ?? AI_GENERATED.exec(text);
  return match ? match[0].trim() : null;
}

/**
 * The "Read before you change" table of AGENTS.md as rows of
 * { triggers, docs }: the paths whose change calls for a doc, and the docs
 * the row names. A path ending in "/" means everything under it.
 */
export function parseReadTable(agents) {
  const lines = agents.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^##\s+Read before you change\s*$/.test(line));
  if (start < 0) throw new Error('AGENTS.md has no "## Read before you change" section');
  const rows = [];
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    if (!lines[i].startsWith("|")) continue;
    const cells = lines[i].split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 3 || /^[-: ]+$/.test(cells[0]) || /^you are changing$/i.test(cells[0])) continue;
    const ticks = (cell) => [...cell.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]);
    const triggers = ticks(cells[0]).filter((token) => /^(?:src|tests|scripts|skills|docs|\.github)\//.test(token));
    const docs = new Set();
    for (const cell of cells.slice(1)) {
      for (const m of cell.matchAll(/\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g)) if (!/^[a-z][a-z0-9+.-]*:/i.test(m[1])) docs.add(m[1]);
      for (const token of ticks(cell)) if (/\/$|\.(?:md|json|example)$/.test(token)) docs.add(token);
    }
    rows.push({ triggers, docs: [...docs] });
  }
  return rows;
}

const covers = (pattern, file) => (pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern);

/** Rows whose docs a changed file calls for. A file belongs to its most specific row only. */
function triggeredRows(changed, rows) {
  const hits = new Map();
  for (const file of changed) {
    let best = 0;
    let bestRows = [];
    for (const row of rows) {
      const length = Math.max(0, ...row.triggers.filter((t) => covers(t, file)).map((t) => t.length));
      if (length === 0 || length < best) continue;
      if (length > best) bestRows = [];
      best = length;
      bestRows.push(row);
    }
    for (const row of bestRows) hits.set(row, [...(hits.get(row) ?? []), file]);
  }
  return hits;
}

/**
 * Pure rule check. Input: title, body, author, commits [{sha, subject, message}],
 * merges (merge commits, same shape, checked only for attribution),
 * changed [paths], baseVersion, headVersion, rows (from parseReadTable).
 * Output: failures and warnings, each { rule, message }.
 */
export function evaluate({ title, body, author, commits, merges = [], changed, baseVersion, headVersion, versionNewer, rows }) {
  const failures = [];
  const warnings = [];

  const isBot = /\[bot\]$/i.test(author);
  const bad = isBot ? null : badSubject(title);
  if (bad) failures.push({ rule: "rule:conventional-commits", message: `PR title: ${bad} Squash merge uses the title as the commit subject.` });
  for (const commit of isBot ? [] : commits) {
    const problem = badSubject(commit.subject, { commit: true });
    if (problem) failures.push({ rule: "rule:conventional-commits", message: `Commit ${commit.sha.slice(0, 7)}: ${problem}` });
  }

  // Merge commits skip the subject rule, but a squash merge still copies their trailers into main.
  // **Why:** #548 reached main with a Co-authored-by line from a merge commit (2026-12-14).
  const texts = [["PR title", title], ["PR description", body],
    ...commits.map((c) => [`Commit ${c.sha.slice(0, 7)}`, c.message]),
    ...merges.map((c) => [`Merge commit ${c.sha.slice(0, 7)}`, c.message])];
  for (const [where, text] of texts) {
    const found = findAttribution(text);
    if (found) failures.push({ rule: "rule:no-ai-attribution", message: `${where} has AI attribution ("${found}"). Remove it. Reword the commit with git commit --amend or an interactive rebase.` });
  }

  const shipping = changed.filter(SHIPS);
  if (shipping.length > 0 && !isBot) {
    if (!versionNewer(headVersion, baseVersion)) {
      failures.push({
        rule: "rule:version-bump",
        message: `${shipping.slice(0, 3).join(", ")}${shipping.length > 3 ? ", ..." : ""} ships to users, so package.json "version" must be newer than the ${baseVersion} on the base branch, but it is ${headVersion}. Bump it in package.json, package-lock.json and server.json and add a CHANGELOG.md entry. If main already took that number, merge main and take the next one.`,
      });
    }
  }

  if (!NOT_USER_VISIBLE.test(stripComments(body))) {
    for (const [row, files] of triggeredRows(changed, rows)) {
      if (changed.some((file) => row.docs.some((doc) => covers(doc, file)))) continue;
      warnings.push({
        rule: "rule:docs-updated",
        message: `${files.slice(0, 3).join(", ")}${files.length > 3 ? ", ..." : ""} changed, but none of ${row.docs.join(", ")} did. If a user would notice, update the doc. If not, add a line "Not user-visible: <why>" to the PR description.`,
      });
    }
  }
  return { failures, warnings };
}

// PR titles and commit subjects reach the messages. A newline followed by
// "::" in one of them would otherwise start a workflow command of its own.
const escapeData = (text) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const oneLine = (text) => text.replace(/\s*\n\s*/g, " ");

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function versionAt(ref) {
  const version = JSON.parse(git(["show", `${ref}:package.json`])).version;
  if (typeof version !== "string" || version === "") throw new Error(`package.json at ${ref} has no version`);
  return version;
}

/** Reads the PR from git: the commits and files that HEAD adds on top of the base ref. */
function readPullRequest(baseRef) {
  if (git(["rev-parse", "--is-shallow-repository"]).trim() !== "false") {
    throw new Error("the clone is shallow, so the diff against the base cannot be trusted. Check out with fetch-depth: 0.");
  }
  try {
    git(["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]);
  } catch {
    throw new Error(`base ref ${baseRef} does not exist in this clone. Fetch it before running the check.`);
  }
  const mergeBase = git(["merge-base", baseRef, "HEAD"]).trim();
  const changed = git(["diff", "--name-only", "--no-renames", "-z", `${mergeBase}..HEAD`]).split("\0").filter(Boolean);
  if (changed.length === 0) throw new Error(`HEAD has no file changes against ${baseRef}, so there is nothing to check.`);
  // -z ends each commit with a NUL, which git never allows inside a message, so no message can hide the records after it.
  const read = (filter) => git(["log", filter, "-z", "--format=%H%n%s%n%B", `${mergeBase}..HEAD`])
    .split("\0").filter((record) => record.trim() !== "").map((record) => {
    const first = record.indexOf("\n");
    const second = record.indexOf("\n", first + 1);
    if (first < 0 || second < 0) throw new Error(`could not read a commit from git log: ${JSON.stringify(record.slice(0, 80))}`);
    return { sha: record.slice(0, first), subject: record.slice(first + 1, second), message: record.slice(second + 1) };
  });
  const commits = read("--no-merges");
  if (commits.length === 0) throw new Error(`HEAD has no commits of its own on top of ${baseRef}, so there is nothing to check.`);
  return { changed, commits, merges: read("--merges"), baseVersion: versionAt(baseRef), headVersion: versionAt("HEAD") };
}

function versionNewer(a, b) {
  return execFileSync(process.execPath, [join(HERE, "semver-newer.mjs"), a, b], { encoding: "utf8" }).trim() === "true";
}

function main() {
  const required = (name) => {
    const value = process.env[name];
    if (value === undefined || (name !== "PR_BODY" && value === "")) throw new Error(`${name} is not set`);
    return value;
  };
  const body = required("PR_BODY");
  const baseRef = required("BASE_REF");
  const title = required("PR_TITLE");
  const author = process.env.PR_AUTHOR ?? "";
  const rows = parseReadTable(readFileSync(join(HERE, "..", "..", "AGENTS.md"), "utf8"));
  if (rows.length < 5 || rows.some((row) => row.triggers.length === 0 || row.docs.length === 0)) {
    throw new Error("rule:read-before-change: could not read the 'Read before you change' table in AGENTS.md. Fix the table or the parser in this script.");
  }
  const pr = readPullRequest(baseRef);
  const { failures, warnings } = evaluate({ title, body, author, versionNewer, rows, ...pr });

  const annotate = process.env.GITHUB_ACTIONS === "true";
  for (const [level, list] of [["error", failures], ["warning", warnings]]) {
    for (const { rule, message } of list) {
      console.log(annotate ? `::${level} title=${rule}::${escapeData(message)}` : `${level}: ${rule} ${oneLine(message)}`);
    }
  }
  console.log(`${pr.commits.length} commits, ${pr.changed.length} files: ${failures.length} failures, ${warnings.length} warnings. Rules: AGENTS.md. How CI checks them: docs/internals/releasing.md.`);
  process.exitCode = failures.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=PR check could not run::${escapeData(error.message)}`);
    console.error(`PR check could not run: ${error.message}`);
    process.exitCode = 2;
  }
}
