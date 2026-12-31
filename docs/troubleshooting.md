# Troubleshooting

For a student whose Brightspace server is not working, or who wants to know what a sign-in message means. Run `npx -y brightspace-mcp-server@latest doctor` first. It checks the whole setup and names the fix for each problem it finds. How sign-in works day to day is in [Signing in](sign-in.md).

## Common problems

**Where to find logs:** MCP clients log the server's stderr themselves. On **macOS**, Claude Desktop writes to `~/Library/Logs/Claude/mcp*.log` (one file per server, plus `mcp.log` for the client itself). On **Windows**, it's `%APPDATA%\Claude\logs`, or `%LOCALAPPDATA%\Claude-Data\<package>\logs` for newer Microsoft Store installs, which keep their data (including `claude_desktop_config.json`) there instead. Other clients vary. Check their own logs or output panel for the `brightspace-mcp-server` process.

**Works in a terminal but not in the client:** the client launches the server as its own subprocess, which doesn't inherit your shell's environment. Common causes: the native credential store is locked (a GUI app started before you unlocked your keyring or logged into macOS won't get a Keychain prompt the way a terminal does), `HOME` or `PATH` differ for GUI-launched processes versus your shell, or `npx` resolves a different cached version than the one on your `PATH`. To check, run the exact registered command (`npx -y brightspace-mcp-server@latest`, or `cmd /c npx -y brightspace-mcp-server@latest` on Windows) from a fresh terminal with no extra environment set, and compare.

**A whole-course download seems stuck:** cancel it in your app. A large course can take a long time, and your app and the download can each have their own time limit. When the app sends a cancellation for an active download, the relay stops waiting and tells the server to stop the download. Files already saved are kept. The app's server log and `runtime.log` (see [the shared server](shared-server.md)) record which call was cancelled and how long it ran. If your app runs the download in the background, only `runtime.log` gets a line, `Background task cancellation requested by the client`. Other chats can still use the server.

**Every call fails with `Transport closed`:** that client's own server process has stopped (each client launches its own, so another client can keep working). The server's log says why: the client closed the connection, or the server exited with an error code. Restart or reconnect the Brightspace server in that client's MCP settings, or restart the client. A stray internal error is logged and no longer stops the server.

**Using the [shared server](shared-server.md) and every chat fails at once:** the `http` server is not running (clients never start it), or the chat's `D2L_HTTP_TOKEN` doesn't match the server's (it answers `401`). Look at the terminal running `http`: start it again if it stopped, and check that both see the same token. A `403` means the request came from a web page or through a host name other than `127.0.0.1` or `localhost`, which the server refuses on purpose.

**"Could not save the file" with a full, locked or read-only folder:** the server could not write to the folder you chose, so nothing was saved. The message says which: the disk or its storage limit is full, the folder is locked or not writable, it is on a read-only drive, or another program is using it. Free up space, close the other program or choose another folder, such as `~/Documents/Brightspace`, then ask again.

**Which version am I running:** ask the assistant "which version of the Brightspace server am I running?" It answers from `get_server_info`, which also reports the config and session paths, the school URL, who you are signed in as, and what Microsoft remembered, without contacting Brightspace or revealing secrets. Every field is in [the tool reference](reference/tools.md#get_server_info). On a source checkout, the version comes from the local `build/` output, so it reflects your latest `npm run build`, not what's on npm.

**`npx` fails with `EPERM` on macOS:** run it from your home folder. macOS blocks `npx` from Documents, Desktop, or Downloads without Files and Folders permission. Grant access in System Settings → Privacy & Security → Files and Folders, or run it elsewhere.

**Stuck on MFA:** a missed approval pauses automatic sign-in for 5 minutes. `npx -y brightspace-mcp-server@latest auth` retries immediately, takes over a stuck sign-in, or asks for a code. See [what each sign-in message means](#what-each-sign-in-message-means) below.

**Running from a source checkout or fork:** when a newer release is published, the server tells a source checkout to `git pull` and `npm run build` rather than to install the npm package. For a fork you maintain, set `D2L_NO_UPDATE_CHECK=1` in the server's environment to turn off upstream update notices.

**Using a client the wizard doesn't configure:** search your client's docs for how to add an MCP server. The command to register is `npx -y brightspace-mcp-server@latest` (on **Windows**, `cmd /c npx -y brightspace-mcp-server@latest`). You still need to run `npx -y brightspace-mcp-server@latest setup` first to save your credentials. For Gemini CLI: `gemini extensions install https://github.com/RohanMuppa/brightspace-mcp-server`, which also adds the six skills. For Codex Desktop and CLI: `codex mcp add brightspace -- npx -y brightspace-mcp-server@latest` (they share one user configuration; restart the desktop app or start a new CLI session). For Claude Code: `claude mcp add --scope user brightspace -- npx -y brightspace-mcp-server@latest`. Claude Desktop uses a separate configuration, which the setup wizard can update automatically.

## What each sign-in message means

When a sign-in can't finish in the chat, the assistant gets one of the kinds below, with a text that tells it what to do next. `mfaPending` also carries the number to enter. A terminal `auth` run prints the same failure as a message and exits with a code. The code for each kind is in [Commands: auth](reference/cli.md#auth).

### `mfaPending`

**When:** the sign-in is waiting for you to approve it. The answer shows a number to type into Microsoft Authenticator, or says to approve on your phone (Duo, or a tenant that shows no number).

**What is happening:** the sign-in has sent the prompt and waits up to 5 minutes for it. If the number expires or you deny it, the sign-in asks Microsoft for a new number by itself (see [When a number expires](sign-in.md#when-a-number-expires)).

**What to do:** approve on your phone. The assistant shows you the number and calls again straight away. Each call waits up to 45 seconds and returns when the sign-in completes. An answer that says another call (possibly in another chat) has the full instructions still starts with the number. The line "to be asked less often" appears only when both 2FA shortcuts are off (see [Fewer 2FA prompts](sign-in.md#fewer-2fa-prompts)).

### `mfaHeld`

**When:** Microsoft shows **"We're having trouble verifying your account"** instead of a number. The answer says Microsoft is holding a new prompt and to try again in a minute.

**What is happening:** an earlier prompt for your account is still open. Microsoft refuses a new one until that prompt expires, up to 5 minutes after it was sent. The sign-in asks again every minute, so the hold ends with the first new number. Details are in [When Microsoft holds a prompt](sign-in.md#when-microsoft-holds-a-prompt).

**What to do:** nothing is waiting for approval yet. Ask again, or let the assistant call again. Each call waits up to 45 seconds for the new number. If a prompt you didn't start shows on your phone, deny it. Cancelling the sign-in doesn't make Microsoft send one sooner.

### `automaticPending`

**When:** the sign-in is entering a verification code itself, from an authenticator key saved with `setup` option 3 (or `D2L_TOTP_SECRET`). It shows about 15 seconds into the sign-in.

**What is happening:** no phone approval is being requested, so there is nothing for you to approve.

**What to do:** nothing. A retry joins the same sign-in while it is running.

For an unattended grade check, retry that grade call now at most once, alone. If still pending, keep grades already read, report unread courses and pause; do not start a new `sign_in` automatically. If the retry returns requested data without pending, use it. Follow a different status if returned.

Grade responses show the local sign-in's elapsed time at observation when known, not the age of a relayed owner's attempt or a completion deadline. Each auth call has a 55-second budget, with polling windows up to 45 seconds.

### `inProgress`

**When:** a call has waited 55 seconds and the sign-in is still starting, before any prompt. The browser is opening, or the school's login pages are loading. A retry that joins a sign-in from another process can get this too.

**What is happening:** no prompt has been sent yet. Calling again picks up the same sign-in and doesn't start a second one.

**What to do:** nothing yet. The assistant calls again right away.

### `cancelled`

**When:** the sign-in you were waiting on was stopped. `sign_out` cancelled it, its process was killed from outside, or the process that owned it closed.

**What is happening:** its prompt or number no longer works. Microsoft keeps that prompt open for up to 5 minutes and sends the account no other until then, so a new number can take that long.

**What to do:** ask again to start a new sign-in. Approve the new number when an answer carries one.

### `cooldown`

**When:** automatic sign-in is paused because an MFA prompt went unanswered. Exit codes 3 and 7 both mean this.

**What is happening:** a 5-minute pause is saved in `auth-status.json` in the session folder. Until it ends, tool calls that only read your courses send no prompt and get this answer. When it ends, the next call starts a new sign-in and sends a new prompt. A missed prompt starts the pause whichever way the sign-in was started, including a terminal `auth` run (see [the Ctrl-C known issue](#stopping-auth-with-ctrl-c-known-issue)).

**What to do:** have your phone ready and ask your AI app to sign in to Brightspace. It calls `sign_in`, which sends a new prompt despite the pause. You can also wait out the 5 minutes, or run `npx -y brightspace-mcp-server@latest auth` from your home folder. `auth` doesn't check the pause either, and it shows the number to enter. Versions before 8.3.5 refuse `sign_in` during the pause, so use `auth` there.

### `timeout`

**When:** the background sign-in was stopped because nobody approved its prompt in time, or it ran past its overall limit (about 18 minutes).

If sign-in timed out while downloading Chromium, run [`repair`](reference/cli.md#repair) separately and let it finish before trying again. The sign-in time limit does not apply to that command.

**What is happening:** the prompt it sent no longer works. When the stop comes because nobody was waiting on the sign-in, no cooldown is recorded, so the next call starts a fresh sign-in.

**What to do:** don't open a window to retry, because a window doesn't skip the prompt. Ask again to start a new sign-in, or run `auth` in a terminal from your home folder to finish it with the number visible.

### `busy`

**When:** exit code 2. Another process is already signing in for this account, and this call can't join it. This is usually a terminal `auth` run.

**What is happening:** only one sign-in runs per account at a time. The lock is in the session folder. Nothing new was started.

**What to do:** let that sign-in finish, then try again. To take that attempt over now, run `auth` in a terminal from your home folder.

### `unsupported`

**When:** exit code 4. The login page asks for something a headless sign-in can't supply from the chat, usually a code from an authenticator app when no key is saved, or a step this sign-in flow doesn't know. It also covers a sign-in that ended before reaching a supported MFA step, such as one interrupted before its prompt.

**What is happening:** the sign-in can't finish without you. A failed automatic-code sign-in also shows up here, and it starts the same 5-minute cooldown as a missed prompt.

**What to do:** run `auth` in a terminal from your home folder and sign in there. If Duo shows a longer approval number than the chat can relay, the terminal displays it for you to enter on your phone. If your app generates a code instead, type that code at the terminal prompt. If your school asks for something this server doesn't support, [open an issue](https://github.com/RohanMuppa/brightspace-mcp-server/issues).

### `secureStorage`

**When:** exit code 5. The operating system's credential store is locked or unavailable, so the saved password can't be read.

**What is happening:** the sign-in stops before it types the password. The saved session is not changed.

**What to do:** unlock your keychain or keyring (on a Mac, log in or unlock Keychain Access). Then run `npx -y brightspace-mcp-server@latest auth` again (or `setup` if that still fails). On a Mac, choose **Always Allow** when Keychain asks.

### `transport`

**When:** exit code 6. Brightspace or Microsoft could not be reached: a network failure, or a server error or rate limit while getting the API token.

**What is happening:** this is not a bad password or a missed prompt. The saved session is kept.

**What to do:** ask again. The assistant calls `sign_in` once more without a window, because a window doesn't help. If it fails again, check your connection and try again in a few minutes.

### `stuck`

**When:** exit code 10. The school's sign-in page did not settle on a login step the server knows, even though Brightspace could be reached.

**What is happening:** the saved session is kept. If the sign-in had not yet sent a prompt, the server retries it once by itself. If a prompt had been sent, it doesn't retry, so you don't get a second prompt.

**What to do:** ask again. No window is needed.

### `failed`

**When:** exit code 1, any exit code the server doesn't recognize, or the sign-in process couldn't start at all.

**What is happening:** the sign-in failed for a reason that has no more specific kind. The full reason goes to the log.

**What to do:** run `auth` in a terminal from your home folder. It prints the cause, as "caused by" lines under the failure. If the saved school or username is wrong, run `npx -y brightspace-mcp-server@latest setup`.

### `browserInstall`

**When:** exit code 8. Chromium is missing and could not be restored.

**What to do:** run the `repair` command the message prints. `npx -y brightspace-mcp-server@latest repair` does the same. Repair signs in to nothing.

### `dependencyMissing`

**When:** exit code 9. Playwright's package code is missing from this install.

**What to do:** run the npm command the message prints to restore the declared dependencies, then the `repair` command after it. `doctor` shows the same steps.

### Other answers from `sign_in` and `sign_out`

These aren't failure kinds, but they show up in the same place:

- **"Already signed in…, nothing was changed"**: the saved session is still valid. Ask your question.
- **"Nothing to do… authenticates with a credential from its configuration (`D2L_ACCESS_TOKEN` or `D2L_SESSION_COOKIE`)"**: the server can't start a sign-in when a pasted token or cookie is in use. Paste a fresh value (see [No browser? Paste a session cookie or token](sign-in.md#no-browser-paste-a-session-cookie-or-token)).
- **"This server cannot start a sign-in itself"**: run `auth` in a terminal instead.
- **"No password is saved… nothing to type"**: no password is saved, so a sign-in with no window can only time out. Ask for a window, or run `setup` to save a password.
- **"A browser window is opening…"**: finish the sign-in in that window, including any 2FA, and then tell the assistant.
- **`sign_out`: "Not signed out: a sign-in that sign_out can't cancel is in progress"**: a sign-in started in a terminal is still running. Finish or close it, then ask again.
- **"Could not confirm that Brightspace ended this session on your school's server"**: you signed out everywhere, and this computer is signed out, but Brightspace did not show that the session ended on its server. It may keep working until it times out. To end it sooner, sign in to Brightspace in a browser and sign out there. [Signing out early](sign-in.md#signing-out-early) explains the two choices.

Where each message comes from in the code is in [Sign-in internals](internals/sign-in.md#failure-kinds-and-exit-codes).

## Stopping `auth` with Ctrl-C (known issue)

Tracked in [issue #428](https://github.com/RohanMuppa/brightspace-mcp-server/issues/428). Until it is fixed, this is what happens:

- If you press Ctrl-C while `auth` is waiting for approval, the run ends with "MFA approval failed or timed out" (exit code 7). That is not what happened: you stopped it.
- That message records the 5-minute automatic cooldown. Background sign-ins from your AI app then pause for 5 minutes, and say so. Asking it to sign in still works.
- Running `auth` again works right away. The explicit run skips the cooldown check, so you don't have to wait the 5 minutes to retry it yourself.
- Ctrl-C before the approval step gives "Automatic sign-in stopped before a supported MFA challenge completed" (exit code 4), and records no cooldown.

## Logs and bug reports

**Where output goes.** The server writes only to stderr. There is no log file by default. Where that stderr ends up depends on what started the process:

- An AI app that starts the server keeps its stderr in its own log (see [Where to find logs](#common-problems)).
- The shared background server writes its stderr to `runtime.log` under `<session dir>/shared-runtime/<hash>/`. See [the shared server](shared-server.md).
- `auth`, `setup`, `doctor`, `repair` and `sync` print to your terminal.
- The dev activity log is written only when `D2L_DEV_MODE=true`. What it records and leaves out is in [Dev activity log](dev-mode.md).

The log redacts tokens, cookies and passwords before printing, but the text it prints can still include school URLs and error messages.

**What to put in a bug report:**

1. **The version.** Ask your assistant which version of the Brightspace server it is running. It answers from `get_server_info` (`version`).
2. **The `auth` output,** if the problem is sign-in: everything the terminal printed, from the `=== Brightspace Authentication v… ===` line to the end. Check it for anything you don't want public before you post it.
3. **The dev activity log,** from a run where the problem happened, with `D2L_DEV_MODE=true` set and the server restarted first.

Then [open an issue](https://github.com/RohanMuppa/brightspace-mcp-server/issues) and paste these in.

## Startup, browser and password-store problems

**No notification appears (macOS):** notifications are sent through `osascript`, and macOS drops them quietly when Script Editor is not allowed to notify, even though the command succeeds. Open System Settings > Notifications > Script Editor and turn on Allow Notifications. Also check that no Focus mode is on. `D2L_NOTIFY=0` turns them off on purpose.

**The app says the server timed out while starting:** open the app's MCP server log. Each startup step prints a timestamped `Startup: ...` line before it begins and `done in N ms` when it ends, and a step still running after 10 seconds prints `Startup: still ...` once. The last such line names the step it was stuck in, often the saved-password lookup in your password store. These lines never include your username, password or cookies.

**Browser removed during disk cleanup:** sign-in restores a missing Chromium download once and retries automatically. It uses the installed Playwright dependency's browser revision and keeps your saved credentials, MFA enrollment and sessions. A [browser repair](reference/cli.md#repair) can take several minutes on a slow connection. Let it finish. Restarting can discard the partial download. An offline or failed repair returns an installation error instead of asking you to reset credentials.

**Repair the browser without signing in:** run `npx -y brightspace-mcp-server@latest repair` (or `brightspace-mcp-server repair` for a global install; add `--json` for automation). It verifies the full browser and a real headless launch, and does not register clients, change school settings or start sign-in. Browser downloads are disposable. Files inside an installed package's `node_modules` are dependency code: if they were deleted, `doctor` prints an npm command that restores the package's declared dependencies. Browser repair never runs npm or upgrades packages on its own.
