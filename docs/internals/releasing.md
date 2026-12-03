# Releasing

How a change reaches users, for anyone merging a PR or touching `.github/workflows/`.

## What you do

1. Bump `version` in `package.json`. Keep `package-lock.json` (two fields) and `server.json` (every version field) on the same number.
2. Add a new section for that version at the top of [CHANGELOG.md](../../CHANGELOG.md), headed with the version and today's date, with a line written for someone who uses the server. `tests/docs/doc-structure.test.ts` fails when the version in `package.json` has no entry.
3. Merge to `main` once CI passes on the head commit.

Every PR that ships takes its own version number. If another PR merged first and took the number you chose, merge `main` into your branch and take the next one. Never add your line to a version that is already on `main`: that version is already published.

A PR needs the bump when it changes what ships in the npm package: anything under `src/`, `README.md`, or `package.json`. Users run `npx -y brightspace-mcp-server@latest`, so they get a change only after a publish, and the workflow skips publishing when the version is unchanged. A PR that touches only tests, CI or files under `docs/` does not need one.

## What happens next

`.github/workflows/publish.yml` runs on every push to `main`. It has three steps in order. `verify` runs the CI matrix. `build` installs, builds and packs the package with `npm pack`. `publish` publishes that tarball. The `publish` job runs `.github/scripts/npm-release.sh`, which makes every npm decision.

- **Approve the `npm` deployment.** The `publish` job uses the GitHub environment `npm`, so the run pauses at "Waiting for review" once `build` is green. A maintainer opens the run on GitHub, reviews the pending deployment and approves it. Nothing is published before that. The environment deploys only from `main`.
- It publishes only when `version` in `package.json` changed, and only after the CI matrix passes on macOS, Windows and Linux.
- A stable version reaches users in three steps:
  1. `npm publish --tag staged`. The version is on npm, but `latest` still points at the previous one, so `npx -y brightspace-mcp-server@latest` keeps serving the previous version.
  2. `.github/scripts/wait-for-npm.sh` polls npm every 20 seconds, up to 15 minutes, until the metadata for the exact version exists and the `dist.tarball` URL in it answers 200.
  3. `npm dist-tag add brightspace-mcp-server@<version> latest`. The script then reads `dist-tags.latest` back, for up to 5 minutes, until it shows the version. `staged` is left where it is.
- A prerelease (a version containing `-`) is published with `--tag next` and stops there.
- Every publish is `npm publish <tarball> --provenance --access public --ignore-scripts --tag <tag>`, so the registry shows provenance for the package.
- Once npm is done, the `github-release` job tags that run's commit `v<version>` and creates the GitHub release with generated notes, and the `registry` job publishes `server.json` to the MCP Registry. Both run only when the `publish` job's `published` output is `true`.

To confirm a release:
- `npm view brightspace-mcp-server dist-tags` shows `latest` on the new version. `staged` shows it too.
- The tarball downloads: `curl -sSL -o /dev/null -w '%{http_code}\n' "$(npm view brightspace-mcp-server@<version> dist.tarball)"` prints `200`.
- `gh release view v<version>` finds the release.

## Trusted publishing

npm publishing uses trusted publishing (GitHub Actions OIDC). No npm token is stored in the repository, and the `publish` job asks npm for a short-lived credential tied to this repository, the workflow file and the `npm` environment.

### One-time npm setup (a package maintainer does this)

On npmjs.com, open the package `brightspace-mcp-server`, then Settings, then Trusted Publisher, choose GitHub Actions, and enter:

| Field | Value |
|---|---|
| Organization or user | `RohanMuppa` |
| Repository | `brightspace-mcp-server` |
| Workflow filename | `publish.yml` |
| Environment name | `npm` |
| Allowed actions | tick `npm publish` and `npm dist-tag` |

The workflow filename and the environment name must match exactly, because npm compares them with the workflow run that asks for the credential. `npm dist-tag` is needed because the release script moves `latest` after the tarball is downloadable. npm stage publish is always allowed.

### How the jobs are split

- **`build` has no publish rights.** It runs `npm ci --ignore-scripts`, the build and `npm pack`, with `contents: read` only.
- **`publish` installs nothing.** It holds `id-token: write`, checks out the repository for the release script, downloads the tarball and the npm CLI from the `build` job's artifact, and runs the script. No package scripts run there: `npm publish` gets `--ignore-scripts`.
- **The npm CLI comes from the artifact.** Dist-tags with trusted publishing need npm 11.21.0 or newer, newer than the npm that ships with Node. `build` downloads `npm@11.21.3`, checks it against the integrity value pinned in `publish.yml`, and `publish` runs it from the archive. To change the version, change both values together.
- **`gitHead` is written before packing.** `build` runs `npm pkg set gitHead=$GITHUB_SHA` so the published package records its commit, which the script reads to decide which run may finish a release.
- **Actions are pinned to commits.** Every `uses:` in `.github/workflows/` names a full commit SHA with a `# vX.Y.Z` comment. `tests/release/publish-workflow.test.ts` fails on a `uses:` that is not pinned. To update one, resolve the tag to its commit (`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`, and follow an annotated tag to its commit) and change the SHA and the comment together.
- **The `registry` job is not in the `npm` environment.** It runs only after the approved `publish` job and publishes to the MCP Registry, not npm. It checks the `mcp-publisher` download against a pinned sha256 in `publish.yml`.

## Rules the publish step obeys

- **Publishing is serialized.** The workflow uses `concurrency: publish-npm` with no cancelling.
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

`tests/release/publish-workflow.test.ts` runs the script against a fake registry for each row above and each failure below.

**Why:** the first real run of this flow, 5.2.20 on 2026-11-19, showed that removing the `staged` tag can be refused.

- Publishing as `staged` and `npm dist-tag add ... latest` both worked, and `latest` never pointed at a tarball that could not be downloaded.
- `npm dist-tag rm brightspace-mcp-server staged` was refused with a 403.
- The script used to remove `staged` and read "`staged` still on the version" as "release not finished". With the removal refused, that was true after every release. So it no longer removes the tag, and reads the release tag instead.

**Why:** two PRs merged back to back on 2026-11-09 (#413 and #422) ran their publish jobs at the same time. The run for the older commit finished last and left npm's `latest` one version behind what had been published. Serialized publishing and the newer-only rule came from that (#425).

## The MCP SDK is pinned

`@modelcontextprotocol/server` and `@modelcontextprotocol/node` are pinned to exact versions in `package.json`, with no `^`.

- **Bump them deliberately,** in a PR of their own, with `tests/contract/` as the gate. Never let a range pick a new version.
- **Why:** `src/tools/legacy-wire.ts` depends on the SDK's exact error texts and on `_requestHandlers`, and the package ships no lockfile, so a range would take a new version on the next install. A bump must leave every snapshot in `tests/contract/__snapshots__/` unchanged.
- **Also check** that `tests/http/protocol-versions.test.ts` still passes: the served revisions are listed in `src/server.ts`, so a newer SDK cannot add one by itself, and an older client must still be offered exactly the five older ones.

## A release that is stuck

A run that waits at "Waiting for review" is not stuck: approve the `npm` deployment. A stuck release is a failed `publish` job, with `npm view brightspace-mcp-server dist-tags` showing `latest` on the previous version and `staged` on the new one. Users are unaffected: they still get the previous version. There is no GitHub release and no MCP Registry entry for the new version yet. The job's error says which of these happened and prints the command to promote by hand.

| The error says | What happened | What to do |
|---|---|---|
| npm never served the tarball | 15 minutes passed without a 200 | Re-run the failed job. It skips the publish, waits again and promotes. |
| npm refused to move `latest` | `npm dist-tag add` failed. Check that the trusted publisher on npm has `npm dist-tag` ticked and that the job ran npm 11.21.0 or newer (the job prints `npm -v`) | Run `npm dist-tag add brightspace-mcp-server@<version> latest` as a maintainer, then re-run the failed job. |
| could not ask the repository whether the tag exists | `git ls-remote` failed, before anything was changed | Re-run the failed job. |
| npm accepted the move but still reports the old `latest` | npm did not show the new tag within 5 minutes | Check `npm view brightspace-mcp-server dist-tags`, promote by hand if `latest` is still old, then re-run the failed job. |

Re-run the job after promoting by hand: the re-run finds the version as `latest` with no tag `v<version>` and reports `published=true`, so the GitHub release and the MCP Registry publish run. Do not create the tag or the release by hand before that re-run, or the re-run reads the release as finished and skips the MCP Registry publish.

The `github-release` job is `continue-on-error`. If it fails, the tag is still missing, so re-running that workflow run repeats both later jobs. The `registry` job then asks the MCP Registry for a version it already has and is refused, shown as a failed job that does not fail the workflow.

If a newer version ships before a stuck release is finished, re-running the stuck job changes nothing: `latest` never moves backwards, so the job warns and skips. That version then has no GitHub release and no MCP Registry entry unless someone creates them by hand. Users lose nothing, since the newer version contains it.

## CI

`.github/workflows/ci.yml` runs the build and `npm run test:run` on macOS, Ubuntu and Windows with Node 22 and 24. It installs with `npm ci --ignore-scripts`, so no Chromium is downloaded and no test in the default suite may need a browser. Browser tests run only with `BRIGHTSPACE_TEST_BROWSER=1`.
