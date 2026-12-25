/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * Doc coverage. Fails `npm run test:run` (and so CI) when a user-visible name
 * in the source is not written down in the doc that owns it. See AGENTS.md
 * for the map of which doc owns what.
 *
 * Each list is derived from the source, not copied here:
 *
 * - AuthFailureKind members (src/auth/auth-runner.ts): each must appear as
 *   `name` in docs/sign-in.md or docs/troubleshooting.md.
 * - D2L_* and BRIGHTSPACE_* env vars the server reads (any string or
 *   `env.NAME` access under src/): each must appear in README.md, .env.example
 *   or docs/*.md. Names in ENV_ALLOWLIST are internal and exempt.
 * - Variables in the tables under "Environment variables" in
 *   docs/reference/settings.md: each must also appear in .env.example, the
 *   file a user copies to set them.
 * - SCHOOL_PRESETS keys (imported from src/setup/presets.ts): each must appear
 *   as `--key` in README.md and in LLMs.md.
 * - MCP tools (every `registerTool("name", ...)` call under src/): each must
 *   appear in README.md and have a heading in docs/reference/tools.md.
 *
 * The source is parsed with the TypeScript compiler API, so multi-line calls
 * and type unions are read from the syntax tree rather than matched by regex.
 * Each check also asserts it found something, so a parser that silently
 * returned nothing fails the test instead of passing it.
 */

import { beforeAll, describe, it, expect } from "vitest";
import { authFailureKinds, registeredToolName, read, listFiles, parsedSources, walk } from "./source.js";
import ts from "typescript";
import { SCHOOL_PRESETS } from "../../src/setup/presets.js";

/** Env names the server sees but a user never sets. Each needs a reason. */
const ENV_ALLOWLIST: Record<string, string> = {
  D2L_RECOVERY_ID: "internal: the server hands a recovery ID to its own sign-in child for the dev activity log",
  D2L_REEXECED: "internal: set on the re-run of a newer release, so a stale install cannot loop",
};

const ENV_NAME = /^(?:D2L|BRIGHTSPACE)_[A-Z][A-Z0-9_]*$/;
const ENV_MENTION = /\b((?:D2L|BRIGHTSPACE)_[A-Z][A-Z0-9_]*)\b/g;

/** Every docs/*.md, plus the root files that document settings. */
function docsCorpus(): Record<string, string> {
  const corpus: Record<string, string> = {};
  for (const file of listFiles("docs", (f) => f.endsWith(".md"))) corpus[file] = read(file);
  corpus[".env.example"] = read(".env.example");
  corpus["README.md"] = read("README.md");
  return corpus;
}

/** Collect source facts once without holding all source trees in memory. */
function scanSourceCoverage() {
  const envVars = new Map<string, string>();
  const tools: { name: string; file: string }[] = [];
  const note = (name: string, file: string) => {
    if (!envVars.has(name)) envVars.set(name, file);
  };
  for (const { file, source } of parsedSources()) {
    walk(source, (node) => {
      const toolName = registeredToolName(node);
      if (toolName !== undefined) tools.push({ name: toolName, file });
      if (ts.isPropertyAccessExpression(node) && ENV_NAME.test(node.name.text)) {
        if (/(^|\.)env$/.test(node.expression.getText(source))) note(node.name.text, file);
        return;
      }
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        for (const match of node.text.matchAll(ENV_MENTION)) note(match[1], file);
      }
    });
  }
  return { envVars, tools };
}

function containsWord(text: string, word: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${word}(?![A-Za-z0-9_])`).test(text);
}

describe("documentation covers the user-visible surface", () => {
  let observed: ReturnType<typeof scanSourceCoverage> | undefined;
  beforeAll(() => { observed = undefined; });
  const sourceCoverage = () => (observed ??= scanSourceCoverage());

  it("documents every AuthFailureKind in sign-in.md or troubleshooting.md", () => {
    const kinds = authFailureKinds();
    expect(kinds.length, "AuthFailureKind parsed to no members").toBeGreaterThan(0);

    const sign = read("docs/sign-in.md");
    const troubleshooting = read("docs/troubleshooting.md");
    const problems = kinds
      .filter(({ kind }) => !sign.includes(`\`${kind}\``) && !troubleshooting.includes(`\`${kind}\``))
      .map(({ kind, file }) =>
        `AuthFailureKind \`${kind}\` (${file}) is missing from docs/sign-in.md and docs/troubleshooting.md`);
    expect(problems).toEqual([]);
  });

  it("documents every D2L_* or BRIGHTSPACE_* env var read in src/ in README.md, .env.example or docs/", () => {
    const { envVars } = sourceCoverage();
    expect(envVars.size, "no env vars found in src/").toBeGreaterThan(0);

    const corpus = docsCorpus();
    const problems: string[] = [];
    for (const [name, file] of [...envVars.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (ENV_ALLOWLIST[name]) continue;
      if (Object.values(corpus).some((text) => containsWord(text, name))) continue;
      problems.push(`env var \`${name}\` (read in ${file}) is missing from README.md, .env.example and docs/*.md`);
    }
    expect(problems).toEqual([]);
  });

  it("lists every variable documented in docs/reference/settings.md in .env.example", () => {
    const settings = read("docs/reference/settings.md");
    const start = settings.search(/^## Environment variables\s*$/m);
    expect(start, 'no "## Environment variables" heading in docs/reference/settings.md').toBeGreaterThanOrEqual(0);
    const rest = settings.slice(start).replace(/^## Environment variables\s*$/m, "");
    const end = rest.search(/^## /m);
    const section = end === -1 ? rest : rest.slice(0, end);
    // The first cell of each table row: | `D2L_NAME` | default | what it does |
    const documented = [...new Set([...section.matchAll(/^\| `((?:D2L|BRIGHTSPACE)_[A-Z0-9_]+)` \|/gm)].map((m) => m[1]))];
    expect(documented.length, "no variables found in the settings tables").toBeGreaterThan(0);

    const example = read(".env.example");
    const problems = documented
      .filter((name) => !containsWord(example, name))
      .map((name) => `env var \`${name}\` is documented in docs/reference/settings.md but missing from .env.example`);
    expect(problems).toEqual([]);
  });

  it("names every school preset as --<key> in README.md and LLMs.md", () => {
    const keys = Object.keys(SCHOOL_PRESETS);
    expect(keys.length, "SCHOOL_PRESETS is empty").toBeGreaterThan(0);

    const problems: string[] = [];
    for (const doc of ["README.md", "LLMs.md"]) {
      const text = read(doc);
      for (const key of keys) {
        if (!new RegExp(`--${key}(?![a-z0-9-])`).test(text)) {
          problems.push(`school preset \`--${key}\` (SCHOOL_PRESETS in src/setup/presets.ts) is missing from ${doc}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("documents every registered MCP tool in README.md and docs/reference/tools.md", () => {
    const { tools } = sourceCoverage();
    expect(tools.length, "no registerTool calls found under src/").toBeGreaterThan(0);

    const readme = read("README.md");
    const reference = read("docs/reference/tools.md");
    const problems = tools.flatMap(({ name, file }) => [
      ...(containsWord(readme, name) ? [] : [`MCP tool \`${name}\` (registered in ${file}) is missing from README.md`]),
      // Match the heading line itself: a Windows checkout has CRLF line endings.
      ...(new RegExp(`^### ${name}\\s*$`, "m").test(reference)
        ? []
        : [`MCP tool \`${name}\` (registered in ${file}) has no "### ${name}" section in docs/reference/tools.md`]),
    ]);
    expect(problems).toEqual([]);
  });

  it("states the registered tool count in README.md", () => {
    const count = new Set(registeredTools().map(({ name }) => name)).size;
    const stated = read("README.md").match(/^## Tools\s+[^\n]*?(\d+) tools/m)?.[1];
    expect(stated, 'the first line under "## Tools" in README.md should say "N tools"').toBeDefined();
    expect(Number(stated), "README.md states the wrong number of tools").toBe(count);
  });
});
