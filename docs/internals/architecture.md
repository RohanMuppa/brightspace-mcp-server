# Architecture

How the server is put together, for someone about to change it. The rules for contributing are in [AGENTS.md](../../AGENTS.md).

## What it is

An MCP (Model Context Protocol) server that connects an AI app to D2L Brightspace, so the app can read grades, assignments, announcements, the syllabus, the roster, discussions and course content on demand. It only reads; the two exceptions are the tools that save files to the student's disk.

It is published on npm as `brightspace-mcp-server` and started by AI apps as `npx -y brightspace-mcp-server@latest`, so each app start picks up the newest version.

## Usage reporting

The server sends one-minute usage batches to the Cloudflare Worker configured in `src/utils/telemetry-settings.ts`. The [privacy section](../sign-in.md#usage-reports) describes the fields and opt-out. The separate local dev log is never an input to the collector.

`reportingSettings` in `src/utils/config.ts` is the only gate. Basic reporting is on unless an environment variable or a saved `telemetryConsent` turns it off. A saved value that is not a boolean counts as a no, and so does a `config.json` that exists but cannot be read (`UNREADABLE_CONFIG`). No file at all means on.

- **Why on for everyone:** the maintainer's decision (2026-12-19). Before 8.3.6 an installation that predated reporting stayed off until someone answered a form in the app or a question in setup. Both are gone.
- **Why a saved no still wins:** the published docs told those people that reporting would stay off.
- **The suite never reports.** `vitest.config.ts` turns reporting off for inherited environments, `tests/setup/no-usage-reports.ts` blocks the collector in-process, and `tests/utils/no-real-reports.test.ts` fails when a test launches a server with its own environment and no opt-out.

The collector accepts [anonymous diagnostics](diagnostics.md) separately from versioned JSON usage counters at `POST /v1/counts`. It rejects unexpected fields and values before D1. The original ten-field payload still works. A missing optional field stays SQL NULL and never becomes an opted-in "Other". The local preset lookup compares HTTPS origins. Keep the Worker school allowlist in sync with the presets. Tests exercise every preset.

All four extras require basic reporting. Interactive setup writes the default extras once, for a first setup only (`fresh` in `src/setup.ts`), so neither an upgrade nor a change of school widens what an installation shares. A shared runtime's settings key includes the choices. Changing the saved school drops them, and an environment override for a different school suppresses the school field.

The Worker hashes the random installation UUID with SHA-256 and records one activity row per tool day. Only Stats batches carry `details` and store that digest in `reports.installation_hash`. The private dashboard joins on the full digest and UTC day and shows only a 12-character label. The migration leaves old reports unlinked. The daily job deletes reports and activity outside the latest 30 UTC days.

#### Reading the private dashboard

The [diagnostic coverage table](diagnostics.md#coverage) explains the operations and failure stages in the anonymous table. Its observations never enter installation history, retention or call totals.

- Fresh setup requires a new random ID and new settings, including the one-use marker when `--prepare` created them. Stats sends the saved `telemetryInstallation` label or unknown. That label cannot prove freshness.
- Setup starts count only runs that saved settings with Stats enabled. Completion means setup finished, including an explicit choice to sign in later. Failure, cancellation or loss of either report can lower coverage. Preparation and exits before the save are invisible. Setup never turns Stats on, so these counts cover only people who set it in `config.json` first.
- `src/utils/telemetry-history.ts` keeps the first tool day with Stats on and optional fresh setup day locally, bound to the installation ID. It sends a first-use or returning category and only the milestones 0, 1, 7 and 30. An upgrade, inactivity or D1 cleanup cannot turn a returning installation into a fresh one. Missing prior evidence means unknown history. Deleting local state starts a new observation period.
- Each cohort counts installations first observed using a tool with Stats on one UTC day. The denominator includes installations with unknown earlier history. D1 checks activity and batch keys before incrementing the cohort in the same transaction. Return counts measure activity on that exact day. Rates appear after the whole day passes. Late, missing or fabricated reports can distort rates. Only daily totals without IDs survive for 60 days.
- School and Node architecture tables count tool calls. The school sign-in rate counts finished background attempts, excluding pending and unknown outcomes. The method is an inference from the sign-in screen. See [sign-in internals](sign-in.md#sign-in-and-sign-out-test-map).
- App labels match exact known names. A stateless client may supply none. Install method uses a Docker marker, an npx cache path or a global npm prefix. Other cases stay unknown. HTTP means an explicit shared server. The internal HTTP relay counts as stdio. Daily version share measures calls, so heavy users have more weight.
- A session spans the first tool start through the last finish in one runtime, app family and protocol, ending after five minutes idle. Overlapping chats can combine. A runtime that exits before the timer fires loses that observation. File counters cover [completed disk downloads](downloads.md#where-a-download-may-be-saved).

#### Collector rollout

For an existing database, apply every pending migration in order **before** deploying the new Worker. Then release the client.

- If the database is on 0001, apply 0002 to add the diagnostics table, then 0003 to count historical sign-in waits as pending. If 0002 is already applied, apply 0003.
- For a fresh database, use `telemetry/schema.sql` instead of the upgrade migrations.

An older Worker rejects the separate diagnostics route and can still receive ordinary reports.

```sh
npx wrangler d1 migrations apply DB --remote --config telemetry/production.jsonc
npx wrangler deploy --config telemetry/production.jsonc
```

Check that basic, Stats and anonymous synthetic batches each return 204 locally. Rehearse an upgrade with the previous schema and `d1 migrations apply DB --local --config telemetry/wrangler.jsonc`. Rolling back the Worker leaves the table in place. Keep its daily expiry running or clear those aggregates before rollback. Never backfill installation hashes.

For a local check with Node 22.13+ and Wrangler 4, run these commands from the repository root. Use synthetic reports only.

```sh
npx vitest run tests/telemetry/worker.test.ts
npx wrangler d1 execute DB --local --config telemetry/wrangler.jsonc --file telemetry/schema.sql
npx wrangler dev --local --config telemetry/wrangler.jsonc
```

After sending local test batches, generate a private snapshot in a second terminal:

```sh
npx wrangler d1 execute DB --local --config telemetry/wrangler.jsonc --file telemetry/dashboard.sql --json | node telemetry/dashboard.mjs > telemetry/.wrangler/dashboard.html
```

A local snapshot includes pseudonymous installation histories. Restrict access, regenerate it after cleanup and delete stale copies, because it does not expire.

The collector Worker has no read route. The private dashboard is a second Worker, `brightspace-dashboard` (`telemetry/dashboard.jsonc`). It runs `telemetry/dashboard.sql` against the same database and returns one HTML page at `/`.

- It serves nothing until a request carries a valid Cloudflare Access token for the owner.
- It checks the token's signature, issuer, audience, expiry and email itself, so removing, misconfiguring or widening the Access application leaves the page closed to everyone else.
- `ACCESS_AUD` must hold the application's audience tag, and the `OWNER_EMAIL` secret the one email that may open it. While either is missing, the page answers 403 to everyone.

**Why:** a snapshot file had to be regenerated by hand and could not be opened from a phone (2026-12-15).

Set it up once with an Access application on the Worker's `workers.dev` hostname and a policy that allows only the Cloudflare account owner's email through the account's Cloudflare login. Put the application's audience tag in `ACCESS_AUD` and commit it: it is not a secret, and every deploy replaces the live value with the one in the file. Save the same email as a secret, which deploys keep, and never write it into the repository. Then deploy.

```sh
npx wrangler secret put OWNER_EMAIL --config telemetry/dashboard.jsonc
npx wrangler deploy --config telemetry/dashboard.jsonc
```

**Why:** an Access policy that lets in every member of the account, one of Cloudflare's own choices for a Worker, would have shown the page to all of them (2026-12-29).

Waiting for approval on a phone is a normal step, so the client reports it as pending. Migration 0003 gives clients before 8.3.5 the same reading: it recreates the `daily_counts` and `report_counts` views so an error with reason `mfaPending`, `automaticPending` or `inProgress` counts as pending. A sign-in that timed out unapproved stays an error. To undo it, recreate the two views from an earlier commit of `telemetry/schema.sql`.

The client and collector are not proof of a unique human: reports are self-reported, may be lost on exit and can be fabricated. Production uses `telemetry/production.jsonc`, with Worker logs and preview URLs disabled. The write limit is 600 valid requests per minute per Cloudflare location. To make a local snapshot of production with D1 read access, run the following from the repository root.

```sh
mkdir -p telemetry/.wrangler
npx wrangler d1 execute DB --remote --config telemetry/production.jsonc --command "$(cat telemetry/dashboard.sql)" --json | node telemetry/dashboard.mjs > telemetry/.wrangler/dashboard.html
```

## How a request travels

```
AI app ──stdio──▶ relay (src/runtime-relay.ts)
                    │  one per app window; starts the runtime if none answers
                    ▼
                  shared runtime (src/shared-runtime.ts, src/server.ts)
                    │  one per account + settings + version: one sign-in, one session, one cache
                    ▼
                  tool (src/tools/<name>.ts)
                    ▼
                  API client (src/api/client.ts) ──HTTPS──▶ Brightspace
                    │  on 401 or an expired token
                    ▼
                  AuthRunner (src/auth/auth-runner.ts)
                    │  starts a child process: auth-cli --automatic
                    ▼
                  headless Chromium signs in (src/auth/browser-auth.ts and the school's flow)
```

- **The relay and the runtime are separate processes.** Every chat window starts its own relay, and they all share one runtime, so closing one chat never interrupts another. Details for users: [docs/shared-server.md](../shared-server.md).
- **The relay's POST has no response timeout.** It sends with an undici agent whose `headersTimeout` and `bodyTimeout` are 0 (`patientAgent()` in `src/runtime-relay.ts`). Node's own fetch ends a request after 300 s without response headers or body bytes, and a whole-course download holds one POST open and silent for as long as it runs.
  - The client's `notifications/cancelled` aborts that POST. The app and tool can also impose their own deadlines.
  - While a POST waits, `watchRuntime` asks the runtime for a cheap answer (an authorized GET) every 15 s. Four in a row with no answer within 10 s mean it is frozen, which is known within 55 s because many apps give up on a call after 60 s.
  - A frozen runtime is dropped and a fresh one started. A call with no response headers yet is sent again, so its tool can run twice. A call whose answer had begun ends with an error that says to call again.
  - A refused or broken connection does not count: a runtime that is shutting down refuses new connections and still answers the calls it has.
  - A new chat asks once before it trusts the address in `state.json`, so its first call does not go to a frozen runtime. A frozen runtime that wakes up later removes only its own address when it stops.
  - **Why:** with no timeout, a frozen runtime (a suspended process, a blocked event loop) held every call of every chat until its process was ended (found in review, 2026-12-29; `tests/http/frozen-runtime-relay.test.ts`).
  - **Why:** the relay failed every call past five minutes with `terminated` and no line that said why (found 2026-12-10; reproduced 2026-12-15 by `tests/http/long-request-relay.test.ts`, which shrinks the limit to 400 ms). A cancelled call logs `cancelled by the client` in the relay and `ended before it was answered` in `runtime.log` (`tests/http/stuck-request-relay.test.ts`).
- **The runtime publishes its address with `publishRuntimeAddress`.** The runtime holds the owner lock, so any `state.json` already there is a dead runtime's. It is written to a temp file, the old file is removed (`discardExisting`), and the temp file is renamed into place, retrying EPERM/EBUSY/EACCES. A publish that still fails stops the start with the reason.
  - **Why:** a relay polls `state.json` every 10 ms (`ADDRESS_POLL_MS`), and Windows cannot replace a file while any process has it open. The bare rename threw, the runtime exited, and the relay waited out its 30 s start timeout (Windows CI timeout, 2026-11-19, PR #474).
  - The retries added then (five tries, about 500 ms) were not enough. With several chats polling there was no gap, and a rename over the file still failed the 8.1.6 publish twice (run 49397998745 on 2026-12-14, PR #560) and 12 CI runs from 2026-12-14 to 2026-12-25 (the last is 51715831071), all on Windows.
  - `tests/http/shared-runtime-publish-race.test.ts` reproduces it with six pollers. It failed on Windows with Node 24 before the removal was added.
  - Removing the old file does not wait for the readers, so the rename lands on a name nothing holds. A crash between the two leaves no `state.json`, which a relay reads as no runtime and starts one.
- **A relay that cannot read `state.json` looks again.** `readRuntimeAddress` re-reads a locked or half-parsed file a few times before treating it as unreadable; a missing file is "no runtime yet". **Why:** the same replace race, seen from the reader (PR #474).
- **A closing server drops connections that never carried a request.** `close()` in `src/http-server.ts` keeps track of them and destroys the ones that have sent nothing (`bytesRead === 0`). A request the server has begun to read still gets its answer. One that arrives in the same instant may be cut off instead, and the chat then starts a fresh runtime, as for any lost connection.
  - **Why:** `closeIdleConnections()` leaves these out on Node 22 and 24. `fetch` opens one after a cancelled call and keeps it for 4 s, so a runtime that stopped then took 4 s to do it (measured 2026-12-25: still waiting after 3 s on 22.24.0 and 24.24.0, 1 ms on 26.12.0).
- **A closing server looks for idle connections after each answer, and again when the whole request has arrived.** **Why:** a body that is too large gets its 413 while the rest is still coming in. The connection was not idle yet when the answer was sent, nothing looked again, and closing waited 3 s until `fetch` let go of it (2026-12-28).
- **Nothing signs in at startup.** `lp()` and `le()` in the API client return a path with a `{lp}` or `{le}` placeholder. `get()` and `getRaw()` fill it in on the first request, which is when API versions are discovered and sign-in happens.
- **The runtime discovers API versions in the background as it starts** (`warmUp()`, called from `src/index.ts`), so the first tool call does not wait for them. That request is the public `/d2l/api/versions/`: it reads no token and never signs in, and a failure is only logged because the first request asks again.
  - **The warm-up starts before the tools and the MCP SDK are loaded.** `src/index.ts` imports `src/runtime.ts` (the session, sign-in and API client, nothing else) and calls `warmUp()` first, then loads `src/server.ts`, which pulls in the SDK and every tool. `createRuntime` lives in `src/runtime.ts` and `src/server.ts` re-exports it. The sign-in prompt modules are loaded on the first 401, not at start. `tests/api/runtime-startup.test.ts` fails if `runtime.ts` starts to import the SDK or a tool.
  - **The discovered versions are saved for a day** in `api-versions-<hash of the origin>.json` in the session directory (`src/api/version-cache.ts`), so a start within 24 hours of the last one makes no versions request.
    - **One file per school.** The session directory is shared by every school, and a user with no username has no per-account folder, so the name carries a hash of the origin and two schools cannot overwrite each other.
    - **A slow disk is not waited for.** `findVersions` waits at most 250 ms for the read, then asks Brightspace. The write is not awaited (`versionCacheSettled()` lets a test wait for it).
      - **In tests the cache lives in memory.** The test setup (`tests/setup/memory-version-cache.ts`) swaps it in for every runtime. A test of the real file cache opts back in with `vi.unmock` and awaits `versionCacheSettled()` before it deletes the folder.
      - **Why:** a test that deleted its session folder right after a tool call could delete it while this write landed in it, and the delete failed with ENOTEMPTY (the 6.0.9 publish run on macOS, Node 24, 2026-12-08).
    - **A refusal drops it.** If a request built from saved versions gets a 404, or a 400 or 501 that mentions the version, the client deletes the file and discovers again on the next request. Versions this process discovered itself are not dropped on a 404, which is usually a missing course item, so it happens at most once per start. **Why:** without this a wrong answer would be reused for 24 hours.
    - The file holds the school's origin, the two version strings and the time it was saved.
    - It is used only when the origin matches, both strings look like `1.57`, and the age is between 0 and 24 hours. Anything else (stale, garbled, another school's) is ignored and the network is asked.
    - Writing it is best effort and never fails a start.
    - **Why:** that request is the public one, and its 150 ms of TCP, TLS and round trip was the first thing every start waited on.
- **Warm-up also reads the course list, but only when a valid saved session already exists.** `warmUp({ prefetch })` calls `TokenManager.peekToken()`, which reads the saved session without any side effect.
  - It never mints a token, writes or deletes the session, signs in or opens a browser. A stale, missing or unreadable session answers `null`.
  - With a token it sends one `myenrollments` request and caches it under the enrollments TTL (1 hour). The path and TTL are the ones every course-wide tool uses (`myEnrollmentsPath` in `src/api/enrollments.ts`).
  - With no valid session it does nothing, and sign-in still waits for a tool call.
  - **Once the course list is in, it reads each visible course's grade rows too** (`WarmUpRead.then`, built by `enrollmentsToPrefetch` in `src/api/enrollments.ts`).
    - It is one `myGradeValues` request per course the course filter keeps, cached under the grades TTL (2 minutes) at the path `get_my_grades` uses (`myGradeValuesPath`).
    - For a 13-course account that is 13 requests at startup, behind the same 12-in-flight cap as everything else.
    - **Then it reads each visible course's announcements** (`/news/`, one request per course), cached under the announcements TTL (5 minutes) at the path `get_announcements` and `search_course` use (`courseNewsPath`, shared with `fetchCourseNews`). They are queued after every grade read, so the grade rows still go first; another 13 requests on that account, 26 in all, under the same cap of 12.
    - The quiz lists are not read ahead: they are the short reads, and a first `get_my_grades` sent within 2 minutes of startup finds the long ones done.
    - A course the list does not show on its first page is read normally by the tool.
  - **The grade and announcement reads that follow the course list are background work in the request limiter** (`BackgroundJob` in `src/api/concurrency.ts`). A background request waits behind every foreground one, and is raised to foreground the moment a tool asks for the same path. The cap of 12 in flight is unchanged. **Why:** the 26 speculative reads used to fill the 12 slots, so a quiz list or an announcements read that the caller needed waited behind reads nobody had asked for yet.
  - **It never goes through the sign-in path.** Each prefetch is one `makeRequest` with the token as read, not `get()`, so a 401, a failure or a 429 is dropped and logged and can never reach `onAuthExpired` (`tests/api/warm-up-prefetch.test.ts` fails if warm-up calls `getToken`, the mint or the auth runner). A failed course list read makes none of the grade reads.
  - **A tool that asks for that path while the prefetch is still on its way waits for it** instead of sending a second request (`prefetching` in `src/api/client.ts`); if it came to nothing the tool takes the normal path. Cached answers are judged by their age against the caller's own TTL as before, and a prefetch that finishes after `clearCache()` (sign-out) is not stored.
  - **The first `getToken()` joins the peek,** so the credential store is read once, and the token read (about 15 ms) is done before the first call.
  - **Why:** a first `get_my_courses` waited for the token read and one request (0.12 s), and `get_my_grades` for the same two before its per-course reads could start (measured 2026-12-07, Purdue, 13 courses). With 26 per-course reads at 12 in flight and a grade read taking about 110 ms, the call itself could not finish in under about 0.3 s, so the grade reads are done ahead (0.39 s to 0.15 s, same account).
  - **`get_my_grades` starts every grade read before any quiz list.** The grade route is about twice as slow as the quiz route, and with only 12 requests on the wire the slow ones should go first so the short ones fill the gaps. This matters when nothing was prefetched (the saved session was too old, or the question came more than 2 minutes after startup): about 0.37 s to 0.28 s (median of 3, same account, 2026-12-07). Answers are unchanged.
  - Only a saved token that is still valid benefits. Once it is within 5 minutes of expiring (it lives 1 hour by default), warm-up leaves it alone and the first call still mints a new one (about 0.2 s) before anything else.
  - Minting at startup was left out on purpose: it writes the session, and a dead cookie makes it delete it.
- **One connection pool serves every request to Brightspace** (`src/api/http-agent.ts`, an `undici` `Agent` passed to `fetch`). It keeps an idle connection 2 minutes. It speaks HTTP/1.1, like Node's own fetch; HTTP/2 opened as many connections for a burst and was slower once on Node 22.
  - **Why:** Node's own fetch drops an idle connection after 4 s, so each call after a pause in the chat paid 100 to 115 ms of TCP and TLS first (measured 2026-12-07 on Node 22 and 26 against a Purdue tenant). With the pool a call 5 s to 60 s after the last one opens no new connection.
  - `undici` is pinned to an exact version like the SDK, because the package ships no lockfile and the pool is handed to the `fetch` of whichever Node runs it (22 and 26 tested).
  - **The plain pool is loaded from `undici/lib/dispatcher/agent`, not the package index.** The index loads 110 files (about 100 ms of CPU at start) and the pool needs few of them. The package has no `exports` map and the version is pinned, so the deep path is stable; `tests/api/http-agent.test.ts` fails if the agent starts to pull in the web `fetch` implementation. The proxy path still loads the full package, because the proxy agent needs the dispatcher methods the index installs.
  - **The pool is off until a long-running server turns it on** (`enableBrightspacePool()`, called from `src/index.ts` in the runtime and HTTP modes). `sync`, `doctor` and `setup` run on Node's own fetch. **Why:** the pool's 2-minute idle connection kept those commands alive for 2 minutes after their work finished, because they end by letting the event loop drain (measured 120 s against 4 s on Node's fetch, Node 26, 2026-12-07; found in review of #524).
  - **Behind an environment proxy it is undici's `EnvHttpProxyAgent`,** with the same keep-alive. **Why:** a custom dispatcher replaces the one Node installs for `NODE_USE_ENV_PROXY=1` with a proxy variable, so a bare `Agent` bypassed the proxy and the request failed with `ENOTFOUND` on a network that only reaches Brightspace through it (found in review of #524, Node 26).
- **Sign-in runs in a child process** so a tool call can return within a client's timeout while the sign-in carries on, and so several server processes can share one sign-in. How that works, and every rule it obeys, is in [sign-in.md](sign-in.md).
- **Tokens are re-minted without a browser** from the saved session cookie (`src/auth/token-manager.ts`, `src/auth/token-mint.ts`). A browser is needed only when that session has ended.

## Where things are

Named here are the files you are most likely to need. Every folder is listed; not every file is.

### `src/` top level

| File | What it is |
|------|------------|
| `src/index.ts` | Entry point: routes subcommands, then runs the stdio relay (default), `runtime` or `http` |
| `src/runtime-relay.ts` | Default stdio command: relays each message to the shared runtime, starting one (detached `runtime <dir>`) when none answers |
| `src/shared-runtime.ts` | `runtime`: the one shared runtime per settings and version (owner lock, 0600 state file with port and random token, idle stop) |
| `src/runtime-address.ts` | Reads and writes `state.json`, where a running shared runtime publishes its address |
| `src/runtime.ts` | `createRuntime`: the shared runtime's session, sign-in and API client. Imports no tool and no SDK, so the warm-up can start before they load |
| `src/server.ts` | The McpServer factory that registers every tool and prompt; re-exports `createRuntime` |
| `src/skills.ts` | Reads the bundled `skills/` folder into one catalog, once per runtime |
| `src/http-server.ts` | `http`: stateless Streamable HTTP on 127.0.0.1 with Host/Origin, bearer token and body checks |
| `src/setup.ts` | `setup`: the interactive wizard and `--sign-in`; routes `--prepare` |
| `src/auth-cli.ts` | `auth`: manual sign-in; `auth --logout` ends the saved session; `--automatic` is the background child |
| `src/doctor.ts` | `doctor`: the beginner diagnostic |
| `src/repair.ts` | `repair`: restore and verify Chromium |
| `src/update.ts` | Self-update checker |

### `src/setup/`: install

| File | What it is |
|------|------------|
| `src/setup/args.ts` | `setup`'s flags and modes (wizard, `--prepare`, `--sign-in`) |
| `src/setup/presets.ts` | School presets (`--purdue`, ...) and lookup by URL |
| `src/setup/config.ts` | Saved-settings merge shared by every mode |
| `src/setup/clients.ts` | App discovery, JSON registration and the shared list of clients for the wizard and prepare |
| `src/setup/codex-config.ts` | Reads and edits the Brightspace table in Codex TOML when the CLI is unavailable |
| `src/setup/prepare.ts` | `setup --prepare`: no-prompt install steps for agents, with a JSON result |

### `src/auth/`: sign-in and saved sessions

Read [sign-in.md](sign-in.md) before changing anything here.

| File | What it is |
|------|------------|
| `src/auth/auth-runner.ts` | Runs a sign-in on a 401 or expiry by starting the child process. `cancel()` and `stopAutomaticSignIn()` stop a waiting sign-in (used by `sign_out`); `requestVisibleBrowser()` makes the next child open a window (used by `sign_in`) |
| `src/auth/browser-auth.ts` | The Playwright-driven login |
| `src/auth/sso-flow.ts` | Picks the login flow for the configured host (`createSSOFlow()`) |
| `src/auth/purdue-sso.ts` | The default flow: Shibboleth, CAS and Microsoft Entra forms, including the MFA wait loop |
| `src/auth/duo-mfa.ts` | Duo prompts |
| `src/auth/totp.ts` | Authenticator codes generated locally (RFC 6238) |
| `src/auth/suny-sso.ts`, `cuny-sso.ts`, `mcgill-sso.ts`, `mun-sso.ts`, `javeriana-sso.ts`, `leiden-sso.ts`, `tudelft-sso.ts`, `uu-sso.ts`, `western-sso.ts` | One file per school whose sign-in differs from the default |
| `src/auth/mfa-challenge.ts` | The pending MFA challenge, shared with other processes through the lock directory; the MFA time limits |
| `src/auth/auth-lock.ts` | Sign-in and write locks shared between processes |
| `src/auth/auth-cooldown.ts` | The pause on automatic sign-in after a missed MFA prompt |
| `src/auth/auth-exit-code.ts` | The exit code `auth-cli` ends with for each failure (AuthRunner maps it back to a failure kind) |
| `src/auth/auth-phases.ts` | The sign-in stages the child reports durations for |
| `src/auth/error-cause.ts` | One sanitized `caused by:` line per error cause for the auth log |
| `src/auth/token-manager.ts` | Token refresh and validation; `forgetSession()` drops the in-memory token without touching files (used by `sign_out`) |
| `src/auth/token-mint.ts`, `src/auth/xsrf-fetch.ts` | Minting an access token from the session cookie over plain HTTP |
| `src/auth/session-store.ts` | AES-256-GCM token persistence and v1 migration |
| `src/auth/browser-state-store.ts`, `src/auth/encrypted-store.ts` | Encrypted cookie and browser storage persistence |
| `src/auth/microsoft-session.ts` | The plain summary of what Microsoft remembered (`microsoft-session.json`) |
| `src/auth/credential-store.ts` | Native password and encryption-key storage |
| `src/auth/logout.ts` | `auth --logout`: stops another app's waiting background sign-in, then deletes the saved session files under the sign-in lock (shared with the `sign_out` tool) |
| `src/auth/legacy-state.ts`, `src/auth/legacy-profile.ts` | Migration from older on-disk layouts |

### `src/api/`: talking to Brightspace

| File | What it is |
|------|------------|
| `src/api/client.ts` | HTTP client with lazy version discovery and sign-in. JSON reads and downloads share HTTP status handling. JSON reads have a total timeout and downloads time out only when progress stops. |
| `src/api/version-discovery.ts` | Resolves per-product API versions |
| `src/api/version-cache.ts` | `api-versions-<hash>.json`: the discovered versions kept on disk for 24 hours, checked before use |
| `src/api/paginate.ts` | Bookmark pagination, bounded by a page ceiling |
| `src/api/enrollments.ts` | `readEnrollments` follows every bookmark. The tools and warm-up share the first page, grade and news paths so their cache keys match. `enrollmentFields` keeps course identity and filter fields consistent across these readers |
| `src/api/retry.ts` | Retry with backoff, jitter and Retry-After |
| `src/api/cache.ts` | In-memory response cache |
| `src/api/rate-limiter.ts` | Token-bucket limiter, a wide backstop for long jobs |
| `src/api/http-agent.ts` | The shared `undici` connection pool: long keep-alive |
| `src/api/concurrency.ts` | `ConcurrencyLimiter`: at most N jobs in flight, started in the order asked; `BackgroundJob` work waits behind everything else until a caller needs it |
| `src/api/errors.ts` | API error taxonomy |
| `src/api/types.ts` | D2L response types |

A successful raw HTTP 204 or 205 with no body remains a null-body response even when it names an HTML content type. The HTML login check still runs first. **Why:** rebuilding that response with an empty string is invalid in Fetch and would turn a successful response into a retryable network error. The caller keeps the original status and headers to classify the download.

**How requests are paced.** Every request the client sends takes one token from the bucket (capacity 100, 40 per second) and one of 12 in-flight slots. The bucket refills by elapsed time, so system clock changes do not take away or add tokens. Three rules follow.

- **A tool fans out with plain `Promise.all`.** The client starts at most 12 requests at a time and queues the rest, so a tool needs no pool of its own and must not add one.
- **A 429 pauses every request that has not started** for its `Retry-After` (1 s when it names none, nothing when it is longer than the retry layer waits). The 429 request itself is retried by `src/api/retry.ts`. A request already waiting out a pause looks again when its sleep ends, so a longer pause set meanwhile by another 429 is waited out too.
- **A caller that aborts stops waiting at once,** whether it is queued for a slot or sitting out a pause: it leaves the queue, never takes a slot and sends nothing. **Why:** both waits ignored the abort, so a cancelled call kept waiting for the pause (reproduced 2026-12-07: aborted at 100 ms, still waiting at 1.6 s; found in review of #524).
- **Why:** the bucket alone used to be 20 tokens at 8 per second. It paced the 82 requests of `get_upcoming_due_dates` to 7.9 s although each took about 90 ms, and `get_assignments` to 17.9 s. The cap on requests in flight is what keeps a burst polite. Measured on 2026-12-07, real Purdue account (13 courses), fresh runtime, first question 1.5 s after the server started, median of 5: `get_upcoming_due_dates` 7.9 s to 1.0 s, `get_assignments` 17.9 s to 1.8 s, all 200s.
- **Why 12 and not 8 or 16:** with 8, a fan-out over 13 courses ran in two waves. Raising the cap to 12 cut `get_assignments` from 2.6 s to 1.7 s and `get_course_content` from 0.95 s to 0.62 s (median of 5); 16 was no faster on those two, and on `get_my_grades` and `get_announcements` it differed from 12 by less than the run-to-run spread (about 50 ms). A course list of 12 or fewer runs in one wave at 12.
- **What bounds a first question** after the server starts, from per-request traces on that account:
  - A token read (about 15 ms), then `myenrollments` (about 100 ms, the one request nothing can start before). Warm-up now does both before the first call when the saved token is valid, so a first `get_my_courses` is a cache hit (0.26 s in 5.14.2, 0.115 s in 6.0.0, 0.013 s now).
  - Then every course's reads at once, which end when the slowest of them does (150 to 400 ms; one request took 1.2 s in one run). That is why `get_my_grades` takes about 0.4 s and `get_announcements` about 0.3 s, not pacing.
  - **The floor after that, from a trace of 13 courses (2026-12-07):** the first 12 requests each open a connection (about 130 ms of TLS, all at once) and then wait for Brightspace (about 100 ms). `get_my_grades` sends 26 requests, so it runs in three waves of 12; `get_announcements` sends 13, so the 13th waits one request time for a slot (about 100 ms of its 0.35 s).
  - Going lower means more requests in flight or fewer requests.
  - Fewer requests changes answers: the quiz list is read for every course because a failed list must still say `quizzesUnavailable` (see `fetchQuizzes` in `src/tools/get-my-grades.ts`).
  - Measured with a patched copy, `get_my_grades`, first question 1.5 s after start, medians of 5 runs per variant, one session: 0.54 s as shipped, 0.30 s with 26 in flight, 0.32 s with 12 connections opened in advance, 0.22 s with both. A second set of 8 runs put the shipped build at 0.39 s and 12 connections in advance at 0.34 s, so the spread between sets is as large as the gain from connections alone. The cap of 12 is a politeness choice, so it was left alone.
  - Version discovery and the TLS connection it opens (about 150 ms) start before the tools load, or are skipped when the saved versions are fresh, so they are done before an AI app's first call. A call sent within 100 ms of `initialize` waits out what is left.
  - Opening more connections in advance was measured and dropped: it changed the first question by less than the spread, and slowed `get_my_courses` by 40 to 70 ms when the call came right after `initialize`.
- **What bounds the time to `initialize`** (spawn of the relay to its answer), from the startup log lines of each process, medians of 9 interleaved runs on a busy machine (load about 7), 6.0.7 then this change, in milliseconds:

  | Phase | 6.0.7 | now |
  |-------|-------|-----|
  | relay `main` starts (first Node boot, its own modules) | 91 | 87 |
  | runtime `main` starts (second Node boot, after the relay spawns it) | 181 | 176 |
  | runtime listening, address published | 326 | 292 |
  | relay finds the address | 360 | 297 |
  | `initialize` answered | 386 | 328 |

  - **Two Node boots cost about 180 of the 330 ms.** The relay must start the runtime, because the runtime has to outlive the chat window and be shared (above). Nothing inside the design removes a boot. The rest is loading files: Node compiles each module on every start, and the cost follows the number of files, not the code that runs.
  - **What was cut:** the undici index (110 files, about 100 ms of CPU, now 5 to 40), a formatter built when `src/utils/due-in.ts` loaded (about 15 ms, now built on first use), and the relay's 50 ms wait between looks at `state.json` (now 10 ms, about 20 ms on average). The tools and the SDK now load after the warm-up has started, not before. `node build/index.js` to `initialize`: 371 ms to 307 ms, median of 15 interleaved runs on a quiet machine.
  - **Why it is not halved:** the only way to answer `initialize` in half the time is for the relay to answer it itself and let the runtime catch up. That moves the wait to the next request (`tools/list` or the first tool call), so what a student waits for does not change, and the answer could drift from the runtime's. It was not done.
  - **Tried and dropped:** Node's compile cache (13 to 40 ms of CPU, and a cache folder to manage per Node version); sending a request from the relay while it waits for the runtime to warm the connection (no gain); loading the skills later (15 ms or less); opening connections in advance (above); bundling the build into one file (more risk in the published package than the gain).

### `src/tools/`: what the AI app can call

What each tool takes and returns is in [docs/reference/tools.md](../reference/tools.md).

| File | What it is |
|------|------------|
| `src/tools/index.ts` | Tool registry |
| `src/tools/schemas.ts` | Zod input schemas for every tool |
| `src/tools/get-*.ts`, `src/tools/search-course.ts`, `src/tools/sign-in.ts`, `src/tools/sign-out.ts` | One file per tool |
| `src/tools/read-tools.ts` | Registers read-only handlers with typed input, debug logging and the standard error response |
| `src/tools/course-reads.ts` | Keeps enrollment order and separates successful, pending and failed course reads for assignments, announcements and grades; grades still logs failures as they arrive, even while another course is reading |
| `src/tools/dropbox.ts` | Assignment folder responses, permission errors and submission details for the instructor tools |
| `src/tools/download-folder.ts` | Checks the destination of a single file or calendar export |
| `src/tools/tool-helpers.ts` | Shared helpers, and the text a tool answers with when sign-in is pending or failed |
| `src/tools/mfa-relay.ts` | Sends an MFA challenge to the client as a progress notification while the call is still running |
| `src/tools/mfa-prompt.ts` | When the client can show an elicitation, asks it in the chat to approve the sign-in, instead of sending the user away with "call again" |
| `src/tools/approval-rounds.ts` | Where a 2026-07-28 call parks the sign-in approval it stopped to ask the client about, until the client's retry (bounded, expiring, one use) |
| `src/tools/tasks.ts` | The runtime's store of background tasks, and the 2026-07-28 `tasks/get` and `tasks/cancel` handlers |
| `src/utils/server-request-router.ts` | Hands a client's answer to a question the shared HTTP server asked it back to the call that asked |
| `src/tools/resolve-courses.ts` | Which courses a call covers, and their names |
| `src/tools/download-file.ts` | Binary download and file-type detection; `openContentTopic` is the topic download the course sync reuses |
| `src/tools/download-course-files.ts` | The `download_course_files` tool, a thin wrapper over `src/sync/course-sync.ts` |
| `src/tools/export-due-dates-calendar.ts` | The `export_due_dates_calendar` tool: unfinished deadlines from `readUpcomingItems`, saved as one `.ics` file |
| `src/utils/ics.ts` | The RFC 5545 writer: text escaping, 75-octet line folding, stable UIDs |
| `src/tools/get-whats-new.ts` | The `get_whats_new` tool: one course's file topics, or every active course's, minus what is recorded as saved |
| `src/tools/attachment-reader.ts` | Reads an attached file as text, for assignments and announcements |
| `src/tools/content-availability.ts` | Shared release-window logic (hidden, locked, not yet open, ended) |
| `src/tools/topic-availability.ts` | Explains a `download_file` failure using topic and table-of-contents availability data |
| `src/tools/legacy-wire.ts` | Keeps `tools/list` and the error answers for an unknown tool or a bad argument as clients saw them on SDK v1 (see "The MCP SDK") |

### `src/sync/`: whole-course download

Read [downloads.md](downloads.md) before changing anything here.

| File | What it is |
|------|------------|
| `src/sync/course-sync.ts` | The whole-course download shared by `download_course_files` and `sync`: reads `/content/toc` once, plans folders and files, retries, stops on a lost session |
| `src/sync/saved-topics.ts` | The per-user ledger of topics `download_file` saved, and the reader that joins it with sync manifests |
| `src/sync/manifest.ts` | `.brightspace-sync.json`: what a sync wrote, by course and topic; the only files `replace` may overwrite |
| `src/sync/lock.ts` | `.brightspace-sync.lock`: one sync at a time per destination |
| `src/sync/names.ts` | Cross-platform name sanitising and duplicate numbering |
| `src/sync/cleanup.ts` | Removes `.download-<uuid>.part` files a killed run left behind |
| `src/sync/summary.ts` | The compact plain-text summary of a sync result |
| `src/sync/sync-cli.ts` | `sync` output, exit codes and `--notify`, plus the course flags shared with `schedule` |
| `src/sync/schedule-cli.ts` | `schedule` (macOS): a per-user launchd agent that runs `sync --notify` daily; `--list`, `--remove`. launchctl and the filesystem are injected for tests |
| `src/sync/errors.ts` | `SyncInputError`: a bad argument, as opposed to a failed request |

### `src/utils/`: shared pieces

| File | What it is |
|------|------------|
| `src/utils/config.ts` | Resolved config: saved settings plus environment |
| `src/utils/config-store.ts`, `src/utils/secure-config.ts` | `~/.brightspace-mcp/config.json` reader and writer; saving secrets to the credential store |
| `src/utils/commands.ts` | The canonical command strings shown to users, all pinned to `@latest` |
| `src/utils/sensitive-paths.ts` | Where a download may be saved: the list of refused destinations, enforced by the shared download helpers |
| `src/utils/download-helpers.ts`, `src/utils/download-errors.ts` | Stream-to-disk with validation, and the typed download failures |
| `src/utils/file-validator.ts` | Magic-byte file-type checks |
| `src/utils/course-filter.ts` | Enrolled versus archived courses, and current versus out-of-term |
| `src/utils/course-files.ts` | Course-file path rules shared by `download_file` (`coursePath`) and `get_course_content` (`courseFiles`) |
| `src/utils/deep-links.ts`, `src/utils/session-params.ts` | Links into the Brightspace web UI, with per-session parameters stripped |
| `src/utils/html-converter.ts`, `src/utils/html-attributes.ts` | HTML to Markdown, and quote-aware attribute reading for raw D2L HTML. The converter finds each table's first row once, ignoring nested tables. Weak keys keep the shared converter from retaining finished documents. |
| `src/utils/pdf-extractor.ts`, `src/utils/zip-extract.ts` | Text out of PDFs and Office files |
| `src/utils/transcript/` | Video transcripts: platform detection, Kaltura, YouTube, LTI launch pages, captions |
| `src/utils/simple-syllabus.ts` | Finding a course in a school's public Simple Syllabus library and reading it: parsing the Brightspace code into a course key, matching library documents, and the tagged result `get_syllabus` returns ([how](../reference/tools.md#get_syllabus)) |
| `src/utils/two-factor-shortcuts.ts` | The one "how often do you approve sign-ins" setup question, plus the wording shared by setup, the MFA tip and doctor |
| `src/utils/browser-install.ts`, `scripts/install-browser.cjs` | Chromium check and the missing-browser hint. The bundled Playwright [installer](../reference/cli.md#repair) also runs before TypeScript is built during npm postinstall. |
| `src/utils/saved-session.ts` | Read-only saved sign-in checks shared by doctor and prepare |
| `src/utils/mcp-client-cli.ts` | Registering the server through the Codex and Claude Code CLIs |
| `src/utils/install-sites.ts`, `src/utils/update-checker.ts`, `src/utils/self-update.ts` | Finding stale copies of the package, the new-version notice, and the auth CLI re-running itself on the newest version |
| `src/utils/dev-activity.ts` | The optional content-free activity log ([docs/dev-mode.md](../dev-mode.md)) |
| `src/utils/notify.ts` | macOS notifications through `/usr/bin/osascript`. Text is passed as arguments, never inside the script; it never throws. `notifyApprovalNumber()` fires once per distinct number. `D2L_NOTIFY=0` turns it off |
| `src/utils/logger.ts` | Logging to stderr, with secrets redacted |
| `src/utils/errors.ts`, `src/utils/error-kind.ts` | User-facing error text, and the closed set of failure categories |
| `src/utils/atomic-write.ts`, `src/utils/process-guard.ts`, `src/utils/startup-phase.ts` | Half-written-file protection, crash protection for the server process, timed startup steps |

`src/types/` holds shared TypeScript types.

## The MCP SDK

The server uses the v2 TypeScript SDK: `@modelcontextprotocol/server` for `McpServer`, and `@modelcontextprotocol/node` for the HTTP transport. `@modelcontextprotocol/client` is a dev dependency, for tests only. It replaced `@modelcontextprotocol/sdk` (v1) in 5.5.0.

- **Two eras are served, by what the request itself claims.** `SERVED_PROTOCOL_VERSIONS` in `src/server.ts` lists 2026-07-28 and the five older revisions; `LEGACY_PROTOCOL_VERSIONS` is the five older ones. `tests/http/protocol-versions.test.ts` pins both lists.
  - **Older clients are served exactly as before.** A request that opens with `initialize`, or carries no 2026-07-28 claim, goes through `NodeStreamableHTTPServerTransport` and a server built with `LEGACY_PROTOCOL_VERSIONS`, which never lists 2026-07-28. An `initialize` that asks for 2026-07-28 is answered 2025-11-25. `tests/contract/` (every snapshot from before 5.6.0) must pass unchanged.
  - **A 2026-07-28 client is served by `createMcpHandler`.** Such a client sends no `initialize`: it probes with `server/discover`.
    - Every request carries `_meta` keys (`io.modelcontextprotocol/protocolVersion`, `clientInfo`, `clientCapabilities`) and the `MCP-Protocol-Version` and `Mcp-Method` headers.
    - `src/http-server.ts` hands a request to `toNodeHandler(createMcpHandler(factory, { legacy: "reject" }))` only when two things hold. `claimsModern()` finds one of those keys on a well-formed JSON-RPC request that is not `initialize`. And the SDK's `isLegacyRequest` agrees.
    - `legacy: "reject"` means the handler can never serve an older request by accident.
  - **A header alone is not a claim.** An `initialize`, or a request with only a newer `MCP-Protocol-Version` header, gets the answer it always got (-32000 "Unsupported protocol version" for a request, a normal 2025-11-25 answer for `initialize`). `tests/contract/mcp-errors-headers.test.ts` pins them, from the 5.5.0 code. **Why:** the modern handler words these as -32020 header mismatches, and an older client must not see new error words.
  - **Why the claim is read first:** `isLegacyRequest` classifies a body that is valid JSON but not JSON-RPC as modern, which would give an older client the new revision's error words. A malformed body, a batch and every older client's request therefore never leave the old path (`tests/contract/mcp-errors.test.ts` pins their answers).
  - **Every guard runs before the SDK sees a request:** Host, Origin, bearer token, POST only, content type, the 1 MiB cap (413) and the JSON parse are in `handle()` ahead of both paths, so a 2026-07-28 request gets the same 401, 403, 405, 413 and 415 as any other. The SDK is handed the parsed body.
  - **`subscriptions/listen` is refused with "method not found"** before the SDK sees it. It opens a stream with no end, this server never has a change to announce, and an open stream would hold a closing server open. The discover answer still carries `listChanged` (the SDK sets it when a tool is registered).
  - **The tool listing and answers are the older ones** (`keepLegacyWire` runs on both eras). A 2026-07-28 listing differs only in leaving off `execution` (the revision has no such field), and a result carries `_meta` with the server's identity. `tests/contract/mcp-surface-2026-07-28.test.ts` compares the listing with `tools-list.json`, and each answer with `tools-call.json`.
  - **The sign-in prompt is different on this era:** a question sent to the client mid-call is not available, so the tool answers "input required" and the client retries. See [Sign-in](sign-in.md#approval-prompt-on-2026-07-28-input-required).
  - **Why:** an app that is already installed must not see a new protocol, new tool listing or new error text because the SDK underneath changed, and an app on the new revision must get the same tools (#498, phase 2 step 3).
- **The handler's second argument is `ctx`, not `extra`.** The v1 names map as: `extra._meta.progressToken` is `ctx.mcpReq._meta.progressToken`, `extra.signal` is `ctx.mcpReq.signal`, `extra.sendNotification(n)` is `ctx.mcpReq.notify(n)`, `extra.requestId` is `ctx.mcpReq.id`. Some handlers still take `ctx` as `any`. `tests/sync/download-course-files-tool.test.ts` and `tests/tools/mfa-relay.test.ts` catch stale names in those handlers.
- **`src/tools/legacy-wire.ts` holds the v1 wire differences back.**
  - v2 lists tool schemas as JSON Schema 2020-12 (v1: draft-07), and leaves `execution` off a listed tool (v1: `{ taskSupport: "forbidden" }`).
  - v2 answers an unknown or disabled tool as a protocol error, and a bad argument in other words (v1: an error result reading `MCP error -32602: ...`).
  - v2 drops the `MCP error <code>: ` prefix from errors a handler throws, such as an unknown prompt, and words a bad prompt argument differently (v1 kept both).
  - v2 answers a request whose own shape is invalid as -32602 "Invalid <method> request" (v1: -32603 with the validator's JSON). `tests/contract/mcp-surface.test.ts` and `tests/contract/mcp-errors.test.ts` fail when any of them changes. The error snapshots were generated on the v1 code, never on v2.
  - **Why:** STABILITY.md keeps what an installed client gets. Drop it only as an announced change to the listing.
- **A call with no `arguments` needs nothing.** v2 reads it as `{}`, where v1 before 1.32 rejected it (the old `acceptOmittedArguments`). `tests/tools/omitted-arguments.test.ts` pins that.
- **The HTTP server builds one `McpServer` per POST on both paths.** The older path also builds one transport and wraps it with the elicitation routing in `src/utils/server-request-router.ts` as before; the 2026-07-28 path uses the SDK's per-request transport, and needs no router because it sends no question mid-call.
- **`@modelcontextprotocol/node` brings `hono` and `@hono/node-server` into the HTTP request path.** `NodeStreamableHTTPServerTransport` uses them to turn a Node request into a web request. Both are production dependencies of that package.
- **The SDK versions are pinned exactly** (`docs/internals/releasing.md`), and `src/server.ts` passes `supportedProtocolVersions` itself, so a newer SDK cannot enable 2026-07-28 by default.
- **`src/runtime-relay.ts` imports the SDK for types only.** The relay runs once per chat window and must not load it. It repeats the two `_meta` key names it reads, and `tests/http/protocol-versions.test.ts` checks them against the SDK's constants.
- **The relay passes a 2026-07-28 request through untouched, and adds only what stdio has no place for.**
  - HTTP requires the `MCP-Protocol-Version` and `Mcp-Method` headers on every request, and refuses a request whose headers and body disagree. `tools/call` and `resources/read` also need `Mcp-Name` (the tool or resource), and `tasks/get`, `tasks/update` and `tasks/cancel` need it too (the `taskId`).
  - A stdio client sends none, so the relay writes them from the body (`modernHeaders()`), with the `=?base64?...?=` form for a name that is not plain ASCII. No tool declares an `Mcp-Param-*` argument.
  - It sends the elicitation header from that request's own `_meta`, never from an earlier `initialize`.
  - **Why:** without the headers the runtime answers every 2026-07-28 request from a stdio client with a header-mismatch error (-32020), which is what the first version of this change did.

## Skills

The `skills/` folder at the repository root holds the skills the server serves (SEP-2640, see [Skills](../reference/tools.md#skills) for what they are). It is in `files` in `package.json`, so it ships in the npm package, next to `build/`. Each skill is a folder with a `SKILL.md`, plain Markdown only: no scripts, no binaries.

- **Loaded once per runtime.** `src/index.ts` calls `loadBundledSkills()` (`src/skills.ts`, built on the SDK's `loadSkills`) after `createRuntime` and stores the catalog in `runtime.skills`. The catalog holds names, descriptions, sizes and digests; each file is read from disk when a client asks, and checked against its digest. A folder that is missing or invalid is logged and the server runs with no skills. Only the HTTP and shared-runtime processes load it; the stdio relay never does.
- **Attached per request, on 2026-07-28 only.** `createMcpServer` builds a new `McpServer` for every request, and calls `runtime.skills.attach(server)` only when `options.era === "modern"`.
  - The SDK's `attach` registers the `skill://` resource template and the `skills/list` and `skills/get` handlers.
  - It also adds `resources` and `extensions["io.modelcontextprotocol/skills"]` to the server's capabilities.
  - A server built for the older era never gets that. So an `initialize` answer is what `tests/contract/__snapshots__/initialize-*.json` hold, and `skills/list` and the skill resources are not found there.
- **Why:** an installed older client must not see a new capability, and 2026-07-28 is the revision that clients load skills on (#498, phase 2 step 5).
- **Through the stdio relay,** `skills/list`, `skills/get` and `resources/read` are ordinary requests the relay forwards with the headers it already adds (`Mcp-Method`, and `Mcp-Name` for `resources/read`).
- **Packaging:** `tests/release/npm-pack.test.ts` checks that every skill folder contributes its `SKILL.md` to the actual npm file list.
- **Drift:** `tests/docs/skills.test.ts` checks that every tool, argument and sign-in kind a skill mentions exists. Change a tool or an `AuthFailureKind` and a skill that names it must change in the same PR. `tests/skills/skills-served.test.ts` covers serving.

## Tasks

`download_course_files` answers a 2026-07-28 client that supports Tasks with a task (see [Tasks](../reference/tools.md#tasks) for the wire). The pieces:

- **`TaskStore` (`src/tools/tasks.ts`) lives in the runtime, not in the per-request server.** `src/index.ts` sets `runtime.tasks`, the way it sets `runtime.skills`. The HTTP server builds a new `McpServer` for every request, so state kept on one would be gone by the next `tasks/get`.
  - Ids are 192 random bits, the only thing `tasks/get` checks. At most 32 tasks.
  - **A record whose work is still running is never dropped,** cancelled or not. A new task drops expired results, then the oldest whose work has ended (`done`). With every slot live, `create` returns nothing and the call runs synchronously. **Why:** dropping a cancelled but still running task would let a cancel loop pile up more live syncs than the cap.
  - **A result is kept one hour after the task finished.** `ttlMs` is counted from creation, as the spec says: while working, the time limit plus that hour; once finished, `finishedAt + 1 hour - createdAt`.
  - It is dropped when its hour has passed, checked lazily and by an unref'd timer, so it goes without a poll. A working task is not expired by that: it ends with its own `maxMinutes`.
  - **Watchdog.** Each task gets a timer at its time limit plus 5 minutes. If the work has not ended, the task is aborted and marked `failed` ("stopped: did not finish within N minutes"), it stops counting as working, and its slot can be reused. The work itself is still tracked until it ends, so a shutdown waits for it.
  - **Cancel is cooperative.** `tasks/cancel` aborts the work and answers at once, and the task reads `working` ("Stopping…") until the work has ended, then `cancelled`. **Why:** the sync holds the folder's lock until it ends, and a client that sees `cancelled` expects to start a new run.
  - **Approval numbers.** The stored answer is the tool's text. It holds no credential, but an answer from a session that ended mid-run holds the sign-in approval number, so such a task (`markSensitive`) is dropped after the first read that sees it `completed`, or after 10 minutes.
  - The idle timer sees `active`: tasks working plus finished tasks whose result is still kept, so the runtime stays up for at most an hour after the last task finished.
- **The session is checked before a task is made** (`sessionReady` in `src/tools/download-course-files.ts`: one `users/whoami` read through `apiClient`, inside the request, uncached).
  - An expired session signs in right there, by the call's own route (progress notice, elicitation, or the 5.6.0 "input required" round). Once that finishes, the read works and the task is made at that point, without running the whole download in the request.
  - A token that looks valid but was revoked gets its 401 on that read, and goes the same way.
  - If the read still fails (the sign-in is parked for the client's answer, or failed), the call runs on synchronously and says so as it always did.
  - A session that ends mid-run falls back to the in-task answer below.
- **Era gating.** `createMcpServer` passes the store on, and calls `attachTaskMethods` (the `tasks/get`, `tasks/cancel` and `tasks/update` handlers and the `extensions["io.modelcontextprotocol/tasks"]` capability), only for `era: "modern"` and only when `runtime.tasks` exists. An older client's `initialize` answer is unchanged, and `tasks/get` is not found there. The SDK itself answers -32021 to a 2026-07-28 `tasks/*` request from a client that did not declare the extension.
- **Per request.** `requestAcceptsTasks(ctx)` reads the call's own `_meta` (protocol version key present, extension listed). It never reads a connection or the relay's elicitation header.
- **The background run is outside the request.** `outsideRequest()` (`src/tools/mfa-relay.ts`) clears the approval prompt and the MFA announcer, which belong to the request that has already returned. A parked "input required" approval would never be taken. So a sign-in during a task ends the task with the approval number in its answer.
  - **Why `completed` and not `failed`:** the Tasks spec reserves `failed` for a JSON-RPC error, and says a tool result with `isError: true` is `completed`. The agent reads `isError` and relays the number.
  - **Why not `input_required`:** it needs `tasks/update` and an elicitation that Claude Code shows only in interactive terminal sessions. That is #498 phase 3 step 8, built on this.
- **The runtime stays up for a task.** `startHttpServer` reports requests in progress plus `tasks.active` to the idle timer. `close()` calls `shutdown()`: it refuses new tasks (a call then runs synchronously, and `httpServer.close` waits for it), aborts working ones and waits up to 30 seconds for their syncs to stop cleanly, then logs and goes on.
- **The sync lock is renewed while a task runs.** A run may last two hours, longer than the hour after which `src/sync/lock.ts` calls a lock stale, so the owner rewrites the lock's start time every 5 minutes (an unref'd interval; the file is replaced by rename). **Why not trust a live pid alone:** a pid can be reused by an unrelated process after a crash, and the age rule is what ends such a lock.
- **The relay** adds `Mcp-Name` (the `taskId`) to `tasks/get`, `tasks/update` and `tasks/cancel`; the runtime refuses a 2026-07-28 request whose header and body disagree.
  - The relay also passes a -32021 answer (HTTP 400) on to the client as it is, instead of turning it into "could not reach the runtime" (-32603).
- **Tests:** `tests/tools/tasks-store.test.ts`, `tests/http/tasks-download.test.ts`, `tests/http/tasks-relay.test.ts`, `tests/sync/lock-heartbeat.test.ts`. No Chromium: the sync is a fake, and time is fake timers or a variable.

## The MCP surface snapshot

`tests/contract/mcp-surface.test.ts` connects a real SDK client to `createMcpServer` and commits what it sees under `tests/contract/__snapshots__/`. It protects what an already installed client gets from this server, so a change to the MCP SDK or to a tool cannot alter it unnoticed.

- **What is frozen:**
  - The `initialize` answer for a 2025-11-25 and a 2025-06-18 client.
  - Every tool's name, title, description, schemas and annotations.
  - A handful of `tools/call` answers: a validation error, an unknown tool, a call with no `arguments`, and `sign_in` while signed out.
  - The errors from `tests/contract/mcp-errors.test.ts`: a request with an invalid shape, an unknown method, `resources/*`, a bad `logging/setLevel`, a disabled tool, and invalid JSON-RPC over HTTP. They are v1's real output, except `prompts/list` and `prompts/get`, which are "Method not found" since the prompts were removed in 7.0.0 (through the stdio relay the same refusal arrives wrapped as a relay error).
- **A second pair of snapshots freezes the 2026-07-28 era.** `tests/contract/mcp-surface-2026-07-28.test.ts` connects a pinned 2026-07-28 client to the real HTTP server and writes `discover-2026-07-28.json` and `tools-call-2026-07-28.json`. It never writes or updates the older snapshots: it reads `tools-list.json` and `tools-call.json` and requires the same tools and answer content.
- **A diff means the public surface changed.** Updating it with `npx vitest run -u tests/contract` is a deliberate API change that [STABILITY.md](../../STABILITY.md) governs: additions are fine, a removal or rename is not.
- **Adding a tool changes the snapshot.** Update it in the same PR.
- **Only values that differ per machine are rewritten** (version, Node and OS, paths, time zone). Each is listed at the top of the test file.

## Adding a tool

1. Create `src/tools/<name>.ts`, using an existing tool as a template.
2. Add the input schema to `src/tools/schemas.ts`.
3. Export it from `src/tools/index.ts`.
4. Register it in `src/server.ts`, next to the other `register*` calls.
5. Add it to [docs/reference/tools.md](../reference/tools.md) and to the README's tool list. `tests/docs/doc-coverage.test.ts` fails until both name it.
6. Use `readTools(server).registerTool` for reads that can log their arguments and use the standard error handler. Declare the read-only hint on each tool. The helper checks it at compile time and infers arguments from the schema. Register other tools directly.

Rules a new tool must follow:

- **Build paths with `apiClient.lp()`, `le()` or `leGlobal()` and nothing else.** They return a template carrying a `{lp}` or `{le}` placeholder, which `get()` and `getRaw()` substitute after discovering the versions, so a new tool gets lazy discovery and sign-in without asking for them. **Why:** a hand-written path with a literal version skips discovery and breaks when the school moves to a new version.
- **Mark a read-only tool `readOnlyHint: true`.** **Why:** Claude Code runs unmarked tools one at a time, which holds a whole batch behind a sign-in.
- **Leave `readOnlyHint` off a tool that can write a file** (one with a `downloadPath` argument). **Why:** clients also use the hint to skip permission prompts.
- **Report a failed or pending read as unknown, never as empty.** See "Changing behaviour" in [AGENTS.md](../../AGENTS.md#changing-behaviour).

## Adding a school

1. Add a preset to `SCHOOL_PRESETS` in `src/setup/presets.ts` (`src/setup.ts` re-exports it).
2. Add its `--<flag>` to the school tables in `README.md` and `LLMs.md`. `tests/docs/doc-coverage.test.ts` fails until both name it.
3. Add any quirks to "Per-school notes" in [docs/sign-in.md](../sign-in.md#per-school-notes).
4. If the school's login is not handled by the default flow (SAML, Shibboleth, custom SSO), add a handler in `src/auth/` beside `src/auth/purdue-sso.ts` and register it in `createSSOFlow()` in `src/auth/sso-flow.ts`.

## Testing the new-user flow

To walk the install a new student gets (README, then [LLMs.md](../../LLMs.md): `setup --prepare --json`, `setup --sign-in`, `doctor`), set your own setup aside first. Run these yourself in a plain terminal window. The command refuses to run from CI or an AI agent's shell, so an agent can only tell you the command.

1. Quit every AI app that uses the server, so no shared server or sign-in holds the session.
2. Run `npx -y brightspace-mcp-server@latest fresh-user --dry-run` to see what will be set aside.
3. Run `npx -y brightspace-mcp-server@latest fresh-user` and type `reset`. To keep the app registrations and retest only sign-in, add `--sign-in-only`. The saved authenticator key is never touched, so it stays set up through a retest.
4. Do the install as a new user would.
5. Run `npx -y brightspace-mcp-server@latest fresh-user --restore` and type `restore`. If the retest saved anything in the same place, the line it prints says where the new copy was kept.

A retest does not reset Microsoft's side. Your phone's authenticator enrollment stays, and an approval push that is still pending can hold back a new prompt for up to about 5 minutes. `fresh-user --status` says this too. The flags, guards and files are in [the `fresh-user` reference](../reference/cli.md#fresh-user).
