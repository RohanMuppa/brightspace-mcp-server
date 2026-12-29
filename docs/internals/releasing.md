# Releasing

How a change reaches users, for anyone merging a PR or touching `.github/workflows/`.

## What you do

1. Bump `version` in `package.json`. Keep `package-lock.json` (two fields), `server.json` (every version field) and `gemini-extension.json` on the same number.
2. Add a new section for that version at the top of [CHANGELOG.md](../../CHANGELOG.md), headed with the version and today's date, with a line written for someone who uses the server. `tests/docs/doc-structure.test.ts` fails when the version in `package.json` has no entry.
3. Merge to `main` once CI passes on the head commit. GitHub insists only on `pr-rules`, so look at the test jobs yourself: a failure that is merged holds up every release until it is fixed ([CI](#ci)). Merge the next version when `publish.yml` is done with this one.

Every PR that ships takes its own version number. If another PR merged first and took the number you chose, merge `main` into your branch and take the next one. Never add your line to a version that is already on `main`: that version is already published.

A PR needs the bump when it changes what ships in the npm package: compiled source under `src/`, bundled `skills/`, `scripts/install-browser.cjs`, `README.md`, `LICENSE`, or `package.json`. Users run `npx -y brightspace-mcp-server@latest`, so they get a change only after a publish, and the workflow skips publishing when the version is unchanged. A PR that touches only tests, CI or files under `docs/` does not need one.

[LLMs.md](../../LLMs.md) starts on `main` and sends installing agents to the guide at npm's `gitHead`. That commit is available before the GitHub release job creates the tag. Ship changes to the setup steps with a version bump so npm can point agents to them. Keep the initial release lookup usable with the previous release.

## What happens next

`.github/workflows/publish.yml` runs only on a push to `main`. `tests/release/publish-workflow.test.ts` checks the entire trigger block. Its `publish` job runs `.github/scripts/npm-release.sh`, which makes every npm decision.

- It publishes only when `version` in `package.json` changed, and only after every test passes on macOS, Windows and Linux ([CI](#ci)).
- A stable version reaches users in three steps:
  1. `npm publish --tag staged`. The version is on npm, but `latest` still points at the previous one, so `npx -y brightspace-mcp-server@latest` keeps serving the previous version.
  2. `.github/scripts/wait-for-npm.sh` asks npm every 5 seconds, up to 15 minutes, until the metadata for the exact version exists and the `dist.tarball` URL in it answers 200. It adds a new query string to the URL each time: npm's servers remember a 404 for 5 minutes.
  3. `npm dist-tag add brightspace-mcp-server@<version> latest`. The script then reads `dist-tags.latest` back, for up to 5 minutes, until it shows the version. `staged` is left where it is.
- A prerelease (a version containing `-`) is published to npm with `--tag next`; `latest` stays unchanged. The GitHub release and MCP Registry jobs for that prerelease are enabled only if its npm publish succeeds and sets `published=true`.
- Once npm is done, the `github-release` job tags that run's commit `v<version>` and creates the GitHub release with generated notes, and the `registry` job publishes `server.json` to the MCP Registry. Both run only when the `publish` job's `published` output is `true`.

## How the publish job signs in to npm

There is no npm token in this repository.

- The `publish` job proves who it is with GitHub's OIDC token (`permissions: id-token: write`). npm accepts it because the package has a trusted publisher, and signs the provenance statement from the same token.
- The job installs the exact npm in `publish.yml` (`npm install -g npm@<version>`, never a range), because Node 22 ships npm 10.
- Trusted publishing needs npm 11.5.1 or newer. Moving a dist-tag with it needs 11.21.0 or newer.
- [npm's trusted publishing docs](https://docs.npmjs.com/trusted-publishers) list the requirements.

The trusted publisher is a setting on npmjs.com that only an owner of the package can change. Package `brightspace-mcp-server` > Settings > Trusted Publisher > GitHub Actions:

| Field | Value |
|---|---|
| Organization or user | `RohanMuppa` |
| Repository | `brightspace-mcp-server` |
| Workflow filename | `publish.yml` |
| Environment name | empty (the workflow uses no GitHub environment) |
| Allowed actions | tick both `npm publish` and `npm dist-tag` |

- All fields are case-sensitive, and npm does not check them when you save. A wrong value shows up only in the next publish, as `404 Not Found - PUT` or "requires you to be logged in" before anything reaches npm.
- A new trusted publisher expires unless it completes a successful publish within 2 days, and it cannot be edited: delete it and make a new one.
- Renaming `publish.yml`, moving the repository, or running the publish from another workflow breaks the match. Change the setting in the same step.
- Without `npm dist-tag` ticked, the publish succeeds under `staged` and the move to `latest` is refused. That is the stuck release below.
- `registry-url` is left out of `actions/setup-node` on purpose: it writes a placeholder token into `.npmrc`, and a token is the thing this job no longer uses.

**Why:** the `NPM_TOKEN` secret was set on 2026-09-04, and npm write tokens last at most 90 days. It expired on 2026-12-03.

- Every publish run after that failed with `404 Not Found - PUT` right after the provenance statement was signed (run 47931146175). 5.14.0 to 5.14.2 never reached npm.
- npm is also retiring tokens that bypass two-factor authentication, so a new token would have expired again. Trusted publishing has nothing to expire.
- Both "Allowed actions" are needed. `npm publish` publishes the version under `staged`, and `npm dist-tag` moves `latest` once the tarball downloads. npm lets a trusted publisher manage dist-tags only when that box is ticked, separately from publishing.
- Checked 2026-12-07 against npm's docs and the source of npm 11.21.3: OIDC covers `npm publish`, `npm stage publish` and `npm dist-tag`, so the staging below stays. The first real run on this setup is the proof.

To confirm a release:
- `npm view brightspace-mcp-server dist-tags` shows `latest` on the new version. `staged` shows it too.
- The tarball downloads: `curl -sSL -o /dev/null -w '%{http_code}\n' "$(npm view brightspace-mcp-server@<version> dist.tarball)"` prints `200`.
- `gh release view v<version>` finds the release.

## Rules the publish step obeys

- **Publishing is serialized.** The workflow uses `concurrency: publish-npm`, and a run that has started always finishes. But GitHub keeps only the newest waiting run and cancels the others, so after three quick merges the version in the middle may never reach npm. The newest one contains its changes. **Why:** four merges within 41 seconds on 2026-12-03 cancelled the two runs in the middle.
- **`latest` moves only to a version that can be downloaded.** A stable version is never published as `latest`. The tag is moved afterwards, and only once the tarball answers 200.
- **Only a newer version is published.** `npm publish` runs only when `package.json`'s version is semver-greater than npm's `latest`. The comparison is full semver precedence (`.github/scripts/semver-newer.mjs`).
- **`latest` never moves backwards.** The script reads `latest` again after the tarball wait, right before moving it. If a newer version took `latest` in the meantime, it leaves the tag alone and ends with a warning and `published=false`.
- **A lookup failure stops the job.** An `npm view` failure other than E404 fails the job. It never falls back to `0.0.0`.
- **`npm view` stdout and stderr are read separately**, so an `npm warn` line cannot corrupt the version that was read.
- **`staged` always sits on the newest stable version, and means nothing.** Nothing removes it: it moves on the next stable publish. No decision reads it.
- **Prereleases stay off `latest`.** They never get the `staged` tag or the tarball wait either.
- **`published` means finished, and is `true` once per release.** It is `true` when this run left the version as `latest` (or published a prerelease), and `false` when it changed nothing. If the script fails, the job fails and the jobs after it are skipped. The tag `v<version>`, made by the `github-release` job, tells a re-run whether there is work left:

  | npm and the repository when the run starts | What the run does | `published` |
  |---|---|---|
  | version not on npm, newer than `latest` | publish as `staged`, wait, promote | `true` |
  | version on npm, newer than `latest` | wait, promote (no second publish) | `true` |
  | version is `latest`, no tag `v<version>` | nothing on npm: lets the later jobs run | `true` |
  | version is `latest`, tag `v<version>` exists | nothing: the release is finished | `false` |
  | version older than `latest` | nothing | `false` |

- **The tag lookup is `git ls-remote --tags origin refs/tags/v<version>`.** The job's checkout and `contents: read` are enough for it. If the lookup fails, the job fails: "could not ask" is never read as "no tag". No real run has reached this lookup with a missing tag yet; the first stuck release will.
- **Only the run for the published commit finishes a release.** The second and third rows apply only when the commit npm recorded for the version (`gitHead`) is the run's commit. Any other run prints a warning and changes nothing, so the GitHub release never tags a commit the package was not built from.
- **The MCP Registry publish waits for the tarball too.** The `registry` job runs the same `wait-for-npm.sh` before its publish step, so a prerelease, or a re-run of that job alone, cannot reach a publish that would be refused. If npm never serves the tarball the job fails with an error. The job is `continue-on-error`, so that does not fail the workflow.

**Why:** on 2026-11-19 npm reported a new version as `latest` before the version could be downloaded, twice. In that window a fresh `npx brightspace-mcp-server@latest` could not start.

- 5.2.16: the tarball URL answered 404 for about 5 minutes.
- 5.2.18: npm had no metadata for the version for about 3 minutes, then served the metadata with a 404 tarball for about 5 more.
- 5.2.14, the same day: the MCP Registry publish got a 400 three times, because the old wait step gave up after 2 minutes.
- npm's servers remember a 404 for 5 minutes, which explains the 5 minutes above. 8.1.4 asked for its tarball once too early on 2026-12-13, and then waited 301 seconds (run 49134178726).

`tests/release/publish-workflow.test.ts` runs the script against a fake registry for each row above and each failure below.

**Why:** the first real run of this flow, 5.2.20 on 2026-11-19, ran with the old `NPM_TOKEN` secret.

- Publishing as `staged` and `npm dist-tag add ... latest` both worked, and `latest` never pointed at a tarball that could not be downloaded.
- `npm dist-tag rm brightspace-mcp-server staged` was refused with a 403.
- The script used to remove `staged` and read "`staged` still on the version" as "release not finished". With the removal refused, that was true after every release. So it no longer removes the tag, and reads the release tag instead. That stays true under trusted publishing: nothing depends on removing a tag.

**Why:** two PRs merged back to back on 2026-11-09 (#413 and #422) ran their publish jobs at the same time. The run for the older commit finished last and left npm's `latest` one version behind what had been published. Serialized publishing and the newer-only rule came from that (#425).

## The MCP SDK is pinned

`@modelcontextprotocol/server` and `@modelcontextprotocol/node` are pinned to exact versions in `package.json`, with no `^`.

- `tests/release/sdk-pins.test.ts` checks both dependency specs against the exact versions in the lockfile that CI installs.
- **Bump them deliberately,** in a PR of their own, with `tests/contract/` as the gate. Never let a range pick a new version.
- **Why:** `src/tools/legacy-wire.ts` depends on the SDK's exact error texts and on `_requestHandlers`, and the package ships no lockfile, so a range would take a new version on the next install. A bump must leave every snapshot in `tests/contract/__snapshots__/` unchanged.
- **Also check** that `tests/http/protocol-versions.test.ts` still passes: the served revisions are listed in `src/server.ts`, so a newer SDK cannot add one by itself, and an older client must still be offered exactly the five older ones.

## A release that is stuck

A stuck release is a failed `publish` job, with `npm view brightspace-mcp-server dist-tags` showing `latest` on the previous version and `staged` on the new one. Users are unaffected: they still get the previous version. There is no GitHub release and no MCP Registry entry for the new version yet. The job's error says which of these happened and prints the command to promote by hand.

| The error says | What happened | What to do |
|---|---|---|
| npm never served the tarball | 15 minutes passed without a 200 | Re-run the failed job. It skips the publish, waits again and promotes. |
| npm refused to move `latest` | `npm dist-tag add` failed. Check that the trusted publisher has `npm dist-tag` ticked and that the job's npm is 11.21.0 or newer | Tick `npm dist-tag` on the trusted publisher and re-run the failed job, or run `npm dist-tag add brightspace-mcp-server@<version> latest` as a maintainer and then re-run it. |
| could not ask the repository whether the tag exists | `git ls-remote` failed, before anything was changed | Re-run the failed job. |
| npm accepted the move but still reports the old `latest` | npm did not show the new tag within 5 minutes | Check `npm view brightspace-mcp-server dist-tags`, promote by hand if `latest` is still old, then re-run the failed job. |

Re-run the job after promoting by hand: the re-run finds the version as `latest` with no tag `v<version>` and reports `published=true`, so the GitHub release and the MCP Registry publish run. Do not create the tag or the release by hand before that re-run, or the re-run reads the release as finished and skips the MCP Registry publish.

The `github-release` job is `continue-on-error`. If it fails, the tag is still missing, so re-running that workflow run repeats both later jobs. The `registry` job then asks the MCP Registry for a version it already has and is refused, shown as a failed job that does not fail the workflow.

If a newer version ships before a stuck release is finished, re-running the stuck job changes nothing: `latest` never moves backwards, so the job warns and skips. That version then has no GitHub release and no MCP Registry entry unless someone creates them by hand. Users lose nothing, since the newer version contains it.

## CI

`ci.yml` holds the steps, and these workflows call it:

| When | Workflow | Systems | What runs after the type check |
|---|---|---|---|
| Every push to a pull request, and every edit of its title or description | `pr-rules.yml` | Linux on ARM with Node 24 | Every test when the program changes, otherwise the tests the change can affect. On the side `npm audit` and the [pull request checks](#pull-request-checks) |
| Every push, unless only docs changed | `ci-windows-macos.yml` | Windows with Node 24, macOS with Node 22 | The tests the change can affect |
| Every push to `main`, before anything is published | `publish.yml`, job `verify` | Linux on x64, Windows and macOS, each with Node 22 and 24 | Every test. With Node 24 also `npm run test:install` |
| By hand: `gh workflow run ci.yml --ref <branch>` | `ci.yml` itself | The same | The same |

- **One machine does as much as fits.** GitHub counts each job in whole minutes (free while this repository is public). Each also waits 3 to 5 seconds for its machine and spends 5 to 9 on everything but the tests (2026-12-26). So before a release, each system tests with both versions of Node one after the other.
- **`ci.yml` asks for `contents: read` and nothing more.** GitHub refuses to run `publish.yml` at all when the workflow it calls wants a permission that it does not have itself.
- Pull requests use both versions of Node. Windows and Linux get Node 24, which runs the same tests a sixth faster on Windows (2026-12-25) and a little faster on Linux. Neither version finds clearly more: from October to December 2026, CI failed 38 times only with Node 24 on Windows and 30 times only with Node 22, often by chance.
- A new push to a pull request stops the checks of the push before it.
- The machines have both versions of Node ready, so `ci.yml` runs `actions/setup-node` only when one is missing, or for a change to `.github/actions/setup-node`, such as a bump. **Why:** on Windows it takes 4 to 9 seconds, and waited 90 for its own download on 2026-12-26.
- On Windows the step that checks out the code also reads all of `node.exe`, in eight parts at once, and git does not ask whether GitHub's certificate was withdrawn. **Why:** programs there are on a slow disk and are read bit by bit while they run, which costs almost 2 seconds before the first test. That question costs another one (2026-12-26). Git still checks the certificate itself, and on the other systems it never asks.
- `npm run test:install` also runs on a pull request:
  - on every system, when the code that installs or repairs the server changes;
  - on Linux only, when what users install changes. That is `package.json` without the version and `devDependencies`. The lockfile alone does not count, because the package ships without it. A change to `tsconfig.json`, `.gitattributes`, the picker or the workflows that test pull requests counts too.
  - **Why only Linux:** next to the tests it takes almost a minute on Windows and 45 seconds on macOS (2026-12-26). It runs on all three before a release.
- Packages are installed with `npm ci --ignore-scripts`, so no Chromium is downloaded and no test in the default suite may need a browser. Browser tests run only with `BRIGHTSPACE_TEST_BROWSER=1`. `tests/release/browser-tests-opt-in.test.ts` checks the opt-in on both direct launches and fixtures that bind the browser launcher.
- Linux uses an ARM machine on pull requests. It starts in 4 seconds, where the x64 one takes 8, and runs the same tests a quarter faster (2026-12-25). The release check stays on x64, which most users have.
- Every job restores `node_modules` from a cache while git downloads the code. That takes 4 seconds on Windows and macOS and 1.5 on Linux. Installing starts only after git, and takes about 10, 5 and 2 (2026-12-26). Only x64 Linux always installs, because nothing saves a copy for it.
  - The name of a copy ends with a hash of `package-lock.json` and `package.json` without the package's own version. A job takes the newest copy, before it has these files, and installs when the copy is not the one that fits. So pull requests take 10 seconds longer on Windows after `main` goes back to older dependencies.
  - **Why `package.json` too:** only an install notices a lockfile that does not fit it.
  - Only `main` saves it, and only after every test passed. Pull requests read it. **Why:** `npm ci` also succeeds when it could not download an optional package, and vitest cannot run without some of them.
  - `verify` saves it for Windows and macOS. `security.yml` saves it for Linux, because it is the only job on `main` with the kind of machine that pull requests use. After a change of dependencies it runs every test first. It also repeats `npm audit` and the secret scan on every push to `main`, and on Mondays over the whole history. When any of this fails, the Security run is red and no new copy is saved, so pull requests install. It does not hold a release.
  - vitest leaves in it how long each file took, and starts the next runs with the longest.
- **A machine that stalls for a second must not fail a test.** Wait for the thing itself with `vi.waitFor`, never for a fixed time. `tests/setup/busy-machine.ts` lets it wait 10 seconds, and keeps saved files from waiting for the disk.
- **Test files share processes,** one after the other. Before each file, `tests/setup/fresh-process.ts` puts back what a test can change: the environment, the current folder, globals, the built-in modules, listeners, the clock. It also makes the file load the server's modules anew. Three things are left to the test:
  - **Stop what you start.** Close a server and clear a timer in the test. `npx vitest run --detectAsyncLeaks <file>` shows what a file leaves running.
  - **Use `vi.spyOn`** to replace something on an npm package, on a prototype or inside a built-in object. vitest undoes that after each file. A plain assignment there stays for the files after it.
  - **Put back a setting that you make through a function or a setter,** such as `process.umask`, `dns.setDefaultResultOrder`, `http.globalAgent` or `events.defaultMaxListeners`.
  - **Why:** with a process for each of the 264 files, starting them and loading the same packages was half of a full run (2026-12-25).
- **Tests do not use your git settings, or a repository that git names in variables such as `GIT_DIR`.** `tests/setup/git-isolation.ts` removes both. Give every git command of a test the `cwd` of its own repository: without that, git works on yours. **Why:** started by `git rebase --exec` in a linked worktree, tests committed to the branch they were run on (2026-12-26).

**When `verify` fails**, nothing is published and `main` stays red. Read which test failed, on which system, and with which Node version.

- A real failure: merge a fix. The next push to `main` publishes the version that was held, or the newer one.
- A failure by chance: re-run the job, then find the cause. **Why:** three of the chance failures of December 2026 were bugs that users could meet: a lost entry in the list of saved files, a shared server that did not start, and a download that saved an empty file.

### How a pull request's tests are picked

**Linux runs every test when the program changes**, which is anything in `src/`, `skills/` or `scripts/`. It is done with that when Windows is done with the picked tests.

For other changes, and on Windows and macOS, `.github/scripts/affected-tests.mjs` runs every test that uses a changed file, directly or through other files. It checks the types first. Try it on your branch, after a commit, with `node .github/scripts/affected-tests.mjs origin/main`. That runs the tests that Linux runs, but not `npm run test:install`.

- **A test uses** what it imports, what it mocks, and every file or folder of this repository it names in quotes. **A source file uses** what it imports, and what it names outside `src/`, such as `../skills`.
- **Everything runs on every system** when a change can reach any test: a dependency, the test settings and setup files, the picker, or the workflows that test pull requests. `EVERY_TEST` in the script lists them, except the dependencies, which are in `MANIFESTS`.
- **`tests/docs/` and `tests/release/` always run on Linux.** They read the repository's own files, which imports do not show. Apart from line endings, which these tests even out, the files are the same on every system. So Windows and macOS run one of them only when its own code changed: the test itself, or a script it names whole.
- **A changed tool does not count through the list of tools.** `src/tools/index.ts` lists every tool and the server imports it, so every test that starts a server uses all of them. Windows and macOS run only the tests that use the tool in another way, and `tests/release/affected-tests.test.ts` fails when a tool has none. What the tools use, such as the course sync, counts through the list everywhere.
- **An import of types does not count.** Compiling removes it, and the type check always covers all of `src/`.
- **A version bump** counts only for a test that reads `package.json` itself.
- **When a test reads a file of this repository, name it in quotes in the test:** its path from the root or from the test's own folder, or at least a folder it is in. The picker cannot see a path that only exists while the test runs. In `tests/docs/` and `tests/release/`, name a script whole: there a folder is not enough on Windows and macOS.

**What shows only after the merge,** when the release check runs every test:

- a failure on x64 Linux, or with the Node version that pull requests do not use on that system;
- a failure of `npm run test:install` that comes from anything but what users install or the code that installs and repairs, and on Windows and macOS any that does not come from that code, such as a new dependency that installs on Linux alone;
- a failure on Windows or macOS alone, in a test that the picker leaves out there: one that reaches a changed tool only through a started server, one in `tests/docs/` or `tests/release/` whose own code did not change, or any when only docs changed;
- on Windows and macOS, and on Linux when the program did not change, a test that the picker misses, or one that leaves something behind and so breaks a file that runs after it in the same process.

These turn `main` red and hold the release, so they do not reach npm.

**Checked** on 2026-12-26 against 40 past CI runs in which a test failed on several machines or for a Windows-only bug. In 39 the picker runs that test on the same systems, in 23 of them because it runs everything there. In the other a flaky test failed, which its docs-only change could not reach.

**Why:** every push used to run every test on all six combinations, in 12 jobs. From 2026-12-01 to 2026-12-25 a push to a pull request took 139 seconds, and all that CI did counted as 7,211 minutes. Made again with these workflows and TypeScript 7, the same pushes take 27 seconds each, and all of it counts as about 1,330 minutes.

## Pull request checks

`.github/workflows/pr-rules.yml` runs on every pull request (opened, edited, pushed to, reopened). `.github/actions/pr-rules` scans the first 30 commits for secrets with gitleaks, then runs `.github/scripts/check-pr.mjs`.

- The PR title, description and author reach the script through environment variables, never through `${{ }}` inside a shell command.
- The workflow uses `pull_request`, not `pull_request_target`, with a read-only token and no other secret, because it runs the PR's own copy of the script.

The checks run in the Linux job, on the side while it gets ready and tests the code:

- When they pass, the job `pr-rules` is skipped. GitHub counts a skipped job as passed.
- When they fail, or the Linux job stopped before it could tell, `pr-rules` runs them again on a machine of its own and says what is wrong.
- After an edit of the title or the base branch, the result from before still counts until the new run's Linux job is done. So wait for that run before you merge: `gh pr checks --watch`.

**Why:** a machine of their own would have to get ready for every push, which takes longer than the checks.

| Rule | Fails when |
|------|-----------|
| `rule:conventional-commits` | the PR title or any commit subject is not `type: subject` or `type(scope): subject`. Merge commits are not read. A commit (never the title) may be a GitHub `Revert "..."` or start with `fixup!`. A dependency bot's PR is exempt. Squash merge makes the title the commit on `main`. |
| `rule:no-ai-attribution` | a commit message (merge commits included, since a squash merge copies their trailers to `main`), the title or the description has a `Co-Authored-By` trailer naming an AI tool (a bare first name like Devin is not enough), or "Generated with" followed by one. |
| `rule:version-bump` | the PR changes a file listed under [What you do](#what-you-do) as shipping to users and its `version` is not newer than the one on the base branch. A dependency bot's PR is exempt. |
| `rule:docs-updated` | a warning only: a file in the "Read before you change" table changed, and none of the docs on its row did. A line `Not user-visible: <why>` in the description silences it. |

- **The script never passes by not looking.** A shallow clone, a missing base ref, no changed files, no commits of its own, an unset `PR_TITLE` or `BASE_REF`, or a table it cannot read ends with exit code 2 and an error, not a green check.
- **The output is safe to print.** PR text reaches the log inside `::error` annotations, so `%`, `\r` and `\n` are escaped and a title cannot start a workflow command. Commits are read with `git log -z`, so no message can hide the commits after it. Renames are read as a delete and an add, so moving a file out of `src/` still counts. A new run replaces an older one for the same PR (`concurrency`), and the check stops after 3 minutes in the Linux job, or 5 in its own.
- **The table is data.** The script reads the "Read before you change" table in `AGENTS.md` itself, and a file goes to its most specific row, so a new row needs no other edit. `tests/docs/contributing-rules.test.ts` fails if the table stops parsing.
- **The MCP Registry verifies npm ownership by name.** `tests/release/server-json.test.ts` catches a missing or mismatched `package.json` `mcpName` and `server.json` `name` in CI, before the publish workflow reaches the registry step.
- **The version files agreeing** (`package.json`, `package-lock.json`, `server.json`, `gemini-extension.json`) and **the changelog entry** are checked by `tests/release/server-json.test.ts` and `tests/docs/doc-structure.test.ts`, which run in CI like any test.
- Run it by hand: `BASE_REF=origin/main PR_TITLE="fix: x" PR_BODY="" node .github/scripts/check-pr.mjs`. `tests/release/pr-rules.test.ts` runs it against a throwaway git repository.

## Changing a rule

`.github/contributing-rules.json` has one entry per rule in `AGENTS.md`: an id, a hash of the rule's text, and either `enforcedBy` (files that must contain `rule:<id>`) or `reviewOnly` (why a script cannot judge it).

1. Edit the rule in `AGENTS.md`.
2. `npm run test:run` fails in `tests/docs/contributing-rules.test.ts`, naming the rule, its enforcer and the new hash.
3. Open the enforcer, change the check to match, and put the new hash in the entry. A new rule needs a new entry with its check, or with a `reviewOnly` reason.
4. Removing a rule removes its entry and its check. A check that names a rule with no entry fails the same test.

The test confirms that every rule has an entry and every enforcer names the rule. It cannot confirm that the check does what the rule says: that stays a review job.

`pr-rules` is the one required status check of `main`, so a broken rule or a leaked secret blocks the merge for everyone but an administrator. A failed test, type check or `npm audit` turns the pull request red but does not block it, so look at all checks before you merge. That is set in the repository's settings on GitHub, not in this repository.

**Why:** the rules in `AGENTS.md` and the checks in CI were two separate edits with nothing to say when they disagreed (2026-12-08). Only the version bump and the changelog entry were checked, and only after merge, by the publish workflow.
