import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { startHttpServer, type RunningHttpServer } from "../../src/http-server.js";
import { runtimeDirectory, serveSharedRuntime, type SharedRuntime } from "../../src/shared-runtime.js";
import { relaySharedRuntime } from "../../src/runtime-relay.js";
import { BUNDLED_SKILLS_DIR, loadBundledSkills } from "../../src/skills.js";
import type { ServerRuntime } from "../../src/server.js";
import { SNAPSHOTS, runtime as baseRuntime } from "../contract/fixtures.js";

/**
 * The two bundled skills, served over MCP on 2026-07-28 only. No browser and
 * no network: the runtime is the contract tests' fake one with a catalog
 * loaded from the real `skills/` folder.
 */

const TOKEN = "s".repeat(40);
const NAMES = ["course-summary", "download-course", "grade-check", "sign-in-help", "study-plan", "weekly-briefing"];
const clients: Client[] = [];
let running: RunningHttpServer | undefined;
let skillsRuntime: ServerRuntime;

beforeAll(async () => {
  const skills = await loadBundledSkills();
  expect(skills).toBeDefined();
  skillsRuntime = { ...baseRuntime, skills } as ServerRuntime;
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => {})));
  await running?.close();
  running = undefined;
});

const transport = () =>
  new StreamableHTTPClientTransport(new URL(running!.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } });

async function connect(mode: "modern" | "legacy"): Promise<Client> {
  running ??= await startHttpServer({ runtime: skillsRuntime, token: TOKEN, port: 0 });
  const client = new Client(
    { name: "skills-client", version: "1.0.0" },
    mode === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  await client.connect(transport());
  clients.push(client);
  return client;
}

describe("skills over 2026-07-28", () => {
  it("declares the skills extension and resources", async () => {
    const client = await connect("modern");
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    const capabilities = client.getServerCapabilities();
    expect(capabilities?.extensions).toHaveProperty("io.modelcontextprotocol/skills");
    expect(capabilities).toHaveProperty("resources");
    expect(new SkillsClient(client).supported).toBe(true);
  });

  it("lists all six skills with a name, a description and digests", async () => {
    const client = await connect("modern");
    const { skills } = await new SkillsClient(client).list();
    expect(skills.map((skill) => skill.frontmatter.name).sort()).toEqual(NAMES);
    for (const skill of skills) {
      expect(skill.frontmatter.description.length).toBeGreaterThan(40);
      expect(skill.uri).toBe(`skill://${skill.frontmatter.name}/SKILL.md`);
      expect(skill.resources.length).toBeGreaterThan(0);
      for (const file of skill.resources) expect(typeof file === "string" ? undefined : file.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it.each(NAMES)("gets %s and reads its SKILL.md, verified against the digest", async (name) => {
    const client = await connect("modern");
    const skillsClient = new SkillsClient(client);
    const { skill } = await skillsClient.get(`skill://${name}/SKILL.md`);
    expect(skill.frontmatter.name).toBe(name);
    const file = await skillsClient.read(skill);
    expect(file.verified).toBe(true);
    expect(file.text).toBe(readFileSync(join(BUNDLED_SKILLS_DIR, name, "SKILL.md"), "utf-8"));
    expect(file.frontmatter).toEqual(skill.frontmatter);
  });

  it("reads SKILL.md through resources/read", async () => {
    const client = await connect("modern");
    const result = await client.readResource({ uri: "skill://sign-in-help/SKILL.md" });
    const text = (result.contents[0] as { text?: string }).text ?? "";
    expect(text).toContain("name: sign-in-help");
  });

  it("answers an unknown skill with an error, not an empty skill", async () => {
    const client = await connect("modern");
    await expect(new SkillsClient(client).get("skill://nope/SKILL.md")).rejects.toThrow();
  });
});

describe("older protocols see no skills", () => {
  it("answers initialize with exactly the capabilities the snapshot holds", async () => {
    const client = await connect("legacy");
    expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
    const frozen = JSON.parse(readFileSync(join(SNAPSHOTS, "initialize-2025-11-25.json"), "utf-8"));
    expect(client.getServerCapabilities()).toEqual(frozen.capabilities);
    expect(new SkillsClient(client).supported).toBe(false);
  });

  it("does not serve skills/list or the skill resources to them", async () => {
    const client = await connect("legacy");
    await expect(client.request({ method: "skills/list", params: {} }, z.object({ skills: z.array(z.unknown()) }))).rejects.toThrow();
    await expect(client.readResource({ uri: "skill://sign-in-help/SKILL.md" })).rejects.toThrow();
  });
});

describe("skills through the stdio relay", { timeout: 30_000 }, () => {
  const served: SharedRuntime[] = [];
  let sessionDir: string | undefined;

  afterEach(async () => {
    await Promise.all(served.splice(0).map((shared) => shared.stop()));
    if (sessionDir) rmSync(sessionDir, { recursive: true, force: true });
    sessionDir = undefined;
    vi.restoreAllMocks();
  });

  it("lists and reads both skills for a 2026-07-28 client", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    sessionDir = mkdtempSync(join(tmpdir(), "bs-skills-relay-"));
    const config = { ...baseRuntime.config, sessionDir };
    const dir = runtimeDirectory(config, "test");
    const startRuntime = () => {
      void serveSharedRuntime({ ...skillsRuntime, config }, { dir, idleMs: 60_000 }).then((shared) => {
        if (shared) served.push(shared);
      });
    };
    const client = new Client({ name: "chat", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    const [clientSide, relaySide] = InMemoryTransport.createLinkedPair();
    await relaySharedRuntime(relaySide, { dir, startRuntime });
    await client.connect(clientSide);
    clients.push(client);
    const skillsClient = new SkillsClient(client);
    const { skills } = await skillsClient.list();
    expect(skills.map((skill) => skill.frontmatter.name).sort()).toEqual(NAMES);
    for (const skill of skills) expect((await skillsClient.read(skill)).verified).toBe(true);
  });
});

describe("the skills catalog", () => {
  it("is loaded once and shared by every request", async () => {
    const first = await connect("modern");
    const second = await connect("modern");
    const a = (await new SkillsClient(first).list()).skills;
    const b = (await new SkillsClient(second).list()).skills;
    expect(b).toEqual(a);
  });

  it("is left out, with a log line and no crash, when the folder is missing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await loadBundledSkills(join(tmpdir(), "no-such-skills-folder-for-brightspace"))).toBeUndefined();
  });
});

