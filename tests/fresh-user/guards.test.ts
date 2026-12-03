import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { AGENT_ENV_VARS } from "../../src/fresh-user/guards.js";
import { createHarness, type Harness } from "./harness.js";
import { seedRealSetup, world } from "./fixtures.js";

const PREFIX = "Brightspace MCP: ";
let harness: Harness | undefined;

async function seeded(): Promise<Harness> {
  harness = createHarness();
  await seedRealSetup(harness);
  return harness;
}

afterEach(() => {
  if (harness) fs.rmSync(harness.root, { recursive: true, force: true });
  harness = undefined;
});

async function expectRefused(h: Harness, argv: string[], message: string | RegExp) {
  const before = world(h);
  expect(await h.run(...argv)).toBe(2);
  expect(h.text()).toMatch(message);
  expect(h.prompts).toEqual([]);
  expect(world(h)).toEqual(before);
  for (const { line } of h.out) expect(line.startsWith(PREFIX)).toBe(true);
}

describe.skipIf(process.platform === "win32")("fresh-user guards", { timeout: 30_000 }, () => {
  it.each([["true"], ["1"], ["yes"]])("refuses reset and restore when CI=%s", async (value) => {
    const h = await seeded();
    h.env.CI = value;
    await expectRefused(h, ["--yes-i-am-human"], /does not run in CI \(CI is set\)/);
    delete h.env.CI;
    h.answers.push("reset");
    await h.run();
    h.env.CI = value;
    h.out.length = 0;
    h.prompts.length = 0;
    await expectRefused(h, ["--restore", "--yes-i-am-human"], /does not run in CI/);
  });

  it.each([["false"], ["0"], [""]])("does not treat CI=%j as CI", async (value) => {
    const h = await seeded();
    h.env.CI = value;
    h.answers.push("no");
    expect(await h.run()).toBe(2);
    expect(h.text()).toContain("Nothing was changed.");
    expect(h.prompts).toHaveLength(1);
  });

  it.each(AGENT_ENV_VARS.map(({ name }) => [name]))("refuses from an agent's shell when %s is set", async (name) => {
    const h = await seeded();
    h.env[name] = "1";
    await expectRefused(h, ["--yes-i-am-human"], new RegExp(`\\(${name} is set\\).*plain terminal window`));
  });

  it.each([["AGENT", "0"], ["AGENT", "false"], ["AGENT", ""], ["AI_AGENT", ""], ["CURSOR_TRACE_ID", "abc"], ["TERM_PROGRAM", "vscode"]])(
    "does not count %s=%j as an agent",
    async (name, value) => {
      const h = await seeded();
      h.env[name] = value;
      h.answers.push("nope");
      expect(await h.run()).toBe(2);
      expect(h.text()).toContain("Nothing was changed.");
    },
  );

  it.each([[{ stdin: false, stdout: true }], [{ stdin: true, stdout: false }]])("refuses without a terminal (%j)", async (isTTY) => {
    const h = await seeded();
    h.deps.isTTY = isTTY;
    await expectRefused(h, [], /needs a person at a terminal/);
  });

  it("--yes-i-am-human skips only the typed word: a terminal is still required", async () => {
    const h = await seeded();
    h.deps.isTTY = { stdin: false, stdout: false };
    await expectRefused(h, ["--yes-i-am-human"], /needs a person at a terminal/);
    h.deps.isTTY = { stdin: true, stdout: true };
    expect(await h.run("--yes-i-am-human")).toBe(0);
    expect(h.prompts).toEqual([]);
  });

  it("changes nothing unless the exact word is typed", async () => {
    const h = await seeded();
    const before = world(h);
    for (const answer of ["Reset", "yes", "", "reset please"]) {
      h.answers.push(answer);
      expect(await h.run()).toBe(2);
    }
    expect(world(h)).toEqual(before);
    expect(h.prompts[0]).toBe(`${PREFIX}Type reset to continue: `);
  });

  it("asks for the word restore before restoring", async () => {
    const h = await seeded();
    h.answers.push("reset");
    await h.run();
    const before = world(h);
    h.answers.push("reset");
    expect(await h.run("--restore")).toBe(2);
    expect(world(h)).toEqual(before);
    expect(h.prompts.at(-1)).toBe(`${PREFIX}Type restore to continue: `);
  });

  it("runs --help, --status and --dry-run in CI, from an agent, without a terminal", async () => {
    const h = await seeded();
    h.env.CI = "true";
    h.env.CLAUDECODE = "1";
    h.deps.isTTY = { stdin: false, stdout: false };
    const before = world(h);
    expect(await h.run("--help")).toBe(0);
    expect(h.text()).toContain("--sign-in-only");
    expect(await h.run("--status")).toBe(0);
    expect(h.text()).toContain("Nothing is set aside.");
    expect(await h.run("--dry-run")).toBe(0);
    expect(h.text()).toContain("Will set aside: Claude Desktop entry.");
    expect(h.text()).toContain("Dry run: nothing was changed.");
    expect(await h.run("--restore", "--dry-run")).toBe(0);
    expect(world(h)).toEqual(before);
    expect(h.prompts).toEqual([]);
    for (const { line } of h.out) expect(line.startsWith(PREFIX)).toBe(true);
  });

  it("prints the restore plan on --restore --dry-run", async () => {
    const h = await seeded();
    h.answers.push("reset");
    await h.run();
    const before = world(h);
    h.out.length = 0;
    h.env.CI = "true";
    expect(await h.run("--restore", "--dry-run")).toBe(0);
    expect(h.text()).toContain("Will put back: Codex entry.");
    expect(world(h)).toEqual(before);
    expect(fs.existsSync(path.join(h.home, ".brightspace-mcp", "fresh-user-snapshot", "manifest.json"))).toBe(true);
  });

  it.each([[["--frobnicate"]], [["--status", "--dry-run"]], [["--restore", "--sign-in-only"]]])("fails %j with the usage text", async (argv) => {
    const h = await seeded();
    expect(await h.run(...argv)).toBe(2);
    expect(h.out.every((o) => o.stream === "err")).toBe(true);
    expect(h.text()).toContain("Usage: brightspace-mcp-server fresh-user");
  });
});
