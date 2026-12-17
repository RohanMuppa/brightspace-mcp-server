# Commands

For anyone who needs the exact behaviour of a command: every command the package has, with its flags, output and exit codes. Each is run as `npx -y brightspace-mcp-server@latest <command>`. Which flags are stable is in [STABILITY.md](../../STABILITY.md).

Always include `@latest`. Without it, `npx` prefers a copy already on `PATH` and can silently run an old global install. The canonical command strings shown to users come from `src/utils/commands.ts`.

| Command | What it does |
|---------|--------------|
| [`setup`](#setup) | Install: save settings, register AI apps, sign in |
| [`auth`](#auth) | Sign in again from a terminal, or sign out with `--logout` |
| [`sync`](#sync) | Download a whole course into a folder |
| [`schedule`](#schedule) | Run `sync` every day (macOS) |
| [`doctor`](#doctor) | Check a setup and say what to fix |
| [`repair`](#repair) | Restore the browser sign-in uses |
| [`fresh-user`](#fresh-user) | For maintainers: set aside this computer's setup to retest the new-user install, then put it back |
| [(no command)](#no-command-the-server) | Run the MCP server. This is what AI apps start |
| [`http`](#http) | Run one shared server yourself, over HTTP |

An unknown command exits with an error that lists the valid ones (`src/index.ts`).

## setup

`src/setup.ts`, flags in `src/setup/args.ts`. Three modes share the one command:

| Mode | Who runs it | What it does |
|------|-------------|--------------|
| `setup` (no mode flag) | a person | The interactive wizard. Asks everything, registers AI apps, then asks "Sign in now?" |
| `setup --prepare` | an AI agent | Everything that needs no person: checks, Chromium download, settings, registering AI apps. No prompts, no password, no sign-in (`src/setup/prepare.ts`) |
| `setup --sign-in` | a person | The last install step: password, how they confirm sign-in, then the sign-in. Uses what `--prepare` saved |

The wizard and `setup --sign-in` show the [usage reporting notice](../sign-in.md#usage-reports) before saving settings if it is still due. Existing installations get a yes/no question only if the app has not already asked. If `--prepare` creates the first settings file, it marks the installation as new and leaves reporting off until interactive setup shows the notice.

When reporting is enabled and no extra choices are saved, setup offers [optional details](../sign-in.md#optional-details). Type `school`, `arch`, `stats`, `diagnostics` or a space-separated combination. Enter or an unrecognized word leaves all extras off. Preparation never answers this question.

The step-by-step install an agent follows, including the `--prepare --json` result, is in [LLMs.md](../../LLMs.md).

**Why three modes:** an install used to be one long interactive wizard that an agent could not run, and a person who gave up at the MFA step ended with no app registered. Splitting it lets the agent do everything first and leaves the person only the sign-in (issue #258).

| Flag | Meaning |
|------|---------|
| `--<school>` | A school preset such as `--purdue`. The list is the school table in the [README](../../README.md#does-my-school-work), from `SCHOOL_PRESETS` in `src/setup/presets.ts`. `--suny` also asks for a campus; `--tudelft` is NetID with no MFA |
| `--url <address>` | The school's Brightspace address, for a school with no preset. Not allowed together with a school flag |
| `--username <name>` | The sign-in username (prepare, sign-in) |
| `--campus <name>` | SUNY campus (prepare, sign-in) |
| `--json` | Print the prepare result as one JSON object on stdout. Only with `--prepare` |
| `--replace` | Replace a `brightspace` entry in an AI app that runs something else |
| `--no-browser-install` | Do not download Chromium during prepare |
| `--help` | Print every flag |

- Both `--url x` and `--url=x` work.
- An unknown flag is an error (exit 2), not ignored, so a mistyped `--prepare` can never fall through to the wizard.
- `--prepare` and `--sign-in` together is an error.
- The wizard and `--sign-in` need terminal input and output. If either is redirected, they exit 2 and print the corresponding `--prepare` command. Cancelling a prompt with Ctrl+C or closing its input exits 130. Settings saved before cancellation remain on disk. If you choose to sign in and that attempt fails, both modes exit 1 and print a retry command. Choosing to sign in later still completes the wizard.

For Antigravity, setup prefers the [current global config](https://antigravity.google/docs/mcp/) at `~/.gemini/config/mcp_config.json` when its directory exists and falls back to `~/.gemini/antigravity/mcp_config.json` for older installations.

For Codex, setup uses the `codex` CLI when available and falls back to `config.toml` in `$CODEX_HOME` (or `~/.codex`) when the directory exists without the CLI on `PATH`. Both paths report a disabled Brightspace entry as `different_left`. Setup keeps it disabled unless you explicitly replace it. `--replace` installs the default command, including when the disabled entry points to a shared server.

The `config.toml` fallback edits only a plain `[mcp_servers.brightspace]` table. If `brightspace` is written another way (dotted keys such as `brightspace.command = "npx"`, or an inline table such as `mcp_servers = { ... }`), setup reports that entry as different and leaves the file alone, and `--replace` fails with a message asking you to rewrite it as a table. A `config.toml` that is a symlink is written through to the file it points at.

## auth

`src/auth-cli.ts`.

| Form | What it does |
|------|--------------|
| `auth` | Sign in now, in the terminal. Takes over a stuck background sign-in, and is not subject to the cooldown after a missed prompt (neither is the [`sign_in` tool](tools.md#sign_in)) |
| `auth --logout` | Delete this computer's saved session so the next call does a full sign-in. Keeps the password, `config.json` and credential-store entries. On a terminal it first asks "Sign out of Brightspace on this computer only, or everywhere?" Without a terminal it asks nothing and signs out on this computer only |
| `auth --logout --this-computer` | The same local sign-out, without the question |
| `auth --logout --everywhere` | The local sign-out, then end the saved session on the school's Brightspace server, and print the Microsoft link for other devices. Keeps the password and authenticator key. Exits 1 if it could not confirm the server side, after still signing out locally |

Giving both `--this-computer` and `--everywhere` prints the usage line and exits 2.

The auth CLI re-runs itself through the pinned `@latest` command when it detects that it is a stale copy (`src/utils/self-update.ts`). `D2L_NO_UPDATE_CHECK` turns that off.

`auth` exits with one code per sign-in failure kind (`src/auth/auth-exit-code.ts`). What each kind means and how to fix it is in [What each sign-in message means](../troubleshooting.md#what-each-sign-in-message-means).

| Exit | Kind |
|------|------|
| 0 | Signed in |
| 1 | `failed`, and any code the server does not recognize |
| 2 | `busy` |
| 3 | `cooldown` |
| 4 | `unsupported` (a chat shows `mfaHeld` instead when Microsoft held every prompt) |
| 5 | `secureStorage` |
| 6 | `transport` |
| 7 | `cooldown`: an MFA approval was not completed |
| 8 | `browserInstall` |
| 9 | `dependencyMissing` |
| 10 | `stuck` |

How sign-in and sign-out work is in [docs/internals/sign-in.md](../internals/sign-in.md).

## sync

`src/sync/sync-cli.ts`.

```
sync --course <id> --dest <dir> [--existing skip|replace|keep_both] [--module <id>] [--dry-run] [--json] [--max-files <n>] [--notify]
```

Downloads a whole course into folders named after its modules, using the saved sign-in. A rerun fetches only what is new.

| Flag | Meaning |
|------|---------|
| `--course <id>` | Course (org unit) id. Required |
| `--dest <dir>` | Folder to save into. Created if it does not exist. Required |
| `--existing <mode>` | `skip` (default), `replace` or `keep_both` |
| `--module <id>` | Only this module and the modules inside it |
| `--dry-run` | List what would be downloaded and download nothing |
| `--json` | Print only the result object on stdout. Progress and the summary go to stderr |
| `--max-files <n>` | Most files to download in one run (default 300) |
| `--notify` | macOS notification when new files arrive or the sign-in has expired; says it could not check (never "0 new files") when a run failed or left files unchecked; quiet when nothing changed |
| `--help` | Print the flags |

| Exit | Meaning |
|------|---------|
| 0 | Everything was done |
| 1 | Something failed or was not attempted. A sign-in lost partway counts |
| 2 | Usage error. An unknown module, a refused destination, or a sync already running into the same folder all count |
| 130 | Stopped by Ctrl-C or SIGTERM, with no partial file left behind |

The CLI has no time limit; the `download_course_files` tool does. The rules for where files may be saved and what `replace` may overwrite are in [docs/internals/downloads.md](../internals/downloads.md).

## schedule

`src/sync/schedule-cli.ts`. macOS only. Other platforms print "not supported yet" and exit 2.

```
schedule --course <id> --dest <dir> --at HH:MM [--existing skip|replace|keep_both]
schedule --list
schedule --remove --course <id>
```

- Creates a per-user launchd agent that runs `sync --course … --dest … --notify` once a day at `--at`.
- Writes `~/Library/LaunchAgents/com.brightspace-mcp-server.sync.<course>.plist`, with a daily `StartCalendarInterval`. It uses absolute node and entry-script paths, not `npx`.
- Stdout and stderr go to `<session root>/logs/sync-<course>.log`.
- It checks `--dest` with the sync's destination rule before writing anything.
- It loads the agent with `launchctl bootstrap gui/<uid>`, falling back to `load`, and replaces an existing schedule for that course.
- The course id must be a positive integer. Values are XML-escaped. The plist is written atomically, mode 0600.
- `--list` lists the schedules this tool created. `--remove --course <id>` stops one and deletes its plist.
- Only files named `com.brightspace-mcp-server.sync.<id>.plist` are ever read, replaced or removed, and only when the file's own `Label` matches. A plist that is not ours is left alone and the command exits 1.
- `--remove` and a replacement first stop the loaded agent and check with `launchctl print` that it is gone. If launchd still has it, nothing is changed and the command exits 1 and prints `launchctl bootout gui/<uid>/<label>`.
- If `launchctl` cannot load a new schedule, the plist just written is removed again and the command exits 1.
- Only non-secret `D2L_*` settings are copied into the plist. `D2L_SESSION_COOKIE` and `D2L_ACCESS_TOKEN` are not, so a scheduled run cannot use them: it uses the saved sign-in, and if there is none you get a "sign-in needed" notification.

## doctor

`src/doctor.ts`. Diagnoses a broken setup. It checks, in order: Node version, Chromium, saved config, credential store, Brightspace reachability, saved sign-in, one real course-list call, and the installed version.

- Each check prints one ✓ or ✗ line with one plain-English next step.
- One more line reports the 2FA shortcuts (remember this device, saved authenticator key). It is informational and never changes the exit code.
- `--json` prints `{checks: [{id, ok, line}], allOk, notes}` instead.

## repair

`src/repair.ts`. Restores and verifies this installation's Chromium: a full browser executable plus a real headless launch. It signs in to nothing and changes no AI app's config. For a global install, run `brightspace-mcp-server repair`.

Progress goes to stderr. Stdout contains the result message, or `{ok, message}` with `--json`. Exit codes are 0 for a verified browser, 1 for a failed repair and 2 for invalid arguments.

The installer checks for download activity after two minutes without output. If an archive is growing or Playwright has moved on to the next download, it waits another two minutes and checks again. A timeout stops the installer and its worker. The result includes the reason and the command to retry this installation.

**Why:** Playwright can print progress only every 10% of the download. On a slow connection that interval alone can exceed two minutes ([#547](https://github.com/RohanMuppa/brightspace-mcp-server/issues/547)).

## fresh-user

`src/fresh-user/`. For maintainers and contributors. It sets aside what a new user would not have, so you can run the install from [LLMs.md](../../LLMs.md) again, then puts it all back. It is not an MCP tool, and no AI app or agent should run it. How to use it for a retest is in [Testing the new-user flow](../internals/architecture.md#testing-the-new-user-flow).

```
fresh-user [--sign-in-only] [--keep-keychain] [--dry-run] [--yes-i-am-human]
fresh-user --restore [--dry-run] [--yes-i-am-human]
fresh-user --status
```

- **Reset** (no mode flag) sets aside:
  - the `brightspace` entry, and only that entry, in each app `setup` registers. Claude Desktop, Cursor and Antigravity files are edited by key and written atomically. Codex and Claude Code (user and local scope) are changed through their own `codex mcp` and `claude mcp` commands. `.claude.json` is only read, never written.
  - `~/.brightspace-mcp/config.json`. `saved-topics.json` stays.
  - the whole session root: `D2L_SESSION_DIR`, else `sessionDir` in `config.json`, else `~/.d2l-session`. That includes the saved session, the MFA cooldown, a held approval prompt and the sign-in lock.
  - the credential-store entries: the saved password and each session encryption key. They are copied to the service `brightspace-mcp-server.fresh-user`, read back, and only then deleted from `brightspace-mcp-server`. No secret is printed, logged, written to a file or passed on a command line.
- It does not sign out anywhere. `auth --logout` is a different command.
- An entry it cannot put back exactly is left registered, with a line that says why: a Codex entry with `env`, `cwd`, headers, tool lists, timeouts or `enabled = false`, and a Claude Code entry whose `env` or `headers` hold a value instead of a `${VAR}` reference. A config file that is not valid JSON is left untouched.
- The saved authenticator key is never touched, in any mode. A retest keeps it, so you don't enroll an authenticator again.
- `--sign-in-only` keeps the app entries and sets aside only `config.json`, the session root and the credential-store entries. `--keep-keychain` leaves the credential store alone.
- `--restore` puts back each item exactly as it was, at the same scope.
  - When the retest created something in the same place, the original goes back and the new one is kept: files, folders and app entries in `~/.brightspace-mcp/fresh-user-<time>.bak/`, credentials under the service `brightspace-mcp-server.fresh-user-bak`. A line says what was kept and where.
  - Anything new that does not collide stays where it is.
  - The snapshot is deleted only after every item is back. Running `--restore` again finishes an interrupted restore. With nothing set aside it prints `Nothing to restore.`
- The snapshot is `~/.brightspace-mcp/fresh-user-snapshot/` (0700). Its `manifest.json` is rewritten after every step and holds no secret values. A second reset is refused until `--restore` has run.
- `--status` lists what is set aside and since when, and says what a retest does not cover. `--dry-run` prints the plan and changes nothing.
- **Guards.** Reset and restore run only for a person at a terminal. They exit 2 and change nothing when `CI` is set, when an AI agent's shell variable is set (the list is `AGENT_ENV_VARS` in `src/fresh-user/guards.ts`; `CLAUDECODE` is also set in some IDE terminals, so use a plain terminal window), when stdin or stdout is not a terminal, or when the typed word is not `reset` (or `restore`). `--yes-i-am-human` skips only the typed word. `--help`, `--status` and `--dry-run` always run.
- Reset and restore also exit 2 while a shared server or a sign-in uses the session root. Quit the AI apps (the shared server stops after 10 minutes idle) and run it again.
- Every line it prints starts with `Brightspace MCP: `. Exit codes: 0 done, 1 something could not be moved (run `--restore` to put back the rest), 2 refused or a usage error.

## No command: the server

`npx -y brightspace-mcp-server@latest` is what an AI app's MCP config runs. On Windows the config is `cmd /c npx -y brightspace-mcp-server@latest`.

- It is a stdio relay (`src/runtime-relay.ts`). The first message starts, or reuses, one detached shared runtime per account, settings and package version.
- The runtime lives under `<session dir>/shared-runtime/<hash>/`, with `state.json` and `runtime.log`.
- Every client sharing those settings shares its sign-in, session and cache. Concurrent starts converge on one runtime.
- It stops after `D2L_RUNTIME_IDLE_SECONDS` (default 600) with no request in progress. The next request starts it again.
- Sign-in progress lines go to `runtime.log`. Each call's MFA challenge still reaches the client that made the call.

## http

`src/http-server.ts`. Opt-in: one shared Streamable HTTP server at `http://127.0.0.1:18765/mcp` for every client on the computer, instead of the automatic shared runtime.

- Needs `D2L_HTTP_TOKEN`. Takes `--port` (or `D2L_HTTP_PORT`).
- Listens on 127.0.0.1 unless `D2L_HTTP_HOST` names another IP address. It accepts a request only when its Host header is 127.0.0.1 or localhost on that port, or an entry in `D2L_HTTP_ALLOWED_HOSTS`. The [Docker image](../docker.md) runs this command, listening on 0.0.0.0 inside the container.
- With `D2L_HTTP_PUBLIC_URL` set, it also serves OAuth 2.1 for apps that cannot send a fixed header: metadata under `/.well-known/`, and `/oauth/register`, `/oauth/authorize`, `/oauth/token` and `/oauth/revoke`. An app registers itself, the owner approves it once by typing `D2L_HTTP_TOKEN` on the approval page, and the app then uses its own access token at `/mcp`. `D2L_HTTP_TOKEN` keeps working there too.
- The person starts it and keeps it running. Clients connect by URL and never start it. A second copy on a taken port exits with an error.
- Ctrl+C lets calls in progress finish.

Setup steps are in [docs/shared-server.md](../shared-server.md).

## Internal entry points

Two entry points are internal and not for people to run. Both are routed in `src/index.ts`.

- `auth --automatic`: the background sign-in the server starts (`src/auth/auth-runner.ts`).
- `runtime <dir>`: the automatic shared runtime (`src/runtime-relay.ts` starts it, `src/shared-runtime.ts` runs it).

## Development scripts

| Script | What it does |
|--------|--------------|
| `npm run build` | Compile TypeScript to `build/` |
| `npm run dev` | Compile in watch mode |
| `npm run test` | Run Vitest in watch mode |
| `npm run test:run` | Run Vitest once. This is what CI runs |
