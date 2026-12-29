/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * Keeps the rules in AGENTS.md and the checks that enforce them from drifting
 * apart. .github/contributing-rules.json has one entry per rule: its id, a
 * short hash of the rule's text, and either the files that enforce it or the
 * reason only a reviewer can. This test fails, naming the rule, when:
 *
 * - a rule in AGENTS.md has no entry (a new rule with no check and no
 *   review-only reason);
 * - a rule's text changed since its entry was written, so its check has to be
 *   read again, or an entry names text that is gone (a removed rule);
 * - two entries point to the same rule text or heading;
 * - an entry is both enforced and review-only, or neither;
 * - an enforcer file is missing or never names the rule as `rule:<id>`;
 * - a check names a `rule:<id>` that has no entry (a check for a removed rule);
 * - the "Read before you change" table can no longer be read by the PR check.
 *
 * Why: the contributing rules had grown in one place and CI in another, with
 * nothing to say when they disagreed. A rule changes its check, or the build
 * says which one to open.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
// @ts-expect-error plain JavaScript shared with the workflow, no type declarations
import { parseReadTable } from "../../.github/scripts/check-pr.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8").replace(/\r\n/g, "\n");

const RULE_SECTIONS = ["Changing behaviour", "How to keep the docs true", "Every PR"];
const THIS_FILE = "tests/docs/contributing-rules.test.ts";

interface Entry {
  id: string;
  hash?: string;
  heading?: string;
  summary: string;
  enforcedBy?: string[];
  reviewOnly?: string;
  note?: string;
}

const registry = JSON.parse(read(".github/contributing-rules.json")) as { rules: Entry[] };
const entries = registry.rules;

const hashOf = (text: string) => createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 8);

/** Every rule in AGENTS.md: each bullet under the rule sections, with its text. */
function agentsRules(): { section: string; text: string }[] {
  const out: { section: string; text: string }[] = [];
  let section = "";
  let current: { section: string; text: string } | null = null;
  for (const line of read("AGENTS.md").split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      section = heading[1];
      current = null;
    } else if (!RULE_SECTIONS.includes(section)) {
      continue;
    } else if (line.startsWith("- ")) {
      current = { section, text: line.slice(2) };
      out.push(current);
    } else if (current && /^\s+\S/.test(line)) {
      current.text += ` ${line.trim()}`;
    } else if (line.trim() === "") {
      current = null;
    }
  }
  return out;
}

function agentsHeadings(): string[] {
  return read("AGENTS.md").split("\n").flatMap((line) => {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    return match ? [match[1]] : [];
  });
}

/** Files that may name a rule: the checks and the workflows. This file is left out so its examples do not count. */
function checkFiles(): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) visit(relative);
      else if (/\.(?:ts|mjs|sh|yml)$/.test(entry.name) && relative !== THIS_FILE) out.push(relative);
    }
  };
  visit(".github");
  visit("tests");
  return out;
}

const TAG = /\brule:([a-z][a-z0-9-]*)/g;

describe("the rules in AGENTS.md and the checks that enforce them agree", () => {
  it("finds the rules it is meant to guard", () => {
    // A broken scan would make every check below pass with nothing to check.
    expect(agentsRules().length, "no rules found in AGENTS.md: the scan is broken").toBeGreaterThanOrEqual(15);
    expect(new Set(agentsRules().map((r) => r.section))).toEqual(new Set(RULE_SECTIONS));
    expect(entries.length).toBeGreaterThanOrEqual(15);
  });

  it("scans every section of AGENTS.md that holds rules", () => {
    // A rule under a new heading would be missed by every check below.
    const covered = new Set([...RULE_SECTIONS, ...entries.flatMap((e) => (e.heading ? [e.heading] : [])), "What CI checks for you"]);
    const unscanned = agentsHeadings().filter((heading) => !covered.has(heading));
    expect(unscanned, "AGENTS.md has a section this test does not know. Add it to RULE_SECTIONS if it holds rules, or give it a heading entry in .github/contributing-rules.json").toEqual([]);
    const badBullets = read("AGENTS.md").split("\n").filter((line) => /^(?:\*|\d+\.)\s/.test(line));
    expect(badBullets, "write rules as '- ' bullets, which is what the scan reads").toEqual([]);
  });

  it("gives every rule in AGENTS.md an entry in .github/contributing-rules.json", () => {
    const known = new Set(entries.map((e) => e.hash));
    const problems = agentsRules()
      .filter((rule) => !known.has(hashOf(rule.text)))
      .map((rule) =>
        `AGENTS.md, "${rule.section}": "${rule.text.slice(0, 70)}..." is new or was reworded. Add or update its entry in .github/contributing-rules.json with "hash": "${hashOf(rule.text)}". Name the check that enforces it in "enforcedBy" (the file must contain rule:<id>), or give "reviewOnly" a reason. If this is a reworded rule, open its check and make sure it still matches.`);
    expect(problems).toEqual([]);
  });

  it("has no entry for a rule that is gone or reworded", () => {
    const current = new Set(agentsRules().map((rule) => hashOf(rule.text)));
    const headings = new Set(agentsHeadings());
    const problems = entries.flatMap((entry) => {
      if (entry.hash && !current.has(entry.hash)) {
        return [`rule:${entry.id} ("${entry.summary}") has hash ${entry.hash}, which no rule in AGENTS.md has now. The rule was removed or reworded. Remove the entry and its check, or open the check, confirm it still fits, and update the hash.`];
      }
      if (entry.heading && !headings.has(entry.heading)) {
        return [`rule:${entry.id} names the AGENTS.md section "${entry.heading}", which is gone. Remove the entry and its check, or rename it.`];
      }
      if (!entry.hash && !entry.heading) return [`rule:${entry.id} has neither a "hash" nor a "heading", so nothing ties it to AGENTS.md.`];
      return [];
    });
    expect(problems).toEqual([]);
  });

  it("makes each entry either enforced or review-only, with unique ids and rule targets", () => {
    const problems: string[] = [];
    const seen = new Set<string>();
    const targets = new Map<string, string>();
    for (const entry of entries) {
      if (!/^[a-z][a-z0-9-]*$/.test(entry.id)) problems.push(`"${entry.id}" is not a lower-case kebab-case id`);
      if (seen.has(entry.id)) problems.push(`rule:${entry.id} appears twice`);
      seen.add(entry.id);
      for (const target of [entry.hash && `hash ${entry.hash}`, entry.heading && `heading "${entry.heading}"`]) {
        if (!target) continue;
        const previous = targets.get(target);
        if (previous) problems.push(`${target} is registered by both rule:${previous} and rule:${entry.id}. Keep one entry per rule.`);
        else targets.set(target, entry.id);
      }
      const enforced = (entry.enforcedBy?.length ?? 0) > 0;
      const reviewOnly = (entry.reviewOnly?.trim().length ?? 0) >= 20;
      if (enforced && entry.reviewOnly) problems.push(`rule:${entry.id} is both enforced and review-only. Keep one, and put the other half in "note".`);
      if (!enforced && !reviewOnly) problems.push(`rule:${entry.id} has no check and no review-only reason (at least 20 characters). Add the check that enforces it to "enforcedBy", or say in "reviewOnly" why only a reviewer can.`);
    }
    expect(problems).toEqual([]);
  });

  it("points each rule at checks that exist and name the rule", () => {
    const problems: string[] = [];
    for (const entry of entries) {
      for (const file of entry.enforcedBy ?? []) {
        if (!fs.existsSync(path.join(ROOT, file))) {
          problems.push(`rule:${entry.id} is enforced by ${file}, which does not exist. Restore the check or move the rule to "reviewOnly".`);
        } else if (!new RegExp(`\\brule:${entry.id}(?![a-z0-9-])`).test(read(file))) {
          problems.push(`rule:${entry.id} is enforced by ${file}, but that file never says rule:${entry.id}. Put the tag where the check is (in its failure message, or a comment above the test).`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("has no check that names a rule with no entry", () => {
    const ids = new Set(entries.map((entry) => entry.id));
    const problems: string[] = [];
    let tags = 0;
    for (const file of checkFiles()) {
      for (const match of read(file).matchAll(TAG)) {
        tags += 1;
        if (!ids.has(match[1])) problems.push(`${file} names rule:${match[1]}, which has no entry in .github/contributing-rules.json. The rule was removed: remove the check too.`);
      }
    }
    expect(tags, "no rule tags found in any check: the scan is broken").toBeGreaterThan(10);
    expect(problems).toEqual([]);
  });

  it("keeps the PR check able to read the Read-before-you-change table", () => {
    const rows = parseReadTable(read("AGENTS.md")) as { triggers: string[]; docs: string[] }[];
    expect(rows.length, "the table lost rows, or its format changed: fix the parser in .github/scripts/check-pr.mjs").toBeGreaterThanOrEqual(9);
    const problems: string[] = [];
    for (const row of rows) {
      if (row.triggers.length === 0) problems.push(`a row has no path the check can match: docs ${row.docs.join(", ")}`);
      if (row.docs.length === 0) problems.push(`the row for ${row.triggers.join(", ")} names no doc the check can match`);
      for (const target of [...row.triggers, ...row.docs]) {
        if (!fs.existsSync(path.join(ROOT, target))) problems.push(`the table names ${target}, which does not exist`);
      }
    }
    expect(problems).toEqual([]);
  });
});
