import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Issue #252: README points to the settings reference for "the full list" of
 * settings, but that list (then in LLMs.md, now docs/reference/settings.md) had drifted to naming fewer than half of the D2L_* variables the
 * server reads. Every D2L_* name in src/ must be in docs/reference/settings.md's
 * "Environment variables" table unless it is listed here as internal.
 */

const INTERNAL = new Set([
  // Set by the auth CLI on its own re-exec, never by a user.
  "D2L_REEXECED",
  // Set by the server on its background sign-in child to join their dev activity.
  "D2L_RECOVERY_ID",
  // Code constants for the d2lSessionVal / d2lSecureSessionVal cookie names.
  "D2L_SESSION_VAL",
  "D2L_SECURE_SESSION_VAL",
]);

const root = resolve(__dirname, "..", "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

function environmentNames(source: string): string[] {
  return source.match(/\bD2L_[A-Z0-9_]+\b/g) ?? [];
}

function settingRows(section: string): Set<string> {
  return new Set(
    Array.from(section.matchAll(/^ {0,3}\|[ \t]*`(D2L_[A-Z0-9_]+)`[ \t]*\|/gm), ([, name]) => name)
  );
}

const namesInSource = new Set(
  sourceFiles(join(root, "src")).flatMap((file) => environmentNames(readFileSync(file, "utf-8")))
);

// Windows checkouts may convert to CRLF; match on LF regardless.
const reference = readFileSync(join(root, "docs", "reference", "settings.md"), "utf-8").replace(/\r\n/g, "\n");

function section(heading: string): string {
  const start = reference.indexOf(`## ${heading}\n`);
  expect(start, `docs/reference/settings.md has no "## ${heading}" section`).toBeGreaterThanOrEqual(0);
  const next = reference.indexOf("\n## ", start + 1);
  return reference.slice(start, next === -1 ? undefined : next);
}

describe("docs/reference/settings.md environment variable reference", () => {
  const documented = settingRows(section("Environment variables"));

  it("finds the variables it is meant to guard", () => {
    // A broken scan would make the check below pass vacuously.
    expect(namesInSource).toContain("D2L_BASE_URL");
    expect(namesInSource).toContain("D2L_CURRENT_ONLY");
    expect(environmentNames("process.env.D2L_DOCUMENTATION_V2")).toEqual(["D2L_DOCUMENTATION_V2"]);
    expect([...settingRows("See | `D2L_MENTION_ONLY` | in another document.\n| `D2L_DOCUMENTATION_V2` | none | A setting |")])
      .toEqual(["D2L_DOCUMENTATION_V2"]);
  });

  it("names every user-facing D2L_* variable the server reads", () => {
    const missing = [...namesInSource]
      .filter((name) => !INTERNAL.has(name))
      .filter((name) => !documented.has(name))
      .sort();
    expect(missing, "add these to the Environment variables tables in docs/reference/settings.md, or to INTERNAL here").toEqual([]);
  });

  it("keeps the internal allowlist honest", () => {
    for (const name of INTERNAL) expect(namesInSource, `${name} is no longer in src/`).toContain(name);
  });
});
