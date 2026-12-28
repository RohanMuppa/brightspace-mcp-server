#!/usr/bin/env node
/**
 * Checks the types, then runs the tests a change can affect. ci.yml calls it for every pull request:
 *
 *   node .github/scripts/affected-tests.mjs [base]
 *
 * `base` defaults to HEAD^1, the base branch's side of the merge commit GitHub
 * tests. On a branch of your own, pass origin/main.
 * The rules, and how they were checked, are in docs/internals/releasing.md.
 */

import { execFile, spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const TEST = /^tests\/.+\.test\.ts$/;
const CODE = /^(?:src|tests|scripts|telemetry|\.github\/scripts)\/.+\.(?:ts|mjs|cjs|js)$/;
const MANIFESTS = ["package.json", "package-lock.json"];

/**
 * Tests that read the repository's own files, which imports cannot show. Linux
 * runs them all every time. What they read is the same on every system, so the
 * others run only those whose own code changed.
 */
export const ALWAYS = /^tests\/(?:docs|release)\//;
const THEIR_CODE = /^(?:tests|scripts|\.github)\//;

/** What users run. When it changes, Linux runs every test. It is done with that when Windows is done with the picked ones. */
const PROGRAM = /^(?:src|skills|scripts)\//;

/**
 * The list of every tool, and its line for one tool. The server imports the
 * list, so every test that starts a server uses every tool. When a tool
 * changes, Windows and macOS run only the tests that use it in another way,
 * and each tool has some. A change to what the tools use, such as the course
 * sync, counts through the list everywhere.
 */
export const TOOL_LIST = "src/tools/index.ts";
const LISTED_TOOL = /^export \{ register\w+.*$/gm;

/** A change to one of these can change the result of any test. */
export const EVERY_TEST = [
  "vitest.config.ts",
  "tsconfig.json",
  ".gitattributes",
  "tests/setup/busy-machine.ts",
  "tests/setup/fresh-process.ts",
  "tests/setup/git-isolation.ts",
  "tests/setup/ledger-isolation.ts",
  "tests/setup/memory-version-cache.ts",
  "tests/setup/no-usage-reports.ts",
  ".github/scripts/affected-tests.mjs",
  ".github/workflows/ci.yml",
  ".github/workflows/ci-windows-macos.yml",
  ".github/workflows/pr-rules.yml",
];

/**
 * A quoted text, and the import before it if there is one. Every quote mark may
 * open one, so what stands between two texts matches too, and names no file.
 * Taken in pairs, `join(__dirname, "..", "docs")` and "isn't" would hide the rest of the line.
 */
const QUOTED = /(?<=(\b(?:from|import|require)\s*\(?\s*)?)["'`]([^"'`\n]*[^"'`\n./][^"'`\n]*)(?=["'`])/g;

/** An import of types only. Compiling removes it, so it cannot change what a test does. The type check covers it. */
const TYPES_ONLY = /\b(?:import|export)\s+type\s+(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s*["'][^"']+["']/g;

/** What `npm run test:install` tests: installing and repairing the packed package. */
const INSTALL = ["scripts/install-smoke.mjs", "src/repair.ts"];
/** What can change every test but not the package: the settings of the tests, and the lockfile, which it ships without. */
const NOT_PACKED = /^(?:vitest\.config\.ts$|tests\/|package(?:-lock)?\.json$)/;

/**
 * The tracked files and folders that `file` uses.
 *
 * In a test: every quoted path from the root or from the test's own folder, so
 * imports, mocks, a read of "docs/sign-in.md" and `join(__dirname, "fixtures")`
 * all count. So do `build/x.js`, which is `src/x.ts`, and the test's snapshots.
 * In the source: imports, and quoted relative paths that lead out of `src/`
 * ("../skills"). A quoted path to another source file is not a use by itself:
 * it is a file name to print, or an entry point that only `build/` can start.
 */
export function references(file, text, tracked) {
  const found = new Set();
  const isTest = file.startsWith("tests/");
  const folder = path.posix.dirname(file);
  const add = (target) => {
    const clean = target.replace(/\/+$/, "");
    const match = [clean.replace(/\.js$/, ".ts"), clean].find((candidate) => tracked.has(candidate));
    if (match) found.add(match);
  };
  for (const { 1: imported, 2: quoted } of text.replace(TYPES_ONLY, "").matchAll(QUOTED)) {
    if (/^\.{1,2}\//.test(quoted)) {
      const target = path.posix.join(folder, quoted).replace(/^build\//, "src/");
      if (isTest || imported || !target.startsWith("src/")) add(target);
    } else if (isTest) {
      add(quoted);
      add(`${folder}/${quoted}`);
    }
  }
  if (isTest) {
    for (const [, built] of text.matchAll(/["'`/]build["'`]?(?:\/|\s*,\s*["'`])([\w./-]+\.js)["'`]/g)) add(`src/${built}`);
    add(`${folder}/__snapshots__/${path.posix.basename(file)}.snap`);
  }
  return found;
}

/**
 * What to run for a change: the `tests` it can affect, or why it can affect
 * `all` of them, and whether it can affect `install`. `files` is every tracked
 * file, `read` gives a file's text, `changed` is the files the change touches,
 * `versionOnly` says the manifests changed in nothing but the version number,
 * `sameForUsers` that package.json changed in nothing that installing the
 * package uses, and `linux` that this is the system that runs more: all of
 * ALWAYS, every test when the PROGRAM changes, and the install test for every
 * change that can change what users get.
 */
export function affectedTests({ files, read, changed, versionOnly = false, sameForUsers = versionOnly, linux = true }) {
  if (changed.length === 0) return { all: "no changed file was found", install: true };
  const reachAll = changed.filter((file) => EVERY_TEST.includes(file) || (MANIFESTS.includes(file) && !versionOnly));

  // A deleted file is still named by whatever used it, and a folder by whatever scans it.
  const tracked = new Set([...files, ...changed]);
  for (const file of [...tracked]) for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) tracked.add(dir);

  const present = new Set(files);
  const uses = new Map();
  const usesOf = (file) => {
    if (!uses.has(file)) uses.set(file, CODE.test(file) && present.has(file) ? references(file, read(file), tracked) : new Set());
    return uses.get(file);
  };
  // The tools whose own change does not count through TOOL_LIST.
  const tools = !present.has(TOOL_LIST) ? new Set() : references(TOOL_LIST, (read(TOOL_LIST).match(LISTED_TOOL) ?? []).join("\n"), tracked);
  // A new version number reaches only the tests that read the manifest themselves.
  const reaches = (file, user) => (MANIFESTS.includes(file) ? user.startsWith("tests/") : user !== TOOL_LIST || !tools.has(file));
  const isAffected = (start, { changes = changed, folders = true } = {}) => {
    const isChanged = (user, target) => changes.some((file) => (file === target ? reaches(file, user) : folders && file.startsWith(`${target}/`)));
    if (changes.includes(start)) return true;
    const seen = new Set([start]);
    for (const file of seen) {
      for (const target of usesOf(file)) {
        if (isChanged(file, target)) return true;
        seen.add(target);
      }
    }
    return false;
  };

  // Next to the tests it takes almost a minute on Windows. So only Linux runs it for what else can change what users get.
  const getsElse = reachAll.some((file) => !NOT_PACKED.test(file)) || (changed.includes("package.json") && !sameForUsers);
  const install = (linux && getsElse) || INSTALL.some((file) => isAffected(file));
  if (reachAll.length > 0) return { all: `${reachAll[0]} changed${MANIFESTS.includes(reachAll[0]) ? " more than the version" : ""}`, install };
  const program = linux && changed.find((file) => PROGRAM.test(file));
  if (program) return { all: `${program} is part of the program`, install };
  // Their code is what they import, start or name. What they find in a folder is only read.
  const theirCode = { changes: changed.filter((file) => THEIR_CODE.test(file)), folders: false };
  return { tests: files.filter((file) => TEST.test(file) && (ALWAYS.test(file) ? linux || isAffected(file, theirCode) : isAffected(file))), install };
}

const git = async (...args) => (await promisify(execFile)("git", args, { maxBuffer: 1 << 28 })).stdout;

/** How the manifests differ from `base`: whether only in the package's own version, and whether package.json is the same for whoever installs it. */
async function manifestChange(base) {
  const without = (text, ...fields) => {
    const manifest = JSON.parse(text);
    for (const field of fields) for (const part of [manifest, manifest.packages?.[""] ?? {}]) delete part[field];
    return JSON.stringify(manifest);
  };
  const [manifest, lockfile] = await Promise.all(MANIFESTS.map(async (file) => ({ before: await git("show", `${base}:${file}`), after: readFileSync(file, "utf8") })));
  const same = ({ before, after }, ...fields) => without(before, ...fields) === without(after, ...fields);
  return { versionOnly: same(manifest, "version") && same(lockfile, "version"), sameForUsers: same(manifest, "version", "devDependencies") };
}

/** Runs a command next to whatever else runs, and says what failed when it does. */
const run = (what, command, args, options) =>
  new Promise((resolve) => {
    spawn(command, args, { stdio: "inherit", ...options }).on("close", (code) => {
      if (code !== 0) {
        process.exitCode = 1;
        console.log(`::error::Failed: ${what}`);
      }
      resolve(code === 0);
    });
  });

/** Vitest, ready to run tests. Its own command does the same, and then runs them at once. */
async function startVitest() {
  Object.assign(process.env, { TEST: "true", VITEST: "true", NODE_ENV: process.env.NODE_ENV ?? "test" });
  const { createVitest } = await import("vitest/node");
  return createVitest({ watch: false });
}

async function main() {
  const env = { ...process.env, TEMP: process.env.RUNNER_TEMP };
  // Three things at once: vitest gets ready, which takes a second or two, git and the picking say which tests to run, and the
  // types are checked. That last one also writes build/, which many tests start.
  const typesFit = run("the type check", process.execPath, ["node_modules/typescript/bin/tsc"]);
  const starting = startVitest();

  const base = (await git("merge-base", process.argv[2] ?? "HEAD^1", "HEAD")).trim();
  const list = async (...args) => (await git(...args)).split("\0").filter(Boolean);
  const [changed, files, manifests] = await Promise.all([list("diff", "--name-only", "--no-renames", "-z", base, "HEAD"), list("ls-files", "-z"), manifestChange(base)]);
  const { all, tests = [], install } = affectedTests({
    files,
    changed,
    read: (file) => readFileSync(file, "utf8"),
    ...manifests,
    linux: process.platform === "linux" || !process.env.CI,
  });

  const total = files.filter((file) => TEST.test(file)).length;
  console.log(all ? `Running all ${total} test files: ${all}.` : `Running the ${tests.length} of ${total} test files that ${changed.length} changed files can affect.`);
  const vitest = await starting;
  if (await typesFit) {
    // At the same time as the tests, because this takes longer. It works in the temporary folder, and the usual one is on
    // a slow drive on Windows. It downloads a browser twice, so on your own machine you start it yourself.
    const installed = install && process.env.CI ? run("npm run test:install", "npm run test:install", [], { shell: true, env }) : undefined;
    // With no file named, vitest would run them all.
    if (all || tests.length > 0) await vitest.start(tests);
    await installed;
  }
  // As in vitest's own command: what does not close holds up the job for 10 seconds at most.
  setTimeout(() => process.exit(), 10_000);
  await vitest.close();
  process.exit();
}

// Through a link the two only match with the link resolved. Without it, no test would run and the step would pass.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
