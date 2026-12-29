import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
// @ts-expect-error plain JavaScript shared with the workflow, no type declarations
import { ALWAYS, EVERY_TEST, TOOL_LIST, affectedTests, references } from "../../.github/scripts/affected-tests.mjs";

/**
 * .github/scripts/affected-tests.mjs picks the tests CI runs on a pull request.
 * A test it leaves out by mistake lets a broken change through until the full
 * run before the release, so each way a test can depend on a file is here.
 */

const root = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");

const REPO: Record<string, string> = {
  "src/index.ts": `import { a } from "./a.js";\nawait import("./cli.js");`,
  "src/a.ts": `import { b } from "./b.js";`,
  "src/b.ts": `export const b = 1; const [skills, manifest] = ["../skills", "../package.json"].map(read);`,
  "src/cli.ts": `const entry = "./unrelated.js"; export { c } from './c.js';`,
  "src/c.ts": `import type { T } from "./types.js";\nimport type {\n  U,\n} from "./types.js";`,
  "src/types.ts": "",
  "src/repair.ts": `import "./browser.js";`,
  "src/browser.ts": "",
  "src/unrelated.ts": "",
  "src/lazy.ts": "",
  "telemetry/schema.sql": "",
  "src/server.ts": `import * as tools from "./tools/index.js";`,
  "src/tools/index.ts": `export { registerOne } from "./one.js";\nexport { registerTwo, LIMIT } from "./two.js";\nexport { reply } from "./reply.js";`,
  "src/tools/one.ts": "",
  "src/tools/two.ts": `import "../sync.js";`,
  "src/sync.ts": "",
  "src/tools/reply.ts": "",
  "scripts/install-smoke.mjs": `import "./smoke-server.mjs";`,
  "scripts/smoke-server.mjs": "",
  "skills/help/SKILL.md": "",
  "docs/guide.md": "",
  "package.json": "{}",
  "package-lock.json": "{}",
  "tests/helper.ts": `import { a } from "../src/a.js";`,
  "tests/fixtures/page.html": "",
  "tests/imports.test.ts": `import { c } from "../src/c.js";`,
  "tests/through-helper.test.ts": `import { it } from "./helper.js";`,
  "tests/mock.test.ts": `vi.mock("../src/c.js", () => ({}));`,
  "tests/launch.test.ts": `spawn("node", [path.join(root, "build", "index.js")]);`,
  "tests/launch-path.test.ts": "spawn('node', [`${root}/build/cli.js`]);",
  "tests/fixture.test.ts": `read(path.join(__dirname, "fixtures", "page.html"));`,
  "tests/parts.test.ts": `read(path.join(__dirname, "..", "telemetry", "schema.sql"));`,
  "tests/apostrophe.test.ts": `it("isn't lazy", async () => { await import("../src/lazy.js"); });`,
  "tests/snapshot.test.ts": `expect(x).toMatchSnapshot();`,
  "tests/__snapshots__/snapshot.test.ts.snap": "",
  "tests/scan.test.ts": `for (const file of fs.readdirSync(path.join(root, "src"))) check(file);`,
  "tests/version.test.ts": `JSON.parse(read("package.json"));`,
  "tests/server.test.ts": `import { start } from "../src/server.js";`,
  "tests/one.test.ts": `import { registerOne } from "../src/tools/one.js";`,
  "tests/docs/pages.test.ts": `read("docs/guide.md"); read("package.json"); fs.readdirSync("tests");`,
  "tests/release/script.test.ts": `spawn("bash", [path.join(root, ".github/scripts/release.sh")]);`,
  ".github/scripts/release.sh": "",
  "tests/release/compare.test.ts": `import { compare } from "../../.github/scripts/compare.mjs";`,
  ".github/scripts/compare.mjs": `import "./versions.mjs";\nimport "../../scripts/shared.mjs";`,
  ".github/scripts/versions.mjs": "",
  "scripts/shared.mjs": "",
};

function plan(changed: string[], { versionOnly = false, sameForUsers = versionOnly, files = REPO, linux = false } = {}) {
  const result = affectedTests({ files: Object.keys(files), read: (file: string) => files[file], changed, versionOnly, sameForUsers, linux });
  return { ...result, tests: result.tests?.map((test: string) => /^tests\/(.+)\.test\.ts$/.exec(test)![1]) };
}

describe("the tests a change can affect", () => {
  it.each([
    ["an import, a mock, and a build that is launched", "src/c.ts", ["imports", "mock", "launch", "launch-path", "scan"]],
    ["an import several files away", "src/b.ts", ["through-helper", "launch", "scan"]],
    ["a helper", "tests/helper.ts", ["through-helper"]],
    ["the test itself", "tests/imports.test.ts", ["imports"]],
    ["a fixture", "tests/fixtures/page.html", ["fixture"]],
    ["a new fixture in the same folder", "tests/fixtures/new.html", ["fixture"]],
    ["a path in parts that starts with \"..\"", "telemetry/schema.sql", ["parts"]],
    ["an import after an apostrophe on the same line", "src/lazy.ts", ["apostrophe", "scan"]],
    ["the test's own snapshot", "tests/__snapshots__/snapshot.test.ts.snap", ["snapshot"]],
    ["a file the source reads from another folder", "skills/help/SKILL.md", ["through-helper", "launch"]],
    ["a new file in a folder a test scans", "src/new.ts", ["scan"]],
    ["a path the source only prints", "src/unrelated.ts", ["scan"]],
    ["an import of types, which is gone once compiled", "src/types.ts", ["scan"]],
    ["the list of tools", "src/tools/index.ts", ["server", "scan"]],
    ["what else the list exports", "src/tools/reply.ts", ["server", "scan"]],
    ["what a tool uses, through the list", "src/sync.ts", ["server", "scan"]],
    ["a doc nothing else reads", "docs/guide.md", []],
  ])("follows %s", (_what, changed, expected) => {
    expect(plan([changed]).tests).toEqual(expect.arrayContaining(expected));
    expect(plan([changed]).tests).toHaveLength(expected.length);
  });

  it("still finds the tests of a file that was deleted", () => {
    const { "src/c.ts": _gone, ...files } = REPO;
    expect(plan(["src/c.ts"], { files }).tests).toEqual(expect.arrayContaining(["imports", "mock", "launch"]));
  });

  it("always runs the tests that read the repository's own files on Linux, and elsewhere only when their code changed", () => {
    expect(plan(["docs/guide.md", "package.json"], { versionOnly: true, linux: true }).tests).toEqual(["version", "docs/pages", "release/script", "release/compare"]);
    expect(plan(["docs/guide.md", "package.json"], { versionOnly: true }).tests).toEqual(["version"]);
    expect(plan([".github/scripts/release.sh"]).tests).toEqual(["release/script"]);
    expect(plan(["tests/docs/pages.test.ts"]).tests).toEqual(["docs/pages"]);
    for (const file of [".github/scripts/versions.mjs", "scripts/shared.mjs"]) expect(plan([file]).tests, file).toEqual(["release/compare"]);
  });

  it("runs everything on Linux when the program changes, and there only", () => {
    for (const file of ["src/unrelated.ts", "src/new.ts", "skills/help/SKILL.md", "scripts/smoke-server.mjs"]) {
      expect(plan(["docs/guide.md", file], { linux: true }).all).toBe(`${file} is part of the program`);
      expect(plan(["docs/guide.md", file]).all).toBeUndefined();
    }
    for (const file of ["tests/helper.ts", "telemetry/schema.sql", ".github/scripts/release.sh"]) expect(plan([file], { linux: true }).all).toBeUndefined();
  });

  it("does not count a changed tool through the list of tools", () => {
    expect(plan(["src/tools/one.ts"]).tests).toEqual(["scan", "one"]);
    expect(plan(["src/tools/two.ts"]).tests).toEqual(["scan"]);
  });

  it("runs everything for a dependency change, and only the tests that read the version for a version bump", () => {
    expect(plan(["package.json"]).all).toMatch(/more than the version/);
    expect(plan(["package-lock.json"]).all).toMatch(/more than the version/);
    expect(plan(["package.json", "package-lock.json"], { versionOnly: true }).tests).toEqual(["version"]);
  });

  it("runs everything when the change is not understood", () => {
    expect(plan([]).all).toBeTruthy();
    for (const file of EVERY_TEST) expect(plan([file, "docs/guide.md"]).all, file).toBe(`${file} changed`);
  });

  it("asks for the install test only when installing or repairing can change", () => {
    expect(plan(["scripts/smoke-server.mjs"]).install).toBe(true);
    expect(plan(["src/browser.ts"]).install).toBe(true);
    expect(plan(["src/c.ts"]).install).toBe(false);
    // Some of what can change every test can change the package too, but not the settings of the tests, or the lockfile.
    // Only Linux looks for that. Windows and macOS run it when the code that installs or repairs changed.
    for (const file of ["package.json", "tsconfig.json", ".github/workflows/ci.yml"]) {
      expect(plan([file], { linux: true }).install, file).toBe(true);
      expect(plan([file]).install, file).toBe(false);
    }
    for (const file of ["package-lock.json", "vitest.config.ts", "tests/setup/no-usage-reports.ts"]) expect(plan([file], { linux: true }).install, file).toBe(false);
    expect(plan(["package.json", "package-lock.json"], { sameForUsers: true, linux: true })).toMatchObject({ all: "package.json changed more than the version", install: false });
    for (const file of ["src/browser.ts", "package.json", "tsconfig.json"]) expect(plan(["vitest.config.ts", "package-lock.json", file], { linux: true }).install, file).toBe(true);
    expect(plan(["vitest.config.ts", "package-lock.json", "src/browser.ts"]).install).toBe(true);
    expect(plan([]).install).toBe(true);
  });
});

// At the same time, because each of them waits for processes.
describe.concurrent("the command, on the merge commit GitHub makes for a pull request", () => {
  const manifest = (version: string, more: object = {}) => JSON.stringify({ name: "x", version, packages: { "": { version } }, ...more });
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "affected-"));
  afterAll(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const start = promisify(execFile);
  const inside = (dir: string) => ({
    git: (...args: string[]) => start("git", args, { cwd: dir }),
    write: (files: Record<string, string>) => {
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text, { mode: text.startsWith("#!") ? 0o755 : 0o644 });
      }
    },
  });

  /** `main` with two commits, and a branch at the first one. Each test gets a copy, because starting git is slow on Windows. */
  const base = path.join(temporary, "base");
  beforeAll(async () => {
    const { git, write } = inside(base);
    write({
      ".gitignore": "node_modules",
      ".github/scripts/affected-tests.mjs": read(".github/scripts/affected-tests.mjs"),
      "node_modules/vitest/package.json": JSON.stringify({ exports: { "./node": "./node.mjs" } }),
      "node_modules/vitest/node.mjs": `export const createVitest = async ({ watch }) => ({
        start: async (tests) => {
          console.log(watch, process.env.VITEST, process.env.TEST, process.env.NODE_ENV, "ran", ...tests);
          process.exitCode = process.env.TESTS_EXIT;
        },
        close: async () => {},
      });`,
      "node_modules/typescript/bin/tsc": `setTimeout(() => {
        if (process.env.BUILD_CRASH) process.kill(process.pid, "SIGKILL");
        console.log("built");
        process.exitCode = process.env.BUILD_EXIT;
      }, 300);`,
      // Slower than the tests, as the real one. It is to have the fast temporary folder, and nothing that vitest sets.
      "node_modules/bin/npm": '#!/bin/sh\nsleep 0.3; echo "npm $* $TEMP$VITEST$NODE_ENV"; exit ${INSTALL_EXIT:-0}\n',
      "node_modules/bin/npm.cmd": "@ping -n 2 127.0.0.1 > nul\r\n@echo npm %* %TEMP%%VITEST%%NODE_ENV%\r\n@if defined INSTALL_EXIT exit /b %INSTALL_EXIT%\r\n",
      "package.json": manifest("1.0.0"),
      "package-lock.json": manifest("1.0.0"),
      "src/repair.ts": "",
      "telemetry/a.mjs": "",
      "tests/a.test.ts": `import "../telemetry/a.mjs";`,
      "tests/b.test.ts": "",
      "tests/docs/pages.test.ts": "",
    });
    await git("init", "-q", "-b", "main");
    await git("add", ".");
    await git("commit", "-qm", "x");
    await git("branch", "change");
    write({ "tests/b.test.ts": "// main moved on" });
    await git("commit", "-qam", "x");
  });

  /** A change to the given files, after whatever `edit` does to the branch. With `compareWith`, on the branch itself instead of the merge commit. */
  async function pullRequest(changes: Record<string, string>, { edit, exits, compareWith }: { edit?: (git: (...args: string[]) => Promise<unknown>) => Promise<unknown>; exits?: Record<string, string>; compareWith?: string } = {}) {
    const dir = fs.mkdtempSync(path.join(temporary, "copy-"));
    fs.cpSync(base, dir, { recursive: true });
    const { git, write } = inside(dir);
    await git("switch", "-q", "change");
    await edit?.(git);
    write(changes);
    await git("add", ".");
    await git("commit", "-qm", "x");
    if (!compareWith) {
      await git("switch", "-q", "main");
      await git("merge", "-q", "--no-ff", "-m", "merge", "change");
    }
    const PATH = `${path.join(dir, "node_modules", "bin")}${path.delimiter}${process.env.PATH}`;
    const { VITEST: _1, TEST: _2, NODE_ENV: _3, ...env } = process.env;
    // When it fails, the error has its output and its exit code.
    const result = await start(process.execPath, [".github/scripts/affected-tests.mjs", ...(compareWith ? [compareWith] : [])], { cwd: dir, env: { ...env, PATH, CI: "true", RUNNER_TEMP: "fast", ...exits } }).catch((error) => error);
    const { code: status = 0 } = result, stdout = result.stdout.replaceAll("\r", "");
    // As vitest's own command would, and only when the build is there.
    const ran = /^built\n[^]*^false true true test ran ?(.*)$/m.exec(stdout);
    expect(ran === null).toBe(!/\bran\b/.test(stdout));
    const install = /^npm run test:install fast$/m.test(stdout);
    expect(install).toBe(/^npm /m.test(stdout));
    return { ran: ran?.[1].split(" "), install, status, failed: stdout.match(/^::error::.*$/gm) };
  }

  const linux = process.platform === "linux";
  const docs = linux ? ["tests/docs/pages.test.ts"] : [];

  it("runs what the pull request can affect, not what main changed since", async () => {
    expect(await pullRequest({ "telemetry/a.mjs": "export {};", "package.json": manifest("1.0.1"), "package-lock.json": manifest("1.0.1") })).toMatchObject({ ran: ["tests/a.test.ts", ...docs], install: false, status: 0 });
  });

  it("runs the tests of a file that was renamed", async () => {
    expect(await pullRequest({}, { edit: (git) => git("mv", "telemetry/a.mjs", "telemetry/moved.mjs") })).toMatchObject({ ran: ["tests/a.test.ts", ...docs] });
  });

  it("looks at every commit of a branch when it is told what to compare with", async () => {
    const edit = (git: (...args: string[]) => Promise<unknown>) => git("mv", "telemetry/a.mjs", "telemetry/moved.mjs").then(() => git("commit", "-qm", "x"));
    expect(await pullRequest({ "notes.txt": "x" }, { edit, compareWith: "main" })).toMatchObject({ ran: ["tests/a.test.ts", ...docs] });
  });

  const dependency = { "package.json": manifest("1.0.0", { dependencies: { y: "2" } }) };

  it.each([
    ["and the install test on Linux when users get it", dependency, linux],
    ["without the install test when only this repository uses it", { "package.json": manifest("1.0.1", { devDependencies: { z: "2" } }) }, false],
    ["without the install test when only the lockfile has it", { "package-lock.json": manifest("1.0.0", { packages: { "": {}, "node_modules/y": { version: "2" } } }) }, false],
  ])("runs everything for a new dependency, %s", async (_what, changes, install) => {
    expect(await pullRequest(changes)).toEqual({ ran: [""], install, status: 0, failed: null });
  });

  it.each([
    ["the type check fails", "BUILD_EXIT", { ran: undefined, install: false, failed: ["::error::Failed: the type check"] }],
    ["the type check crashes", "BUILD_CRASH", { ran: undefined, install: false, failed: ["::error::Failed: the type check"] }],
    ["a test fails", "TESTS_EXIT", { ran: [""], install: true, failed: null }],
    ["the install test fails", "INSTALL_EXIT", { ran: [""], install: true, failed: ["::error::Failed: npm run test:install"] }],
  ])("fails when %s", async (_what, exit, expected) => {
    // The repair code changes too, so that every system runs the install test.
    expect(await pullRequest({ ...dependency, "src/repair.ts": "export {};" }, { exits: { [exit]: "1" } })).toEqual({ ...expected, status: 1 });
  });

  it("does not run everything when nothing is affected", async () => {
    expect(await pullRequest({ "notes.txt": "x" })).toMatchObject({ ran: linux ? docs : undefined, install: false, status: 0 });
  });

  it("runs everything on Linux when the program changes", async () => {
    expect(await pullRequest({ "src/repair.ts": "export {};" })).toMatchObject({ ran: linux ? [""] : undefined, install: true, status: 0 });
  });

  it("does not pass without looking when it is started through a link", async () => {
    const dir = fs.mkdtempSync(path.join(temporary, "link-"));
    fs.mkdirSync(path.join(dir, "real"));
    fs.copyFileSync(path.join(root, ".github/scripts/affected-tests.mjs"), path.join(dir, "real", "affected-tests.mjs"));
    fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"), "junction");
    // There is no git repository here, so it fails as soon as it looks.
    await expect(start(process.execPath, [path.join(dir, "link", "affected-tests.mjs")], { cwd: dir })).rejects.toThrow("Command failed");
  });
});

describe("this repository", () => {
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const workflow = (file: string) => read(`.github/workflows/${file}`);

  it("runs everything when the settings of the tests change, the picker, or a workflow that tests pull requests", () => {
    const settings = ["vitest.config.ts", "tsconfig.json", ".gitattributes", ".github/scripts/affected-tests.mjs"];
    const setup = /setupFiles: \[([^\]]+)\]/.exec(read("vitest.config.ts"))![1].match(/tests\/[\w/.-]+/g)!;
    const started = files.filter((file) => file.startsWith(".github/workflows/") && /^  pull_request:$/m.test(read(file)));
    const called = started.flatMap((file) => [...read(file).matchAll(/uses: \.\/(\.github\/workflows\/\S+)/g)].map(([, name]) => name));
    expect(EVERY_TEST.toSorted()).toEqual([...new Set([...settings, ...setup, ...started, ...called])].sort());
    for (const file of EVERY_TEST) expect(fs.existsSync(path.join(root, file)), file).toBe(true);
  });

  it("reads real imports", () => {
    // A pattern that stopped matching would quietly leave almost every test out.
    const tracked = new Set(files.flatMap((file) => [file, path.posix.dirname(file)]));
    const blind = files.filter((file) => /^tests\/(?!docs\/|release\/).+\.test\.ts$/.test(file)).filter((file) => references(file, read(file), tracked).size === 0);
    expect(blind).toEqual([]);
  });

  describe("has a test that names", () => {
    const tracked = new Set(files);
    const tests = files.filter((file) => /^tests\/.+\.test\.ts$/.test(file));
    const namedBy = (some: string[]) => new Set(some.flatMap((file) => [...references(file, read(file), tracked)]));

    it("each tool, because the list of them does not count, and that runs on Windows and macOS when the tool changes", () => {
      const tools = [...references(TOOL_LIST, read(TOOL_LIST), tracked)];
      const named = namedBy(tests.filter((file) => !ALWAYS.test(file)));
      expect(tools.length).toBeGreaterThan(30);
      expect(tools.filter((tool) => !named.has(tool))).toEqual([]);
    });

    it("each script of the workflows, because there a folder does not count in these tests", () => {
      const scripts = files.filter((file) => file.startsWith(".github/scripts/"));
      const named = namedBy(tests);
      expect(scripts.length).toBeGreaterThan(3);
      expect(scripts.filter((script) => !named.has(script))).toEqual([]);
    });
  });

  type Machine = { os: string; node: number; then?: number };

  it("runs every test on every system with both Node versions before anything is published", () => {
    const machines: Machine[] = JSON.parse(/inputs\.machines \|\| '([^']+)'/.exec(workflow("ci.yml"))![1]);
    const tested = machines.flatMap(({ os, node, then }) => [node, then].filter(Boolean).map((version) => `${os} ${version}`));
    expect(tested.sort()).toEqual(["macos", "ubuntu", "windows"].flatMap((os) => [`${os}-latest 22`, `${os}-latest 24`]));
    const everything = [...workflow("ci.yml").matchAll(/if: (.+)\n +run: node --version \| grep '\^v\$\{\{ matrix\.(\w+) }}\\\.' && node node_modules\/vitest\/vitest\.mjs run\n/g)].map(([, when, node]) => ({ node, when }));
    expect(everything).toEqual([
      { node: "node", when: "github.event_name != 'pull_request'" },
      { node: "then", when: "${{ !cancelled() && matrix.then && steps.everything.outcome != 'skipped' }}" },
    ]);
    expect(workflow("ci.yml")).toMatch(/if: github\.event_name != 'pull_request'\n(?: {8}.+\n)+? {8}run: npm run test:install\n/);
    // Only a broken rule may leave the job green, because pr-rules.yml then says so.
    const steps = workflow("ci.yml").split("\n      - ");
    expect(steps.filter((step) => step.includes("continue-on-error:")).map((step) => /\n +id: (\w+)/.exec(step)?.[1])).toEqual(["rules"]);
    // It starts these two programs itself. When one of the scripts does more, ci.yml and the picker have to do that too.
    const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;
    expect(Object.entries(scripts).filter(([name]) => /^(?:pre|post)?(?:build|test:run)$/.test(name))).toEqual([["build", "tsc"], ["test:run", "vitest run"]]);
    // Without machines of its own, which would replace those.
    expect(workflow("publish.yml")).toMatch(/^  verify:\n    uses: \.\/\.github\/workflows\/ci\.yml\n\n  publish:\n    needs: verify\n/m);
    // Nobody would see this on a pull request: a called workflow that asks for more than its caller has does not start.
    expect(workflow("ci.yml")).toMatch(/^permissions:\n  contents: read\n\njobs:\n/m);
  });

  it("tests a pull request on all three systems, and with both Node versions", () => {
    const machines: Machine[] = ["pr-rules.yml", "ci-windows-macos.yml"].flatMap((file) => JSON.parse(/machines: '(.+)'/.exec(workflow(file))![1]));
    expect(machines.map(({ os }) => os.split("-")[0]).sort()).toEqual(["macos", "ubuntu", "windows"]);
    expect(new Set(machines.map(({ node }) => node))).toEqual(new Set([22, 24]));
    expect(workflow("ci.yml")).toContain("if: github.event_name == 'pull_request'\n        run: node .github/scripts/affected-tests.mjs\n");
  });

  it("skips the required check only when the Linux job says that the rules are kept", () => {
    // GitHub counts a skipped check as passed. `outcome` is what the step said, and `conclusion` would always be "success".
    expect(workflow("pr-rules.yml")).toContain("    if: ${{ !cancelled() && needs.linux.outputs.rules != 'success' }}\n");
    expect(workflow("ci.yml")).toContain("      rules: ${{ steps.rules.outcome }}\n");
    const rules = "uses: ./.github/actions/pr-rules\n";
    expect(workflow("ci.yml")).toMatch(new RegExp(`id: rules\\n(?: {8}.+\\n)+? {8}${rules}`));
    expect(workflow("pr-rules.yml")).toContain(`      - ${rules}`);
    const action = read(".github/actions/pr-rules/action.yml");
    for (const check of ["uses: gitleaks/gitleaks-action@", "node .github/scripts/check-pr.mjs\n"]) expect(action).toContain(check);
    expect(action).not.toContain("continue-on-error");
  });

  it("saves node_modules on main for each system of a pull request, under the name they look for", () => {
    expect(workflow("ci.yml")).toContain("if: runner.os != 'Linux' && steps.install.outcome == 'success' && github.ref == 'refs/heads/main'\n");
    const [linux] = JSON.parse(/machines: '(.+)'/.exec(workflow("pr-rules.yml"))![1]);
    const same = [/echo "packages=.+/, /path: node_modules\n/, /key: \$\{\{ steps\.code\.outputs\.packages }}\n/].map((part) => part.exec(workflow("ci.yml"))![0]);
    for (const line of [`runs-on: ${linux.os}\n`, ...same]) expect(workflow("security.yml")).toContain(line);
    // The newest copy, before the lockfile is there to name the right one. It counts only when it has that name.
    expect(workflow("ci.yml")).toContain("key: node_modules-${{ runner.os }}-${{ runner.arch }}-\n");
    expect(workflow("ci.yml")).toMatch(/if: steps\.cache\.outputs\.cache-matched-key != steps\.code\.outputs\.packages\n +id: install\n +run: npm ci /);
  });

  // Its commands as they are, on a small repository. The `bash` of a Windows machine can be the one for Linux programs.
  describe.skipIf(process.platform === "win32")("checks out the code and finds the Node versions of the machine", () => {
    const step = /name: Check out the code\n[^]+? run: \|\n([^]+?)\n\n/.exec(workflow("ci.yml"))![1];
    const setupNode = ".github/actions/setup-node/action.yml";
    const start = promisify(execFile);

    /** What the step leaves for the steps after it, when the machine has the versions `installed` and the pull request changes `change`. */
    async function checkOut(installed: string[], { change = "a.txt", program = "bin/node" } = {}) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-out-"));
      onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
      const write = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text, { mode: 0o755 });
      };
      const git = (...args: string[]) => start("git", args, { cwd: path.join(dir, "server/repo") });
      for (const file of ["package.json", "package-lock.json", "a.txt", setupNode]) write(`server/repo/${file}`, "{}");
      await git("init", "-q");
      await git("add", ".");
      await git("commit", "-qm", "main");
      write(`server/repo/${change}`, "changed");
      await git("commit", "-qam", "change");

      write("path/node", "#!/bin/sh\necho v20.1.0\n");
      for (const version of installed) {
        write(`tools/node/${version}/x64/${program}`, "");
        // It takes a moment to start, as the real one.
        write(`tools/node/${version}/x64/${program.replace(".exe", "")}`, `#!/bin/sh\nsleep 0.3; echo v${version}\n`);
      }
      write("temp/x", "");
      write("code/x", "");
      const commands = step.replace("${{ matrix.node }}", "24").replace("${{ matrix.then }}", "22").replace("${{ !inputs.rules && '--depth 2' || '' }}", "--depth 2");
      expect(commands).not.toContain("${{");
      const left = { GITHUB_OUTPUT: path.join(dir, "output"), GITHUB_PATH: path.join(dir, "added-to-path"), GITHUB_ENV: path.join(dir, "env") };
      const machine = { RUNNER_OS: "Linux", RUNNER_ARCH: "X64", RUNNER_TOOL_CACHE: path.join(dir, "tools"), RUNNER_TEMP: path.join(dir, "temp"), PATH: `${path.join(dir, "path")}:${process.env.PATH}` };
      const github = { TOKEN: "t", GITHUB_SERVER_URL: `file://${dir}/server`, GITHUB_REPOSITORY: "repo", GITHUB_SHA: (await git("rev-parse", "HEAD")).stdout.trim() };
      await start("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", commands], { cwd: path.join(dir, "code"), env: { ...process.env, ...left, ...machine, ...github } });

      expect(fs.readFileSync(path.join(dir, "code", change), "utf8")).toBe("changed");
      const { node, then, packages } = Object.fromEntries(fs.readFileSync(left.GITHUB_OUTPUT, "utf8").trim().split("\n").map((line) => line.split(/=(.*)/)));
      expect(packages).toMatch(/^node_modules-Linux-X64-[0-9a-f]{40}$/);
      const inTools = (folder: string) => folder && path.relative(path.join(dir, "tools/node"), folder);
      return { node, then: inTools(then), path: inTools(fs.readFileSync(left.GITHUB_PATH, "utf8").trim()) };
    }

    it("so that setup-node has nothing to do", async () => {
      const both = ["22.24.0", "24.24.0"];
      const [here, onWindows] = await Promise.all([checkOut(both), checkOut(both, { program: "node.exe" })]);
      expect(here).toEqual({ node: "v24.24.0", then: "22.24.0/x64/bin", path: "24.24.0/x64/bin" });
      expect(onWindows).toEqual({ node: "v24.24.0", then: "22.24.0/x64", path: "24.24.0/x64" });
    });

    it("and leaves a version that is missing to setup-node, and everything when setup-node itself changed", async () => {
      const setup = [...workflow("ci.yml").matchAll(/- if: \$\{\{ (.+) }}\n +uses: \.\/\.github\/actions\/setup-node\n +with:\n +version: \$\{\{ matrix\.(\w+) }}\n/g)].map(([, when, version]) => ({ version, when }));
      expect(setup).toEqual([
        { version: "node", when: "!startsWith(steps.code.outputs.node, format('v{0}.', matrix.node))" },
        { version: "then", when: "!cancelled() && matrix.then && steps.everything.outcome != 'skipped' && !steps.code.outputs.then" },
      ]);
      const [neither, changed] = await Promise.all([checkOut(["20.1.0"]), checkOut(["22.24.0", "24.24.0"], { change: setupNode })]);
      expect(neither).toEqual({ node: "v20.1.0", then: "", path: "" });
      expect(changed.node).toBeUndefined();
    });
  });

  it.skipIf(process.platform === "win32")("gives node_modules a new name for every change of the manifests but a new version of the package", () => {
    const line = /^ +(echo "packages=.+") >> "\$GITHUB_OUTPUT"$/m.exec(workflow("ci.yml"))![1];
    const now = { "package.json": read("package.json"), "package-lock.json": read("package-lock.json") };
    const name = (manifests: Partial<typeof now>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manifests-"));
      onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
      for (const [file, text] of Object.entries({ ...now, ...manifests })) fs.writeFileSync(path.join(dir, file), text);
      return execFileSync("bash", ["-ec", line], { cwd: dir, encoding: "utf8", env: { ...process.env, RUNNER_OS: "Linux", RUNNER_ARCH: "ARM64" } });
    };
    const version = `"version": "${JSON.parse(now["package.json"]).version}"`;
    const next = (text: string) => text.replace(version, '"version": "99.0.0"');
    expect(name({})).toMatch(/^packages=node_modules-Linux-ARM64-[0-9a-f]{40}\n$/);
    expect(name({ "package.json": next(now["package.json"]), "package-lock.json": next(next(now["package-lock.json"])) })).toBe(name({}));
    // npm ci then installs, and refuses a lockfile that does not fit.
    expect(name({ "package.json": now["package.json"].replace(/("zod": )"[^"]+"/, '$1"^9.0.0"') })).not.toBe(name({}));
    expect(name({ "package-lock.json": now["package-lock.json"].replace(/("node_modules\/zod": \{\n +"version": )"[^"]+"/, '$1"9.0.0"') })).not.toBe(name({}));
  });
});
