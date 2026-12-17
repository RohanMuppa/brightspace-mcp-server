# Stability

For anyone building on this server, and for anyone opening a PR: what an outside integration may rely on, and what counts as a breaking change. What each tool, command and setting does is in [docs/reference/](docs/reference/tools.md).

The rule across all of it: **additive only**. New tools, new optional parameters and new response fields are fine. Renaming an existing tool, removing or renaming a field a caller already gets back, or changing the shape of existing output is not. The rule for contributors is "Changing behaviour" in [AGENTS.md](AGENTS.md#changing-behaviour). Anything that does change is recorded in [CHANGELOG.md](CHANGELOG.md).

## Version numbers

A new major version does not by itself mean something broke. 6.0.0 removed or renamed no tool, field, flag, setting or file; it was numbered 6 at the maintainer's request, and speeds up the tools without changing their answers (see [CHANGELOG.md](CHANGELOG.md)). A change that can break a caller is still marked **Changed behaviour** there.

7.0.0 is a major version because it removes something on purpose, at the maintainer's instruction. It removes the four MCP prompts (`weekly_briefing`, `grade_audit`, `study_planner`, `course_summary`) that 5.8.0 deprecated, as this page then promised: a prompt would go only in a major version. The server no longer declares a `prompts` capability, and `prompts/list` and `prompts/get` fail as any unknown method does. The skills `weekly-briefing`, `grade-check`, `study-plan` and `course-summary` replace them, but only a client on 2026-07-28 is served skills. No tool, tool field, flag, setting or file changed.

8.0.0 is a major version because it removes a tool name on purpose, at the maintainer's instruction. `get_unsaved_course_files` is now `get_whats_new`, with no alias, so a call to the old name fails as any unknown tool does. Its arguments and every field of its answer are unchanged, and `mark_course_files_saved` keeps its name. The rule on this page still holds for every other tool: a name does not go except in a major version, and the [CHANGELOG](CHANGELOG.md) says so. 8.0.0 also adds `export_due_dates_calendar`.

## Tools

Every tool name in [docs/reference/tools.md](docs/reference/tools.md) is stable, as is every field its response carries today (defined in `src/tools/` and `src/tools/schemas.ts`). A field can be added. It is never removed, renamed, or repurposed to mean something else.

A field that names a state, such as `get_syllabus`'s `simpleSyllabus.status` or `matchConfidence`, can gain new values. Treat a value you do not know as "not read", never as "there is none".

## Protocol revisions

The server speaks MCP 2026-07-28 as well as 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 and 2024-10-07. A client that opens with `initialize` is served exactly as before: the same five revisions, tool listing, answers and error texts. A client on 2026-07-28 gets the same tools, with the same names, titles, descriptions, schemas and answer content. What that revision itself changes is not this server's: no `execution` field on a listed tool, a `_meta` on each result, and no `subscriptions/listen` (answered "method not found": the tool list never changes while the server runs).

## Tasks

On MCP 2026-07-28, a client that lists the `io.modelcontextprotocol/tasks` extension in a call's `_meta` may get `download_course_files` back as a task. That is the only tool that does, and no other client sees a change. The final `result` of the task is the same answer the synchronous call gives. The task's `statusMessage` wording, the poll interval and how long a finished task is kept (one hour at present) may change in any release.

## Skills

The skill names `sign-in-help`, `download-course`, `weekly-briefing`, `grade-check`, `study-plan` and `course-summary` are stable: they are not renamed or removed, and a new skill is additive. The text inside a skill may change in any release, because it follows the tools and sign-in messages it describes. Skills are served only to clients on 2026-07-28.

## Sign-in prompt

A client that declared the MCP `elicitation` capability (form mode) may be shown a prompt for a sign-in approval. The prompt has no fields and never asks for a credential. A client that declines, errors, or did not declare it gets the number in the tool answer, as before. The answer text and the number are never removed in favour of the prompt. A client on 2026-07-28 is asked through that revision's "input required" answer instead of a question sent mid-call: the same text, the same empty form, and the same fallback to the number.

## Runtime

Node.js 22 or newer (`engines` in `package.json`). 5.0.0 dropped Node 20, because file-type 22 requires Node 22. CI tests Node 22 and 24 on macOS, Ubuntu and Windows.

## Commands

The full description of each command is in [docs/reference/cli.md](docs/reference/cli.md). These parts are stable:

- **`setup`**
  - Every school flag (from `SCHOOL_PRESETS` in `src/setup/presets.ts`; the list is the README's school table). New presets may be added. An existing flag's school and behaviour will not change.
  - `--prepare`, `--sign-in`, `--url`, `--username`, `--campus`, `--json`, `--replace` and `--no-browser-install`.
  - `--prepare --json` prints `{state, school?, steps, apps, restart, next}`. Its `state` values and those fields follow the additive-only rule.
  - Since 4.0.0, an unknown flag is an error (exit 2) instead of being ignored. The wizard and `--sign-in` exit 2 when stdin is not a terminal, instead of waiting for typing.
- **`auth`**: manual sign-in, with no required flags. `auth --logout` deletes this computer's saved session. `--this-computer` and `--everywhere` (since 5.11.0) choose how far it signs out without asking. `--automatic` is internal and not a user flag.
- **`sync`**: `--course`, `--dest`, `--existing`, `--module`, `--dry-run`, `--json`, `--max-files`, `--notify` (since 5.3.0), and exit codes 0, 1, 2 and 130.
- **`schedule`** (since 5.3.0, macOS only): `--course`, `--dest`, `--at HH:MM`, `--existing`, `--list`, `--remove`, and exit codes 0, 1 and 2.
- **`doctor`**: `--json` prints `{checks: [{id, ok, line}], allOk, notes}`. Check ids may be added (4.0.0 added `browser`).
- **`repair`**: `--json`.
- **`http`**: since 4.1.0, one shared MCP server over Streamable HTTP on `127.0.0.1` (`/mcp`), default port 18765 (`--port` or `D2L_HTTP_PORT`). Requires `D2L_HTTP_TOKEN` (at least 32 characters) as a bearer token on every request. Since 8.4.0, `D2L_HTTP_HOST` and `D2L_HTTP_ALLOWED_HOSTS` change where it listens and which Host names it accepts; the default stays 127.0.0.1 only. Since 8.4.0, `D2L_HTTP_PUBLIC_URL` turns on OAuth sign-in for cloud connectors at the paths listed in [docs/reference/cli.md](docs/reference/cli.md#http); without it none of those paths is served.
- **No command**: runs the MCP server over stdio. This stays the default.
- **`docker/setup.sh`** (since 8.4.0): the school flags, `--url`, `--username`, `--timezone`, `--domain`, `--no-sign-in`, `--no-start`, `--show-token`, `--new-token` and `--disconnect-apps`. It never replaces an existing secret except the token with `--new-token`, and prints the token only to a terminal.

## Settings

Every environment variable in [docs/reference/settings.md](docs/reference/settings.md) is stable in name and meaning. All are optional, and an environment value always overrides `config.json`.

## Files on disk

- `~/Library/LaunchAgents/com.brightspace-mcp-server.sync.<course id>.plist` (0600, macOS, since 5.3.0): a daily sync that `schedule` created. Only plists with that name and Label are ever read or removed. Its log is `<session root>/logs/sync-<course id>.log` (the folder is 0700). The plist never holds a password, cookie or token.
- `~/.brightspace-mcp/config.json` (0600), with the keys listed in [Settings: files on disk](docs/reference/settings.md#files-on-disk). No plaintext password; the password lives in the OS credential store.
- `~/.d2l-session/accounts/<account-hash>/session.json` and `storage-state.encrypted.json` (AES-256-GCM, 0600). `<account-hash>` is `sha256([origin, username])`. Used only when a username is configured; otherwise state sits directly under `~/.d2l-session/`.
- `.brightspace-sync.json` in a synced course folder: the manifest a sync keeps, keyed by course id and topic id. Since 5.2.21 it may also hold an `extras` key (assignment and announcement files and `feedback.md`, by course id); an older server that rewrites the manifest drops it, which is safe. With those options on, the extras go in the top-level folders `Assignments` and `Announcements` of the destination, or the first free name (`Assignments (2)`, ...), which also avoids anything already in the destination with that name. Existing Content is never moved: a module that would share an extras folder's name is saved under the next free name. The chosen folder is recorded in the manifest.
- `secrets/http_token` and `secrets/keyring_password` next to `compose.yaml`, and the `brightspace-data` volume mounted at `/data`, for the Docker image (since 8.4.0). `~/.brightspace-mcp/http-oauth.json` (0600, since 8.4.0): the apps approved over OAuth and SHA-256 hashes of their tokens.
- `~/.brightspace-mcp/saved-topics.json` (0600): the topics `download_file` saved to disk, by school, course and topic id, plus the folders a course sync wrote into. Written by the server (`download_file`, `mark_course_files_saved`); read by `get_whats_new`. An entry may carry `marked: true`, and a marked entry may have no `path`, so `path` is optional. An older server (5.2.15 or 5.2.16) that rewrites the ledger drops path-less marks and strips `marked` from pathed ones. A network or device path in an entry is dropped when the ledger is loaded. A `version` other than 1 is read as unreadable, never rewritten. A damaged one is moved to `saved-topics.json.corrupt-<time>`.

These paths, and the key and field names in them, are load-bearing for anything that reads this server's state directly. Adding a key is fine. Removing or repurposing one is a breaking change.
