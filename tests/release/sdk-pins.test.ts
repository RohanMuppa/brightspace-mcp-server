import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../${name}`, import.meta.url), "utf8"));

const pkg = read("package.json");
const lock = read("package-lock.json");

// CI uses the lockfile, but npm consumers resolve the published dependencies.
// A range could therefore pass the contract snapshots against a different SDK.
it.each(["@modelcontextprotocol/server", "@modelcontextprotocol/node"])(
  "pins %s to the exact version tested in CI",
  (name) => {
    expect(pkg.dependencies[name]).toBe(lock.packages[`node_modules/${name}`].version);
  },
);
