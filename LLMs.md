# Install the Brightspace MCP server for someone

You are an AI agent installing `brightspace-mcp-server` so a person's AI app can read their Brightspace courses. You run steps 1 and 3. The person runs step 2.

Not installing? A student's questions start at [README.md](README.md), and changing this repository starts at [AGENTS.md](AGENTS.md). Exact behaviour: the reference for [tools](docs/reference/tools.md), [commands](docs/reference/cli.md) and [settings](docs/reference/settings.md).

Installing on a server, for phone apps? Follow [docs/docker.md](docs/docker.md) instead.

## Before you start

Run `node --version`. If Node is missing or below v22, tell the person to install the LTS from https://nodejs.org/ and stop.

Run `npm view brightspace-mcp-server@latest version gitHead --json` once. If the person requested an exact version for the setup commands, query that version instead. Save both fields. Require an exact version and a 40-character hexadecimal commit hash.

Read `https://raw.githubusercontent.com/RohanMuppa/brightspace-mcp-server/<gitHead>/LLMs.md` using that hash. Resolve its relative links at the same commit. If the lookup or guide fails, stop and report the failure.

Use the saved version in place of `latest` for prepare, sign-in, and doctor, including retries. Keep the released guide's arguments even if its examples say `@latest`. New automatic app registrations still use `@latest`. Keep any existing version pin and follow the person's requested pin for manual registration.

Ask which school the person attends and which username they use to sign in. They enter their password themselves in step 2. Use the matching guide's school list and setup steps.

| School | Flag |
|--------|------|
| Purdue | `--purdue` |
| SUNY | `--suny` |
| Western University | `--western` |
| TU Delft | `--tudelft` |
| CUNY | `--cuny` |
| Leiden University | `--leiden` |
| McGill University | `--mcgill` |
| Memorial University of Newfoundland | `--mun` |
| Javeriana Cali | `--javeriana` |
| Ngee Ann Polytechnic | `--ngeeann` |
| Utrecht University | `--utrecht` |
| Any other school | `--url <their Brightspace address>`. Ask them for the address |

## Step 1: prepare (you run this, and it asks nothing)

```bash
npx -y brightspace-mcp-server@latest setup <school flag> --prepare --username <their username> --json
```

- For a Purdue student who signs in as `jdoe`, that is `setup --purdue --prepare --username jdoe --json`.
- For SUNY, most campuses want the full sign-in address as the username, such as `abc123@sunypoly.edu`. Add `--campus "<campus>"` only if the person gave you the name the way SUNY's sign-in page lists it, such as `SUNY Poly`. Otherwise leave it out, and step 2 asks them.
- Allow time for the first Chromium download. [Browser repair](docs/reference/cli.md#repair) can continue even when the percentage stays the same for several minutes.

What it does, all without a prompt:

- checks Node, the password store, Chromium (downloading it when missing, unless `--no-browser-install`), and that the school is reachable;
- saves the public settings to `~/.brightspace-mcp/config.json`, with no password. It saves only once the school is reachable, so a mistyped `--url` cannot replace a working setup, and it leaves alone a config that still holds an older version's password;
- registers the server in every AI app it finds: Claude Desktop, Cursor and Antigravity by editing their config files, and Codex and Claude Code through their own CLIs, at user scope.

Running it again changes nothing that is already right.

Stdout is one JSON object. Progress lines go to stderr. Read `state`:

| `state` | Exit | What to do |
|---------|------|------------|
| `ready_for_sign_in` | 0 | Go to step 2 |
| `signed_in` | 0 | A saved sign-in already works. Skip to step 3 |
| `needs_input` | 1 | No school was given. Add the flag or `--url` and run it again |
| `blocked` | 1 | Fix each entry in `steps` whose `ok` is false (its `line` says how), then run it again |

The other fields:

- `steps[]`: `{id, ok, blocking, line}`.
- `apps[]`: one `outcome` per app: `added`, `current`, `shared_http`, `replaced`, `different_left` or `failed`.
- `restart[]`: the apps that must be restarted to load the server.
- `next`: `{command, needsHuman, instructions}`.

Two outcomes to leave as they are:

- `different_left`: the app already has a `brightspace` entry that runs something else. It was left alone. Tell the person, and pass `--replace` only if they want it changed.
- `shared_http` (carries a `url`): the app connects to a shared local server at `http://127.0.0.1:<port>/mcp`. That is a deliberate setup ([docs/shared-server.md](docs/shared-server.md)), so it is reported as set up and kept, auth settings included. Do not pass `--replace` unless the person asks to go back to one copy per chat.

For another app, check its current docs and register `npx -y brightspace-mcp-server@latest` yourself. On Windows, prepend `cmd /c`.

## Step 2: sign in (the person runs this)

Give the person `next.command` from step 1 with the saved version in place of `latest`. The returned command looks like this:

```bash
npx -y brightspace-mcp-server@latest setup <school flag> --sign-in
```

It uses what step 1 saved and asks only what needs them:

- their username or SUNY campus, if you did not pass them;
- their password, or whether to keep one already saved;
- how they confirm sign-in:
  - 1: a phone app, either an approval or a code typed in the terminal. Chromium stays hidden. This is the answer for anyone who approves sign-ins in an app such as Microsoft Authenticator or Duo.
  - 2: another way, such as a text message. This saves `headless: false`, and the sign-in page opens for them to finish. Automatic sign-ins later stay hidden either way;
- how often to approve.
- Let the person choose [usage reports and optional details](docs/sign-in.md#usage-reports). Enter keeps the default: school and diagnostics on a new installation, otherwise none. Never choose for them.

Then it signs in and prints `Setup complete!`. If sign-in does not finish, it exits 1 and prints the same command to run again. Running it again is always safe.

It needs a terminal. Without one it exits 2 instead of waiting for typing. So never run it in your own background shell. Hand it over like this:

- **Run it where the person can type.** That means a visible terminal they control: a terminal tab or panel your app shows them, or one they open themselves (Terminal on macOS, PowerShell on Windows).
- **Say exactly where it is and what to do first.** Name the place the way they see it ("the terminal panel on the right, titled *brightspace setup*"), and link it if your app supports that. Tell them to click inside it before typing, because keystrokes go to the chat box until they do. Tell them to press Enter after each answer.
- **Warn them about the password prompt.** Only asterisks appear as they type, and they still press Enter. Then it asks how they confirm sign-in. If it shows an approval number, tell them to use only the latest one.
- **Do not take "done" on faith.** Read the terminal yourself if you can. If you cannot see it, ask them to paste its last few lines. It is finished only when it prints `Setup complete!`. If it is still on a prompt, tell the person which question it is waiting on and where to answer it. Do not just ask again whether they are done. Do not offer a one-click "I'm done" reply: a beginner will click it before they have typed anything.
- **If typing in your panel does not work,** give them the one command to paste into their own terminal app, and say how to open that app.

## Step 3: verify (you run this)

```bash
npx -y brightspace-mcp-server@latest doctor --json
```

`allOk: true` means the setup, the saved sign-in and one real course-list request all worked. Each failed check's `line` names its fix.

Then tell the person to fully quit and reopen the apps in `restart`, and to ask a question such as "What's due this week?".

The install is done when both are true: `doctor` reports `allOk: true`, and the restarted app answers that question with their real courses (it calls `get_my_courses`).

## After the install

- From here on there is nothing to log in to first. Asking a question signs in when needed, and the answer says so if their phone needs to approve a number. Relay that text, then call the tool again right away.
- If something is wrong later, run `npx -y brightspace-mcp-server@latest doctor` and see [docs/troubleshooting.md](docs/troubleshooting.md).
