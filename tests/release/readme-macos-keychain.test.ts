import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Issue #132: on macOS a one-time Keychain "Allow" is not enough for later
 * headless `auth` or MCP requests; "Always Allow" is. The README says so where
 * users set up, and the sign-in and troubleshooting pages carry the detail.
 */

// Windows checkouts may convert files to CRLF; match on LF regardless.
function doc(file: string): string {
  return readFileSync(resolve(__dirname, "..", "..", file), "utf-8").replace(/\r\n/g, "\n");
}

/** Body of the `## <heading>` section, up to the next `## ` heading. */
function section(text: string, file: string, heading: string): string {
  const start = text.indexOf(`## ${heading}\n`);
  expect(start, `${file} has no "## ${heading}" section`).toBeGreaterThanOrEqual(0);
  const next = text.indexOf("\n## ", start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}

describe("the macOS credential-store prompt is explained", () => {
  it("tells setup users to choose Always Allow, in bold", () => {
    expect(section(doc("README.md"), "README.md", "Install")).toContain("**Always Allow**");
  });

  it("warns on the sign-in page that a one-time Allow can make later requests fail or hang", () => {
    const text = section(doc("docs/sign-in.md"), "docs/sign-in.md", "If it gets stuck");
    expect(text).toMatch(/one-time \*\*Allow\*\*[^\n]*(fail|hang)/);
    expect(text).toMatch(/only lets[^\n]*its own saved/i);
  });

  it("gives the recovery path of unlocking, rerunning auth, and granting Always Allow", () => {
    const text = doc("docs/troubleshooting.md");
    const start = text.indexOf("### `secureStorage`");
    expect(start).toBeGreaterThanOrEqual(0);
    const end = text.indexOf("\n### ", start + 1);
    const entry = text.slice(start, end === -1 ? undefined : end);
    expect(entry).toContain("locked or unavailable");
    expect(entry).toMatch(/unlock[\s\S]*auth[\s\S]*\*\*Always Allow\*\*/i);
  });
});
