# Settings and saved files

For anyone who needs the exact meaning of a setting or a saved file: every setting the server reads, and every file it keeps on disk. The handful a student is likely to change are in the README's ["Settings you might want"](../../README.md#settings-you-might-want). Which of these are stable is in [STABILITY.md](../../STABILITY.md).

## How a setting is resolved

- Every setting is optional.
- `setup` writes the usual ones to `~/.brightspace-mcp/config.json`.
- An environment value overrides the saved one: environment, then `config.json`, then the default. This is resolved in `src/utils/config.ts`.
- A `.env` file in the working directory is loaded too. `.env.example` lists every setting with a one-line description.
- Boolean settings accept `true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off`. Anything else is ignored with a `[config]` warning, and the next source wins.
- Set them in the AI app's MCP `env` block, or in the shell that starts the server.

## Environment variables

`tests/release/env-docs.test.ts` fails when `src/` reads a `D2L_*` variable that these tables do not name.

### Account and sign-in

| Variable | Default | What it does |
|----------|---------|--------------|
| `D2L_BASE_URL` | `https://purdue.brightspace.com` | The school's Brightspace URL. Must be HTTPS with no embedded credentials; only the origin is kept |
| `D2L_USERNAME` | from `config.json` | Sign-in username. Also selects the account's session directory (`accounts/<account-hash>/`) |
| `D2L_PASSWORD` | none | Sign-in password. Copied into the OS credential store for the account on startup, never to a file. Ignored when passwordless sign-in is on |
| `D2L_CAMPUS` | from `config.json` | Campus on a shared multi-campus instance (SUNY). `setup --suny` asks for it |
| `D2L_HEADLESS` | `true` | `false` shows the browser during sign-in, for MFA methods that need a click. Automatic recovery stays headless unless this is set explicitly |
| `D2L_REMEMBER_MFA` | `false` | Tick Microsoft Entra's "Don't ask again" box ([how](../sign-in.md#fewer-2fa-prompts), [internals](../internals/sign-in.md#remember-this-device)) |
| `D2L_PASSWORDLESS` | `false` | Microsoft Entra passwordless phone approval; no password is read or saved ([how](../sign-in.md#passwordless-sign-in), [internals](../internals/sign-in.md#passwordless-shelved)) |
| `D2L_TOTP_SECRET` | none | Authenticator setup key or `otpauth://` link for Entra code challenges. For CI and containers only; weaker than the keychain entry `setup` saves |
| `D2L_DUO_PASSCODE` | unset | Any non-empty value makes Duo type a Duo Mobile passcode instead of waiting for a push |
| `D2L_ACCESS_TOKEN` | none | Pre-issued Bearer token; skips the browser ([how](../sign-in.md#no-browser-paste-a-session-cookie-or-token), [internals](../internals/sign-in.md#browser-free-sign-in)) |
| `D2L_SESSION_COOKIE` | none | Pasted `d2lSessionVal`/`d2lSecureSessionVal` cookies; skips the browser ([how](../sign-in.md#no-browser-paste-a-session-cookie-or-token), [internals](../internals/sign-in.md#browser-free-sign-in)) |
| `D2L_SESSION_DIR` | `~/.d2l-session` | Root of the per-account session directories. `~` is expanded |
| `D2L_TOKEN_TTL` | `3600` | Seconds an access token is used before it is re-minted. Must be a whole positive number; anything else is ignored with a warning |

### Courses

| Variable | Default | What it does |
|----------|---------|--------------|
| `D2L_INCLUDE_COURSES` | all | Comma-separated course (org unit) ids to keep. Applies to multi-course tools; an explicit `courseId` argument bypasses it |
| `D2L_EXCLUDE_COURSES` | none | Comma-separated course ids to hide |
| `D2L_ACTIVE_ONLY` | `true` | Hide inactive enrollments and courses D2L reports as closed (`CanAccess: false`) |
| `D2L_CURRENT_ONLY` | `false` | Keep only courses whose `Access.StartDate`–`Access.EndDate` window contains now, like Brightspace's "Current Courses" widget. Courses with neither date are dropped |

### Downloads

| Variable | Default | What it does |
|----------|---------|--------------|
| `D2L_DOWNLOAD_ROOTS` | none | Extra folders downloads may use, as a `path.delimiter`-separated list (`:` on macOS and Linux, `;` on Windows). For a server or container that saves outside the home folder (`/data`, `/srv/courses`) |

More on `D2L_DOWNLOAD_ROOTS`:

- Each entry is realpath'd. A destination inside one is allowed even where the built-in refusals would say no, including a hidden or `~/Library` folder inside home.
- It is read from the server's own environment, which a tool argument cannot set.
- A relative entry, a device path, a drive root, the home folder itself, or a folder that holds the home folder is ignored with a `[config]` warning.
- The refusal text names this setting (`src/utils/sensitive-paths.ts`). The refusals themselves are in [docs/internals/downloads.md](../internals/downloads.md).

### Server

| Variable | Default | What it does |
|----------|---------|--------------|
| `D2L_NO_UPDATE_CHECK` | unset | Any non-empty value turns off the npm new-version notice and the auth CLI's self-update re-exec |
| `D2L_NOTIFY` | on (macOS) | `0`, `false`, `no` or `off` turns off system notifications: the sign-in approval number and `sync --notify`. Other platforms do nothing |
| `D2L_ANONYMOUS_TELEMETRY` | [Setup choice](cli.md#setup) | `false` disables [usage reports](../sign-in.md#usage-reports). Setting `true` does not override a saved no. |
| `DO_NOT_TRACK` | unset | `1` disables usage reports even when `D2L_ANONYMOUS_TELEMETRY=true` |
| `D2L_DEV_MODE` | unset | Exactly `true` writes a local, content-free activity log ([docs/dev-mode.md](../dev-mode.md)) |
| `D2L_RUNTIME_IDLE_SECONDS` | `600` | Default command only: seconds the shared runtime waits with no request in progress before stopping |
| `D2L_HTTP_TOKEN` | none | `http` only, and required there: the bearer token every request to the shared server must carry. At least 32 characters; never logged ([docs/shared-server.md](../shared-server.md)) |
| `D2L_HTTP_PORT` | `18765` | `http` only: the port it listens on. `--port` overrides it |
| `D2L_HTTP_HOST` | `127.0.0.1` | `http` only: the IP address it listens on. The [Docker image](../docker.md) sets `0.0.0.0`, because a container's port can be published only from its own network interface. Anything other than an IP address stops startup with an error. Requests must still name 127.0.0.1, localhost or a `D2L_HTTP_ALLOWED_HOSTS` entry in their Host header |
| `D2L_HTTP_ALLOWED_HOSTS` | none | `http` only: comma-separated Host header values to accept besides 127.0.0.1 and localhost on the server's port, such as `mcp.example.com` behind a reverse proxy. A name with no port matches only a request with no port in its Host. Web pages from `https://` or `http://` on those names are accepted as Origin too. A malformed entry stops startup with an error |
| `D2L_HTTP_PUBLIC_URL` | none | `http` only: the `https://` address apps reach the server at through a reverse proxy, such as `https://mcp.example.com`, with no path. Setting it turns on [OAuth sign-in for cloud connectors](../docker.md#phone-web-and-cloud-apps-https) and accepts that name in the Host header. Approved apps are kept in `~/.brightspace-mcp/http-oauth.json` |

### Docker image only

The [Docker image](../docker.md)'s entrypoint reads these before the server starts. The server itself never reads them.

| Variable | Default | What it does |
|----------|---------|--------------|
| `KEYRING_PASSWORD_FILE` | `/run/secrets/keyring_password` | File holding the password that unlocks the container's keyring, where the saved password, authenticator key and session encryption key live. Required (or `KEYRING_PASSWORD`) |
| `KEYRING_PASSWORD` | none | The keyring password itself, when there is no file. Removed from the environment before the server starts |
| `HTTP_TOKEN_FILE` | `/run/secrets/http_token` | File the `D2L_HTTP_TOKEN` value is read from when that variable is not set |

The image also sets `HOME=/data`, so `~/.brightspace-mcp/`, `~/.d2l-session/` and the keyring (`~/.local/share/keyrings/`) are all on the `/data` volume.

Notification text never holds a password, cookie, token or code. It holds only the text it needs (`src/utils/notify.ts`): a 1 to 3 digit approval number; or a file count with `Course <id>` or the course's name (text the instructor wrote, cut short, and left out when it reads like a sign-in prompt) and the name of the destination folder. Notifications go only to macOS; nothing is sent over the network.

If no notification ever appears, see [No notification appears](../troubleshooting.md#startup-browser-and-password-store-problems).

## Files on disk

| Path | Contents | Permissions |
|------|----------|-------------|
| `~/Library/LaunchAgents/com.brightspace-mcp-server.sync.<course id>.plist` | macOS only: a daily sync made by `schedule`. Holds the course id, destination folder, time, node and script paths, and the non-secret `D2L_*` settings in effect when it was made. Never a password, cookie or token | 0600 |
| `<session root>/logs/sync-<course id>.log` | Output of that scheduled sync: file names and results, no credentials | folder 0700 |
| `~/.brightspace-mcp/config.json` | School URL, username, and public settings | 0600 |
| `~/.brightspace-mcp/telemetry-id` | Random installation ID shared across accounts. Basic reporting creates it at the first batch. Stats can create it at setup or first tool use. Deleting it with the server stopped resets the ID | 0600 |
| `~/.brightspace-mcp/telemetry-history.json` | Stats only. A hash binds the local first observed tool day and optional fresh setup day to the installation. These dates survive upgrades and inactivity. A reset ID ignores the old dates | 0600 |
| `~/.brightspace-mcp/telemetry-history.json.lock` | Temporary lock directory while the server records first use | 0700 |
| `~/.brightspace-mcp/saved-topics.json` | Which content topics `download_file` saved to disk, with the absolute path, size, save time and file identity when available. The ledger remembers the folders a course sync wrote into. No file contents and no credentials. It also holds topics the student marked saved. Delete it to forget them; see [downloads.md](../internals/downloads.md#what-is-already-saved) | 0600 |
| `~/.brightspace-mcp/saved-topics.json.lock` | Held for milliseconds while the ledger is rewritten, so two servers do not drop each other's entries. A leftover from a crash is taken over after 30 seconds or when its process is gone | 0600 |
| `~/.brightspace-mcp/saved-topics.json.corrupt-<time>` | A ledger that was damaged, moved aside. While one exists, `get_whats_new` reports that earlier saves are unknown. Delete it once you have checked what is saved | 0600 |
| `~/.d2l-session/accounts/<account-hash>/session.json` | Encrypted access token, session cookies, and XSRF token (AES-256-GCM) | 0600 |
| `~/.d2l-session/accounts/<account-hash>/storage-state.encrypted.json` | Encrypted cookies and browser storage | 0600 |
| `~/.d2l-session/accounts/<account-hash>/microsoft-session.json` | A plain summary of what Microsoft remembered. No cookie values | 0600 |
| `<session dir>/api-versions-<school hash>.json` | The API versions your school's Brightspace reported, kept 24 hours so the server need not ask again at each start. One file per school, so schools sharing a session folder never overwrite each other. Public information, no credentials. Deleted by the server if Brightspace refuses a request made with it; delete it yourself to force a fresh look | 0600 |
| `<session dir>/shared-runtime/<hash>/` | The shared runtime's `state.json` (port and random token) and `runtime.log` | 0600 |
| Native operating-system credential store | Password, authenticator key if one was saved, and a random encryption key | OS access controls |

- **`config.json` keys:** `baseUrl`, `username`, `campus`, `sessionDir`, `tokenTtl`, `headless`, `rememberMfa`, `passwordless`, `includeCourses`, `excludeCourses`, `activeOnly`, `currentOnly`, `telemetryInstallation`, `telemetryNotice`, `telemetryConsent`, `telemetryExtras`, `telemetrySetupPending`. A password or authenticator key is never written there; saving one throws.
- **Installation type.** Setup saves `telemetryInstallation` locally as `new` when creating the first settings file or `existing` when updating older settings. It keeps that label across school changes. Only Stats shares that label, using `unknown` if missing or invalid. It does not date the installation.
- **Usage reports.** Change `telemetryConsent` to `true` or `false` and restart the app to change your answer. Without an answer, only a new installation with `telemetryNotice: 2` can send reports. Existing installations record notice 2 when the question starts, so an interrupted prompt leaves reports off without asking again.
- **Optional reporting.** `telemetryExtras` holds four independent booleans. For example, `"telemetryExtras": {"school": true, "arch": false, "stats": false, "diagnostics": false}` shares only the school in addition to basic reports. Only literal `true` enables a choice.
  Older settings without `diagnostics` keep it off, even with Stats. For a new installation, setup saves `school` and `diagnostics` as `true` unless you type `none`. Without `telemetryExtras`, all are off. All require basic reporting. [Stats links activity to tool history](../sign-in.md#optional-details). To withdraw a choice, set it to `false` and restart the server. Changing schools in setup clears these choices.
- **Fresh setup.** `telemetrySetupPending` marks newly prepared settings until the first interactive save. It records no activity or date and never leaves this computer.
- **Account hash:** `<account-hash>` is `sha256([origin, username])`, so saved state is bound to one school and one username. With no username configured, state sits directly under the session directory.
- **Environment password:** an environment password is input for the native store. The server does not rewrite the user's `.env` or AI app configuration.
- **Legacy state:** unnamed state from older versions stays in the session root and is not replayed for a newly configured account. On upgrade, v1 secrets migrate only after verified secure writes. Retired v1 browser data may remain recoverable in the Trash.
- **A broken `config.json` does not stop the server.** If it is corrupt or unreadable (bad permissions, a truncated write, hand-edited garbage), `loadConfig()` logs a `[config] WARN` naming the file and the failure, then continues as if there were no `config.json`, so environment variables still configure the server.

What signing out deletes and keeps is in [docs/internals/sign-in.md](../internals/sign-in.md).
