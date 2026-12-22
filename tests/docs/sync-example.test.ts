import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseSyncArgs } from "../../src/sync/sync-cli.js";

it("accepts the README's copyable sync example", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const section = readme.split(/^## Download a whole course\r?$/m)[1]?.split(/^## /m)[0] ?? "";
  const match = /^```bash\r?\nnpx -y brightspace-mcp-server@\S+ sync ([^\r\n]+)\r?\n```\r?$/m.exec(section);
  expect(match, "expected the README's one-line sync example").not.toBeNull();
  // This example uses literal tokens. Never evaluate it as shell input.
  const args = match![1].trim().split(/[ \t]+/);
  expect(args.every((arg) => /^[\w~./=-]+$/.test(arg))).toBe(true);
  const result = parseSyncArgs(args);
  expect(result).not.toHaveProperty("error");
  expect(result).not.toHaveProperty("help");
});
