/**
 * The bundled skills (skills/) are plain Markdown an agent reads. They name
 * tools, arguments and sign-in kinds, so they can drift from the code the way
 * any doc can. This fails `npm run test:run` when a skill:
 *
 * - is not shipped (`files` in package.json), or holds anything but Markdown;
 * - has frontmatter that is not a `name` equal to its folder plus a description;
 * - names a tool, argument or sign-in kind (any `backticked` identifier in
 *   snake_case or camelCase) that no tool, no AuthFailureKind and no entry in
 *   docs/reference/tools.md knows;
 * - names a D2L_* setting missing from docs/reference/settings.md.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKILLS = path.join(ROOT, "skills");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

const skillFolders = fs.readdirSync(SKILLS, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

/** Every `registerTool("name", ...)` under src/. */
function toolNames(): Set<string> {
  const names = new Set<string>();
  for (const file of filesUnder(path.join(ROOT, "src")).filter((f) => f.endsWith(".ts"))) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "registerTool") {
        const [first] = node.arguments;
        if (first && ts.isStringLiteralLike(first)) names.add(first.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return names;
}

/** The members of the AuthFailureKind union. */
function failureKinds(): Set<string> {
  const source = ts.createSourceFile("auth-runner.ts", read("src/auth/auth-runner.ts"), ts.ScriptTarget.Latest, true);
  const kinds = new Set<string>();
  source.forEachChild((node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === "AuthFailureKind" && ts.isUnionTypeNode(node.type)) {
      for (const member of node.type.types) if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) kinds.add(member.literal.text);
    }
  });
  return kinds;
}

/** Backticked words that look like a tool (snake_case) or an argument or kind (camelCase). */
function identifiers(markdown: string): string[] {
  const found = new Set<string>();
  for (const match of markdown.matchAll(/`([^`\n]+)`/g)) {
    const token = match[1];
    if (/^[a-z]+(?:_[a-z]+)+$/.test(token) || /^[a-z]+(?:[A-Z][a-z0-9]*)+$/.test(token)) found.add(token);
  }
  return [...found].sort();
}

describe("bundled skills", () => {
  it("finds the six skills it expects", () => {
    expect(skillFolders).toEqual(["course-summary", "download-course", "grade-check", "sign-in-help", "study-plan", "weekly-briefing"]);
  });

  // The SDK skips a skill it cannot parse (for example a plain description
  // holding ": ") with only a warning, so a broken skill would just vanish.
  it("all load through the SDK, with no warnings", async () => {
    const warnings: string[] = [];
    const catalog = await loadSkills(SKILLS, { onWarning: (w) => warnings.push(`${w.path}: ${w.message}`) });
    expect(warnings).toEqual([]);
    expect(catalog.entries.map((skill) => skill.frontmatter.name).sort()).toEqual(skillFolders);
  });

  it("ship in the npm package", () => {
    const pkg = JSON.parse(read("package.json")) as { files: string[] };
    expect(pkg.files).toContain("skills");
  });

  it("are plain Markdown: no scripts, no binaries", () => {
    const files = filesUnder(SKILLS);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(path.extname(file), file).toBe(".md");
  });

  it.each(skillFolders)("%s has a name equal to its folder and a description", (folder) => {
    const text = read(`skills/${folder}/SKILL.md`);
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
    expect(frontmatter).toMatch(new RegExp(`^name: ${folder}$`, "m"));
    expect(/^description: (.{40,})$/m.exec(frontmatter), "description").not.toBeNull();
  });

  it.each(skillFolders)("%s names only tools, arguments and sign-in kinds that exist", (folder) => {
    const tools = toolNames();
    const kinds = failureKinds();
    // A kind the answers carry but the union does not name.
    kinds.add("inProgress");
    const toolsDoc = read("docs/reference/tools.md");
    expect(tools.size).toBeGreaterThan(20);
    expect(kinds.size).toBeGreaterThan(10);
    const unknown = identifiers(read(`skills/${folder}/SKILL.md`)).filter((token) => {
      if (tools.has(token) || kinds.has(token)) return false;
      return !toolsDoc.includes(`\`${token}\``);
    });
    expect(unknown, `not a tool, a sign-in kind or an argument in docs/reference/tools.md: ${unknown.join(", ")}`).toEqual([]);
  });

  it("the sign-in skill covers every sign-in kind a student can be shown", () => {
    const text = read("skills/sign-in-help/SKILL.md");
    const missing = [...failureKinds()].filter((kind) => !text.includes(`\`${kind}\``));
    expect(missing).toEqual([]);
  });

  it.each(skillFolders)("%s names only settings that are documented", (folder) => {
    const settings = read("docs/reference/settings.md");
    const named = [...new Set(read(`skills/${folder}/SKILL.md`).match(/\b(?:D2L|BRIGHTSPACE)_[A-Z][A-Z0-9_]*\b/g) ?? [])];
    expect(named.filter((name) => !settings.includes(name))).toEqual([]);
  });
});
