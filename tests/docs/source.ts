import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { API } from "typescript/sync";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function read(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

export function listFiles(relativeDir: string, keep: (file: string) => boolean): string[] {
  const root = path.join(ROOT, relativeDir);
  return fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter(keep)
    .map((file) => path.relative(ROOT, file))
    .sort();
}

export function sourceFiles(): string[] {
  return listFiles("src", (file) => file.endsWith(".ts") && !file.endsWith(".d.ts"));
}

let typescript: API | undefined;

/** Keep the parser and its source-file leases alive for one running suite only. */
export async function withSourceParser(runSuite: () => Promise<void>): Promise<void> {
  if (typescript) throw new Error("Source parser is already active");
  const parser = new API();
  typescript = parser;
  try {
    await runSuite();
  } finally {
    typescript = undefined;
    parser.close();
  }
}

export function parse(relative: string): ts.SourceFile {
  if (!typescript) throw new Error("Source parser is not active");
  return typescript.createSourceFile(relative, read(relative)).sourceFile;
}

/** Calls `visit` on every node under `node`, depth first. */
export function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

export function authFailureKinds(): { kind: string; file: string }[] {
  const file = "src/auth/auth-runner.ts";
  const kinds: { kind: string; file: string }[] = [];
  let found = false;
  for (const statement of parse(file).statements) {
    if (!ts.isTypeAliasDeclaration(statement) || statement.name.text !== "AuthFailureKind") continue;
    found = true;
    if (!ts.isUnionTypeNode(statement.type)) throw new Error(`AuthFailureKind in ${file} is no longer a string union`);
    for (const member of statement.type.types) {
      if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) {
        kinds.push({ kind: member.literal.text, file });
      }
    }
  }
  if (!found) throw new Error(`AuthFailureKind is not declared in ${file}`);
  return kinds;
}

export function registeredTools(): { name: string; file: string }[] {
  const tools: { name: string; file: string }[] = [];
  for (const file of sourceFiles()) {
    walk(parse(file), (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      if (node.expression.name.text !== "registerTool") return;
      const first = node.arguments[0];
      if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
        tools.push({ name: first.text, file });
      }
    });
  }
  return tools;
}
