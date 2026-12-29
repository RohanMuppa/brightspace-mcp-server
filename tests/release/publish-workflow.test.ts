import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
// @ts-expect-error plain JavaScript shared with the workflow, no type declarations
import { isNewer } from "../../.github/scripts/semver-newer.mjs";

const root = process.cwd();
const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), "utf8").replace(/\r\n/g, "\n");
const workflow = read(".github", "workflows", "publish.yml");
const release = read(".github/scripts/npm-release.sh");
const wait = read(".github/scripts/wait-for-npm.sh");

const posix = process.platform !== "win32";
// The scripts run on ubuntu-latest, which has jq. Elsewhere the runs that need it are skipped.
const canRun = posix && spawnSync("jq", ["--version"]).status === 0;

const NAME = "some-pkg";
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

/**
 * A fake npm registry and git remote in a folder, with `npm`, `curl` and `git`
 * stubs in front of them on PATH. Files hold the state: `versions` (one per
 * line), `tag.<name>`, `githead`, `git-tags` (one per line). Files named in
 * `knobs` switch on a failure:
 *   refuse-dist-tag   `npm dist-tag add` is refused
 *   git-broken        `git ls-remote` fails
 *   swallow-dist-tag  `npm dist-tag add` succeeds but the tag never shows
 *   view-broken       `npm view` fails with something other than E404
 *   tarball-code      the status the tarball URL answers (default 200)
 *   tarball-late      how many questions for the tarball come before npm has it. Like npm's
 *                     cache, the fake repeats a 404 to everybody who asks for the same URL
 *   latest-after-wait a version that becomes `latest` while the tarball wait runs
 */
const FAKE_NPM = `#!/bin/sh
S="$FAKE_STATE"
echo "npm $*" >> "$S/log"
not_found() { echo "npm error code E404" >&2; exit 1; }
refused() { echo "npm error code E403" >&2; exit 1; }
case "$1" in
  view)
    [ -f "$S/view-broken" ] && { echo "npm error code ETIMEDOUT" >&2; exit 1; }
    case "$2" in
      *@*)
        grep -qx "\${2##*@}" "$S/versions" 2>/dev/null || not_found
        case "$3" in
          version) echo "\${2##*@}" ;;
          gitHead) cat "$S/githead" 2>/dev/null || true ;;
        esac ;;
      *)
        [ -s "$S/versions" ] || not_found
        case "$3" in
          version) cat "$S/tag.latest" ;;
          dist-tags.*) cat "$S/tag.\${3#dist-tags.}" 2>/dev/null || true ;;
        esac ;;
    esac ;;
  publish)
    for last; do :; done
    cat "$S/package-version" >> "$S/versions"
    cp "$S/package-version" "$S/tag.$last"
    echo "$GITHUB_SHA" > "$S/githead" ;;
  dist-tag)
    [ -f "$S/refuse-dist-tag" ] && refused
    case "$2" in
      add) [ -f "$S/swallow-dist-tag" ] || echo "\${3##*@}" > "$S/tag.$4" ;;
      rm) [ -f "$S/refuse-rm" ] && refused; rm -f "$S/tag.$4" ;;
    esac ;;
esac
`;

const FAKE_CURL = `#!/bin/sh
S="$FAKE_STATE"
case "$*" in
  *http_code*)
    [ -f "$S/latest-after-wait" ] && cp "$S/latest-after-wait" "$S/tag.latest"
    for last; do :; done
    echo "$last" >> "$S/asked"
    if [ "$(wc -l < "$S/asked")" -le "$(cat "$S/tarball-late" 2>/dev/null || echo 0)" ]; then echo "$last" >> "$S/remembered-404"; fi
    if grep -qxF "$last" "$S/remembered-404" 2>/dev/null; then printf 404; else printf '%s' "$(cat "$S/tarball-code" 2>/dev/null || echo 200)"; fi ;;
  *)
    for last; do :; done
    grep -qx "\${last##*/}" "$S/versions" 2>/dev/null && echo '{"dist":{"tarball":"https://registry.example/pkg.tgz"}}' ;;
esac
`;

// Only what the script asks git: `git ls-remote --tags origin refs/tags/<tag>`.
const FAKE_GIT = `#!/bin/sh
S="$FAKE_STATE"
[ "$1" = "ls-remote" ] || { echo "fake git: unexpected $*" >&2; exit 2; }
[ -f "$S/git-broken" ] && { echo "fatal: unable to access the remote" >&2; exit 128; }
for last; do :; done
grep -qx "\${last#refs/tags/}" "$S/git-tags" 2>/dev/null && echo "${"c".repeat(40)} $last"
exit 0
`;

interface Registry {
  /** Versions npm has, oldest first. */
  versions?: string[];
  latest?: string;
  staged?: string;
  /** The commit npm recorded for the version in package.json. */
  gitHead?: string;
  /** Tags the repository has, like `v5.2.18`. */
  gitTags?: string[];
  knobs?: Record<string, string>;
}

const made: string[] = [];
const temporary = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

// The stubs are the same for every registry. macOS takes 0.1 seconds to check a new program before its first start.
let bin: string;
beforeAll(() => {
  bin = temporary("fake-npm-bin-");
  for (const [name, stub] of [["npm", FAKE_NPM], ["curl", FAKE_CURL], ["git", FAKE_GIT]]) {
    fs.writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  }
});

function fakeRegistry(registry: Registry) {
  const dir = temporary("fake-npm-");
  const state = path.join(dir, "state");
  fs.mkdirSync(state);
  const put = (file: string, value: string) => fs.writeFileSync(path.join(state, file), `${value}\n`);
  if (registry.versions?.length) put("versions", registry.versions.join("\n"));
  if (registry.latest) put("tag.latest", registry.latest);
  if (registry.staged) put("tag.staged", registry.staged);
  if (registry.gitHead) put("githead", registry.gitHead);
  if (registry.gitTags?.length) put("git-tags", registry.gitTags.join("\n"));
  for (const [knob, value] of Object.entries(registry.knobs ?? {})) put(knob, value);

  const tag = (name: string) => {
    const file = path.join(state, `tag.${name}`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : undefined;
  };

  /** Runs npm-release.sh as the workflow run of `sha` for `version`. */
  const run = async (version: string, sha = SHA) => {
    const repo = fs.mkdtempSync(path.join(dir, "repo-"));
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: NAME, version }));
    put("package-version", version);
    const output = path.join(repo, "github-output");
    const logFile = path.join(state, "log");
    fs.rmSync(logFile, { force: true });
    const child = spawn("bash", [path.join(root, ".github/scripts/npm-release.sh")], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_STATE: state,
        GITHUB_OUTPUT: output,
        GITHUB_SHA: sha,
        NPM_WAIT_ATTEMPTS: "3",
        NPM_WAIT_INTERVAL: "0",
        NPM_VERIFY_ATTEMPTS: "3",
        NPM_VERIFY_INTERVAL: "0",
      },
    });
    const [stdout, stderr, status] = await Promise.all([text(child.stdout), text(child.stderr), new Promise<number | null>((done) => child.once("close", done))]);
    const outputs = Object.fromEntries(
      (fs.existsSync(output) ? fs.readFileSync(output, "utf8") : "").split("\n").filter(Boolean).map((line) => line.split("=")),
    );
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    return {
      status,
      text: stdout + stderr,
      published: outputs.published as string | undefined,
      version: outputs.version as string | undefined,
      /** Every npm command that changes the registry, in order. */
      writes: log.split("\n").filter((line) => /^npm (publish|dist-tag)/.test(line)),
    };
  };

  /** What the github-release job does after a run that reported published=true. */
  const createReleaseTag = (version: string) => fs.appendFileSync(path.join(state, "git-tags"), `v${version}\n`);

  return { run, tag, createReleaseTag, knob: (name: string, value = "1") => put(name, value), unknob: (name: string) => fs.rmSync(path.join(state, name), { force: true }) };
}

const PUBLISH_STAGED = "npm publish --provenance --access public --tag staged";
const PROMOTE = (version: string) => `npm dist-tag add ${NAME}@${version} latest`;

describe("publish workflow", () => {
  it("runs one publish at a time and never cancels one in progress", () => {
    // Two merges once published concurrently and the older version finished last,
    // leaving npm's `latest` on it.
    expect(workflow).toMatch(/^concurrency:\n  group: publish-npm\n  cancel-in-progress: false$/m);
  });

  it("leaves every npm decision to npm-release.sh", () => {
    const step = workflow.slice(workflow.indexOf("- name: Publish if version changed"), workflow.indexOf("# Tags the commit"));
    expect(step).toContain("id: publish");
    expect(step).toContain("run: bash .github/scripts/npm-release.sh");
    expect(step).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN/);
    expect(workflow).not.toMatch(/^\s*npm (publish|dist-tag)\b/m);
  });

  it("publishes with trusted publishing: OIDC, an exactly pinned npm that can move dist-tags, and no token", () => {
    // npmjs.com trusted publishing needs npm >= 11.5.1 and `id-token: write`; moving a
    // dist-tag through it needs npm >= 11.21.0. Node 22 bundles npm 10.
    const publishJob = workflow.slice(workflow.indexOf("\n  publish:\n"), workflow.indexOf("\n  # Tags the commit"));
    expect(publishJob).toMatch(/permissions:\n {6}contents: read\n {6}id-token: write/);
    const pinned = /npm install -g npm@(\S+)/.exec(publishJob)?.[1];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    const [major, minor] = pinned!.split(".").map(Number);
    expect(major > 11 || (major === 11 && minor >= 21)).toBe(true);
    expect(publishJob.indexOf("npm install -g npm@")).toBeLessThan(publishJob.indexOf("npm-release.sh"));
    // registry-url would write a placeholder token into .npmrc; the secret expired on 2026-12-03.
    const code = workflow.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/registry-url|NODE_AUTH_TOKEN|NPM_TOKEN/);
    expect(release).not.toMatch(/NPM_TOKEN/);
  });

  it("does not move the publish triggers or the release rule", () => {
    const lines = workflow.split("\n").filter((line) => line.trim() && !line.trimStart().startsWith("#"));
    const events = lines.join("\n").match(/^on:\n(?:[ \t].*(?:\n|$))*/m)?.[0].trimEnd();
    expect(events, "publishing must be triggered only by a push to main").toBe("on:\n  push:\n    branches: [main]");
    expect(workflow).toMatch(/github-release:\n {4}needs: publish\n {4}if: needs\.publish\.outputs\.published == 'true'/);
    expect(workflow).toMatch(/registry:\n {4}needs: publish\n {4}if: needs\.publish\.outputs\.published == 'true'/);
  });
});

describe("npm-release.sh", () => {
  it("never publishes a version straight to latest", () => {
    const publishes = release.split("\n").filter((line) => /^\s*npm publish /.test(line));
    expect(publishes.map((line) => line.trim()).sort()).toEqual([
      'npm publish --provenance --access public --tag "$STAGED_TAG"',
      "npm publish --provenance --access public --tag next",
    ]);
    const staged = /^STAGED_TAG=(\S+)$/m.exec(release)?.[1];
    expect(staged).toBeTruthy();
    expect(["latest", "next"]).not.toContain(staged);
    // Nothing may depend on removing a tag: `staged` is never removed (5.2.20 was refused a removal).
    expect(release).not.toMatch(/dist-tag rm/);
  });

  it("names the command that promotes by hand in every failure", () => {
    expect(release).toContain('PROMOTE_BY_HAND="npm dist-tag add $NAME@$CURRENT latest"');
    const errors = release.split("\n").filter((line) => line.includes("::error::") && !/npm view \$1|Could not ask the repository/.test(line));
    expect(errors).toHaveLength(3);
    for (const line of errors) expect(line).toContain("$PROMOTE_BY_HAND");
  });

  it.runIf(posix).each([".github/scripts/npm-release.sh", ".github/scripts/wait-for-npm.sh"])("%s is valid bash", (file) => {
    const result = spawnSync("bash", ["-n", path.join(root, file)], { encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  describe("version comparison", () => {
    it.each([["5.10.0", "5.9.9", "true\n"], ["5.9.9", "5.10.0", "false\n"]])("prints for %s and %s: %j", (a, b, printed) => {
      expect(execFileSync("node", [path.join(root, ".github/scripts/semver-newer.mjs"), a, b], { encoding: "utf8" })).toBe(printed);
    });

    it.each([
      ["5.1.43", "5.1.42", true],
      ["5.1.42", "5.1.43", false],
      ["5.1.43", "5.1.43", false],
      ["5.10.0", "5.9.9", true],
      ["5.2.0", "5.1.43", true],
      ["6.0.0", "5.99.99", true],
      ["5.1.43", "0.0.0", true],
    ])("compares %s with %s numerically: %s", (a, b, expected) => expect(isNewer(a, b)).toBe(expected));

    it.each([
      ["1.0.0", "1.0.0-rc.1", true],
      ["1.0.0-rc.1", "1.0.0", false],
      ["1.0.0-rc.2", "1.0.0-rc.1", true],
      ["1.0.0-rc.10", "1.0.0-rc.2", true],
      ["1.0.0-beta", "1.0.0-alpha", true],
      ["1.0.0-alpha.1", "1.0.0-alpha", true],
      ["1.0.0-alpha", "1.0.0-alpha.1", false],
      ["1.0.0-1", "1.0.0-alpha", false],
      ["1.0.0-alpha", "1.0.0-1", true],
      ["1.0.0-rc.1", "1.0.0-rc.1", false],
      ["5.3.0-beta.1", "5.2.0", true],
      ["1.0.0+build.5", "1.0.0", false],
    ])("follows semver precedence for prereleases: %s vs %s", (a, b, expected) => expect(isNewer(a, b)).toBe(expected));
  });

  describe.runIf(posix)("reading npm's answer", () => {
    const fn = /(npm_view\(\) \{[\s\S]*?\n\})/.exec(release)?.[1];

    const ask = (npmBody: string) => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "fake-npm-"));
      try {
        fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\n${npmBody}\n`, { mode: 0o755 });
        const result = spawnSync("bash", ["-c", `${fn}\nnpm_view some-pkg version; echo "[rc=$?]"`], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        });
        return { out: result.stdout, err: result.stderr };
      } finally {
        fs.rmSync(bin, { recursive: true, force: true });
      }
    };

    it("is present", () => expect(fn).toBeTruthy());

    it("returns the version npm reports", () => {
      expect(ask('echo "5.1.43"').out).toBe("5.1.43[rc=0]\n");
    });

    it("keeps an npm warning on stderr out of the version it returns", () => {
      const { out, err } = ask('echo "npm warn config something is deprecated" >&2; echo "5.1.43"');
      expect(out).toBe("5.1.43[rc=0]\n");
      expect(err).toBe("");
    });

    it("treats E404 as never published: empty answer, success", () => {
      expect(ask('echo "npm error code E404" >&2; exit 1').out).toBe("[rc=0]\n");
    });

    it("fails hard on any other npm failure instead of falling back to 0.0.0", () => {
      const { out, err } = ask('echo "npm error code ETIMEDOUT" >&2; exit 1');
      expect(out).toBe("[rc=1]\n");
      expect(err).toContain("::error::npm view some-pkg version failed");
    });
  });

  // Each case runs the real script against a fake registry: no network. A run is many
  // small processes, so the cases go side by side.
  describe.runIf(canRun).concurrent("what it does to npm", () => {
    const released = { versions: ["5.2.18"], latest: "5.2.18", staged: "5.2.18", gitTags: ["v5.2.18"] };
    /** 5.2.19 is on npm, published from `gitHead`, and no run has created its tag yet. */
    const untagged = (latest: string, gitHead: string, extra: string[] = []) =>
      ({ versions: ["5.2.18", "5.2.19", ...extra], latest, staged: extra.at(-1) ?? "5.2.19", gitHead, gitTags: ["v5.2.18"] });

    it("publishes a new stable version as staged, waits for the tarball, then moves latest and leaves staged on it", async () => {
      const npm = fakeRegistry(released);
      const result = await npm.run("5.2.19");
      expect(result.status).toBe(0);
      expect(result.writes).toEqual([PUBLISH_STAGED, PROMOTE("5.2.19")]);
      expect(result.text).toContain("npm serves some-pkg@5.2.19 and its tarball");
      expect(result.text).not.toContain("::warning::");
      expect(result).toMatchObject({ published: "true", version: "5.2.19" });
      expect(npm.tag("latest")).toBe("5.2.19");
      expect(npm.tag("staged")).toBe("5.2.19");
    });

    it("leaves latest alone and fails, naming the state and the command, when the tarball never downloads", async () => {
      const npm = fakeRegistry({ ...released, knobs: { "tarball-code": "404" } });
      const result = await npm.run("5.2.19");
      expect(result.status).toBe(1);
      expect(result.writes).toEqual([PUBLISH_STAGED]);
      expect(result.published).toBeUndefined();
      expect(npm.tag("latest")).toBe("5.2.18");
      expect(npm.tag("staged")).toBe("5.2.19");
      expect(result.text).toContain("::error::npm never served the tarball of some-pkg@5.2.19");
      expect(result.text).toContain("`latest` is still 5.2.18");
      expect(result.text).toContain("are unaffected");
      expect(result.text).toContain(PROMOTE("5.2.19"));
    });

    it("does not get stuck on a 404 that npm's cache repeats after an early question", async () => {
      // 8.1.4 waited 301 seconds: the first question came moments before the tarball did.
      const npm = fakeRegistry({ ...released, knobs: { "tarball-late": "1" } });
      const result = await npm.run("5.2.19");
      expect(result.text).toContain("metadata is there but the tarball answered 404");
      expect(result).toMatchObject({ status: 0, published: "true" });
      expect(npm.tag("latest")).toBe("5.2.19");
    });

    it("does not promote while npm's cache still answers 404 to everyone else", async () => {
      const npm = fakeRegistry({ ...released, knobs: { "remembered-404": "https://registry.example/pkg.tgz" } });
      expect((await npm.run("5.2.19")).status).toBe(1);
      expect(npm.tag("latest")).toBe("5.2.18");
    });

    it("promotes on a re-run a version that is on npm but never became latest, without publishing again", async () => {
      const npm = fakeRegistry({ ...released, knobs: { "tarball-code": "404" } });
      expect((await npm.run("5.2.19")).status).toBe(1);
      npm.knob("tarball-code", "200");
      const rerun = await npm.run("5.2.19");
      expect(rerun.status).toBe(0);
      expect(rerun.writes).toEqual([PROMOTE("5.2.19")]);
      expect(rerun.published).toBe("true");
      expect(npm.tag("latest")).toBe("5.2.19");
    });

    it("fails, naming the state and the command, when npm refuses to move latest", async () => {
      const npm = fakeRegistry({ ...released, knobs: { "refuse-dist-tag": "1" } });
      const result = await npm.run("5.2.19");
      expect(result.status).toBe(1);
      expect(result.writes).toEqual([PUBLISH_STAGED, PROMOTE("5.2.19")]);
      expect(result.published).toBeUndefined();
      expect(npm.tag("latest")).toBe("5.2.18");
      expect(result.text).toContain("::error::npm refused to move `latest` to some-pkg@5.2.19");
      expect(result.text).toContain("`latest` is still 5.2.18");
      expect(result.text).toContain("are unaffected");
      expect(result.text).toContain(PROMOTE("5.2.19"));
    });

    it("finishes the release on a re-run when the version is latest but its tag does not exist yet", async () => {
      // `latest` was moved by hand, or an earlier run stopped right after moving it.
      const npm = fakeRegistry(untagged("5.2.19", SHA));
      const result = await npm.run("5.2.19");
      expect(result.status).toBe(0);
      expect(result.writes).toEqual([]);
      expect(result.published).toBe("true");
      expect(result.text).toContain("has no tag v5.2.19: finishing its release");
    });

    it("skips a version that is latest and tagged, wherever staged sits", async () => {
      // After every release `staged` stays on the released version: it is not a marker.
      for (const staged of ["5.2.18", undefined]) {
        const npm = fakeRegistry({ ...released, staged, gitHead: SHA });
        const result = await npm.run("5.2.18");
        expect(result.status).toBe(0);
        expect(result.writes).toEqual([]);
        expect(result.published).toBe("false");
        expect(result.text).not.toContain("::warning::");
      }
    });

    it("skips, without a warning, a later push that did not change a released version", async () => {
      const npm = fakeRegistry({ ...released, gitHead: OTHER_SHA });
      const result = await npm.run("5.2.18");
      expect(result.status).toBe(0);
      expect(result.published).toBe("false");
      expect(result.text).not.toContain("::warning::");
    });

    it("skips a full re-run of a release it already finished", async () => {
      const npm = fakeRegistry(released);
      expect((await npm.run("5.2.19")).published).toBe("true");
      npm.createReleaseTag("5.2.19");
      const rerun = await npm.run("5.2.19");
      expect(rerun.status).toBe(0);
      expect(rerun.writes).toEqual([]);
      expect(rerun.published).toBe("false");
    });

    it("fails, and does not read it as no tag, when the repository cannot be asked for the tag", async () => {
      for (const registry of [untagged("5.2.19", SHA), { ...released, versions: ["5.2.18", "5.2.19"], latest: "5.2.19", gitTags: ["v5.2.18", "v5.2.19"] }]) {
        const npm = fakeRegistry({ ...registry, knobs: { "git-broken": "1" } });
        const result = await npm.run("5.2.19");
        expect(result.status).toBe(1);
        expect(result.writes).toEqual([]);
        expect(result.published).toBeUndefined();
        expect(result.text).toContain("::error::Could not ask the repository whether the tag v5.2.19 exists");
      }
    });

    it("neither publishes nor promotes a version older than latest", async () => {
      for (const versions of [["5.2.18", "5.2.19"], ["5.2.19"]]) {
        const npm = fakeRegistry({ versions, latest: "5.2.19", staged: "5.2.19", gitHead: OTHER_SHA, gitTags: ["v5.2.18", "v5.2.19"] });
        const result = await npm.run("5.2.18");
        expect(result.status).toBe(0);
        expect(result.writes).toEqual([]);
        expect(result.published).toBe("false");
        expect(result.text).not.toContain("::warning::");
        expect(npm.tag("latest")).toBe("5.2.19");
      }
    });

    it("warns, and changes nothing, when its unfinished release was overtaken by a newer latest", async () => {
      const npm = fakeRegistry(untagged("5.2.20", SHA, ["5.2.20"]));
      const result = await npm.run("5.2.19");
      expect(result.status).toBe(0);
      expect(result.writes).toEqual([]);
      expect(result.published).toBe("false");
      expect(result.text).toContain("::warning::some-pkg@5.2.19 was published but its release was never finished");
      expect(result.text).toContain("`latest` is now 5.2.20");
    });

    it("does not move latest backwards when a newer version became latest during the wait", async () => {
      const npm = fakeRegistry({ ...released, knobs: { "latest-after-wait": "5.2.20" } });
      const result = await npm.run("5.2.19");
      expect(result.status).toBe(0);
      expect(result.writes).toEqual([PUBLISH_STAGED]);
      expect(result.published).toBe("false");
      expect(npm.tag("latest")).toBe("5.2.20");
      expect(result.text).toContain("::warning::some-pkg@5.2.19 was not promoted");
    });

    it("fails when npm accepts the move but never shows it, and a re-run recovers", async () => {
      const npm = fakeRegistry({ ...released, knobs: { "swallow-dist-tag": "1" } });
      const result = await npm.run("5.2.19");
      expect(result.status).toBe(1);
      expect(result.writes).toEqual([PUBLISH_STAGED, PROMOTE("5.2.19")]);
      expect(result.published).toBeUndefined();
      expect(result.text).toContain("::error::npm accepted the move");
      npm.unknob("swallow-dist-tag");
      const rerun = await npm.run("5.2.19");
      expect(rerun.writes).toEqual([PROMOTE("5.2.19")]);
      expect(rerun.published).toBe("true");
    });

    it("leaves an unfinished release to the run of the commit it was published from", async () => {
      for (const npm of [fakeRegistry(untagged("5.2.18", OTHER_SHA)), fakeRegistry(untagged("5.2.19", OTHER_SHA))]) {
        const result = await npm.run("5.2.19");
        expect(result.status).toBe(0);
        expect(result.writes).toEqual([]);
        expect(result.published).toBe("false");
        expect(result.text).toContain(`::warning::some-pkg@5.2.19 is on npm but its release is not finished`);
        expect(result.text).toContain(OTHER_SHA);
      }
    });

    it("publishes a prerelease under next and never touches latest", async () => {
      const npm = fakeRegistry(released);
      const result = await npm.run("5.3.0-beta.1");
      expect(result.status).toBe(0);
      expect(result.writes).toEqual(["npm publish --provenance --access public --tag next"]);
      expect(result.published).toBe("true");
      expect(npm.tag("latest")).toBe("5.2.18");
      const rerun = await npm.run("5.3.0-beta.1");
      expect(rerun.writes).toEqual([]);
      expect(rerun.published).toBe("false");
    });

    it("stops before publishing when npm cannot be read", async () => {
      const npm = fakeRegistry({ ...released, knobs: { "view-broken": "1" } });
      const result = await npm.run("5.2.19");
      expect(result.status).toBe(1);
      expect(result.writes).toEqual([]);
      expect(result.text).toContain("::error::npm view some-pkg version failed");
    });
  });
});

describe("waiting for npm to serve a version", () => {
  it("needs both the version's metadata and a 200 from its tarball URL", () => {
    expect(wait).toContain("registry.npmjs.org");
    expect(wait).toContain(".dist.tarball");
    expect(wait).toContain("%{http_code}");
    expect(wait).toMatch(/= "200"/);
  });

  it("waits about 15 minutes, then exits 1", () => {
    const attempts = Number(/ATTEMPTS=\$\{NPM_WAIT_ATTEMPTS:-(\d+)\}/.exec(wait)?.[1]);
    const interval = Number(/INTERVAL=\$\{NPM_WAIT_INTERVAL:-(\d+)\}/.exec(wait)?.[1]);
    expect(attempts * interval).toBeGreaterThanOrEqual(14 * 60);
    expect(attempts * interval).toBeLessThanOrEqual(20 * 60);
    expect(wait.trimEnd().endsWith("exit 1")).toBe(true);
  });

  it("is what the registry job runs before mcp-publisher, and a timeout fails that job", () => {
    const start = workflow.indexOf("- name: Wait for the npm registry to serve the new version");
    const end = workflow.indexOf("- name: Install mcp-publisher");
    expect(start).toBeGreaterThan(workflow.indexOf("\n  registry:\n"));
    expect(end).toBeGreaterThan(start);
    const step = workflow.slice(start, end);
    expect(step).toContain('if ! bash .github/scripts/wait-for-npm.sh "$NAME" "$VERSION"; then');
    expect(step).toContain("::error::");
    expect(step).not.toContain("::warning::");
    expect(step).toMatch(/exit 1/);
  });
});
