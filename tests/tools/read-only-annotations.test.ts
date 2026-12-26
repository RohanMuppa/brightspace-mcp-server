import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../../src/server.js";
import { runtime, sessionDir } from "../contract/fixtures.js";

/**
 * Claude Code runs MCP tool calls in parallel only when the tool says it is
 * read-only, and one at a time otherwise. Run one at a time, a batch that hits
 * a sign-in queues behind the call that got the MFA number, and the model
 * cannot show that number until the whole queue has finished. Every tool that
 * only reads says so. A tool that can save a file to disk (downloadPath) does
 * not: clients also use the hint to skip permission prompts.
 */
const WRITES_TO_DISK = new Set(["download_file", "download_course_files", "download_dropbox_submission_file", "get_syllabus", "export_due_dates_calendar"]);
/**
 * The one tool that destroys state: it deletes the saved session. It is
 * neither read-only nor a file writer, and it says so with destructiveHint so
 * clients ask the user before running it.
 */
const DESTRUCTIVE = new Set(["sign_out"]);
/**
 * Writes only the server's own saved-topic record (a small file in its settings folder), never a course file.
 * The one path it takes (a student's own copy) is only checked and recorded, never written or opened for content.
 * Not read-only, and not destructive: unmarking forgets a record, no file.
 */
const WRITES_LEDGER = new Set(["mark_course_files_saved"]);
/**
 * Changes sign-in state rather than reading Brightspace, so not read-only.
 * sign_in starts a sign-in: openWorldHint, because it reaches the school's
 * identity provider and may put a browser window on the user's screen. It is
 * not destructive — it creates a session rather than deleting one — so a
 * client has no reason to warn the user before it runs.
 */
const SIGNS_IN = new Set(["sign_in"]);
const toolsDir = path.join(process.cwd(), "src", "tools");

async function listTools() {
  const server = createMcpServer(runtime);
  const client = new Client({ name: "read-only-annotations", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

const tools = await listTools();
const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));

describe("read-only tool annotations", () => {
  it("finds every tool the server registers", () => {
    expect(tools.length).toBe(32);
  });

  it.each(tools.filter(({ name }) => !WRITES_TO_DISK.has(name) && !WRITES_LEDGER.has(name) && !DESTRUCTIVE.has(name) && !SIGNS_IN.has(name)))("marks $name read-only", ({ annotations }) => {
    expect(annotations?.readOnlyHint).toBe(true);
  });

  it("leaves unmarked every tool whose source takes a downloadPath", () => {
    const files = fs.readdirSync(toolsDir).filter((name) => name.endsWith(".ts"));
    for (const file of files) {
      const source = fs.readFileSync(path.join(toolsDir, file), "utf8").replace(/\r\n/g, "\n");
      if (!source.includes("downloadPath")) continue;
      for (const match of source.matchAll(/registerTool\(\s*"([a-z_]+)"/g)) {
        expect(WRITES_TO_DISK, `${match[1]} in ${file} takes a downloadPath`).toContain(match[1]);
      }
    }
  });

  it.each([...WRITES_TO_DISK])("does not mark %s read-only, since it can write a file", (name) => {
    const hints = byName.get(name);
    expect(byName.has(name)).toBe(true);
    expect(hints?.readOnlyHint).not.toBe(true);
  });

  it.each([...WRITES_LEDGER])("marks %s as writing, but not destructive and not a disk writer", (name) => {
    const hints = byName.get(name);
    expect(byName.has(name)).toBe(true);
    expect(hints?.readOnlyHint).toBe(false);
    expect(hints?.destructiveHint).toBe(false);
    expect(WRITES_TO_DISK.has(name)).toBe(false);
  });

  it.each([...SIGNS_IN])("marks %s open-world, not read-only, and not destructive", (name) => {
    const hints = byName.get(name);
    expect(byName.has(name)).toBe(true);
    expect(hints?.readOnlyHint).toBe(false);
    expect(hints?.openWorldHint).toBe(true);
    expect(hints?.destructiveHint).toBe(false);
    expect(hints?.readOnlyHint).not.toBe(true);
  });

  it.each([...DESTRUCTIVE])("marks %s destructive and never read-only", (name) => {
    const hints = byName.get(name);
    expect(byName.has(name)).toBe(true);
    expect(hints?.destructiveHint).toBe(true);
    expect(hints?.readOnlyHint).toBe(false);
    expect(hints?.readOnlyHint).not.toBe(true);
  });

  it("reaches the client in tools/list", () => {
    expect(byName.get("get_announcements")).toMatchObject({ readOnlyHint: true });
  });
});

