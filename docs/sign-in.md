# Signing in

For a student who wants to know how signing in works. There's no login step: asking a question signs you in. This page covers what happens when a session lapses, how MFA is handled, the per-school details, and how to run without a browser. When a sign-in message needs fixing, see [Troubleshooting](troubleshooting.md#what-each-sign-in-message-means). How it works inside the code is in [Sign-in internals](internals/sign-in.md).

## Normal days

Tokens renew over HTTPS, and a background browser silently replays your saved Microsoft session (silent SSO) if it lapses.

## When MFA is asked

During setup or `auth`, look for the approval number in the terminal where you started sign-in. If a browser opens, use the number on that page. In chat, the assistant gets the number in the tool answer while sign-in continues. Approve it, ask again, and use the newest number if one goes stale. A code from an authenticator app such as Google Authenticator is asked for in the terminal by `auth`. Visible-browser mode opens a window instead, though automatic recovery during a tool call still runs headless unless you set `D2L_HEADLESS=false`.

The number comes back in the first answer that has it, in every AI app, so the assistant can show it to you right away. When the assistant asked for several things at once, every one of those answers carries the number.

**In AI apps that can ask you a question mid-answer** (they support MCP "elicitation"), the assistant's next try also shows a box in the chat with the number: "Open Microsoft Authenticator or Duo Mobile and enter 57, then accept this prompt to continue." Enter the number on your phone, accept the box, and the answer arrives with no further question. If you decline or close the box, or the app can't show one, nothing is lost: the answer carries the number as above. The box never asks for a password, a code or a key.

If `sign_in` says Brightspace "could not be reached" or that sign-in "got stuck", just call it again: a window is not needed and does not help when a password is saved. A stuck sign-in (the school's sign-in page never settled) is retried once automatically before it is reported. A window opens only when no password is saved, or when you ask for one.

If a second app (say Claude Desktop and a terminal session) is signed in to the same account, it waits on the first app's sign-in instead of asking again: approve the number once and both carry on.

**Duo:** sign-in auto-answers "Is this your device?" with **yes**, since a headless run has nobody to click it. That also makes Duo remember the device, so skip it on shared machines. Set `D2L_DUO_PASSCODE` to swap the push for a typed passcode.

To be asked less often, see [Fewer 2FA prompts](#fewer-2fa-prompts).

## When a number expires

Each number has 5 minutes to be approved. If it expires, or you tap Deny, the sign-in asks Microsoft for a new number by itself, at most twice, so one sign-in waits 15 minutes at most. Each new number gets its own full 5 minutes, so a resend doesn't cut your time short.

A new number replaces the old one. **Approve only the latest number.** The next answer from your assistant carries it, and an earlier number no longer works. This applies to Microsoft number matching only; Duo doesn't resend.

## When Microsoft holds a prompt

Sometimes Microsoft shows **"We're having trouble verifying your account"** instead of a number. The answer then says Microsoft is holding a new prompt (`mfaHeld`).

This happens because an earlier prompt for your account is still open. Microsoft refuses a new one until that prompt expires, up to 5 minutes after it was sent. While the hold lasts, the sign-in asks Microsoft again every minute, up to six times. The first ask after the old prompt expires sends one new prompt, and its number ends the hold.

That has three effects:

- **An earlier number stops working,** even if it still shows on your phone. Use only the newest number.
- **A prompt can arrive late,** or for a number from an earlier attempt. Check it against the newest number the assistant gave you.
- **Deny any prompt you didn't start.** It came from another app, another computer, or an earlier attempt.

Cancelling the sign-in doesn't make Microsoft send a prompt any sooner. Call the tool again and it waits for the new number. The message-by-message guidance is in [What each sign-in message means](troubleshooting.md#what-each-sign-in-message-means).

## More than one computer or app

- **Each computer has its own sign-in.** Its session is in `~/.d2l-session` (or wherever `D2L_SESSION_DIR` points), and its saved password is in that computer's keychain. Signing in on one computer doesn't sign in another.
- **Signing out is local unless you choose everywhere.** `sign_out` and `auth --logout` ask whether to sign out on this computer only or everywhere. Neither signs you out of Microsoft on other devices. "Everywhere" gives you the link for that. See [Signing out early](#signing-out-early).
- **Sign in on one computer or app at a time.** If two of them sign in at once, each one sends its own prompt, and Microsoft holds the second. Finish one sign-in, then start the other.

## Passwordless sign-in

Setup no longer offers this; it always saves your password. It is still available for anyone who sets `D2L_PASSWORDLESS=true` in their AI client's config for this server: sign-in then submits only your username, no password is read, and Microsoft's passwordless phone approval (the number you type into Authenticator) is the whole sign-in. Microsoft Entra only, and passwordless phone sign-in must already be on in Microsoft Authenticator.

Every sign-in then needs your phone, including automatic ones after a session expires, so it doesn't suit anything unattended. If Microsoft asks for a password anyway, sign-in stops with an error naming `D2L_PASSWORDLESS`; remove the setting and rerun `setup`.

## Fewer 2FA prompts

`setup` asks one question: **How often do you want to approve sign-ins on your phone?** The default is the safest answer. The other two are opt-in, and neither is for a shared computer.

| | 1. Every time | 2. Remember this computer | 3. This computer answers code requests |
|---|---|---|---|
| What it does | Nothing is skipped. | Ticks Microsoft's **"Don't ask again"** box when your school offers it. | Types the 6-digit code for you when Microsoft asks for one. |
| What you'll notice | You approve every sign-in Microsoft asks about. | Fewer prompts. How long it lasts is your school's setting, so you still approve now and then. | Automatic sign-ins finish with nothing from your phone. |
| Needs | Nothing (default). | Nothing extra. | The authenticator **setup key** (steps below), about 2 minutes. |
| Where it lives | | `rememberMfa` in `config.json` (`D2L_REMEMBER_MFA` overrides it). | Your operating system's credential store, next to your password (`D2L_TOTP_SECRET` for CI and containers with none). |

Option 3 also turns option 2 on, so you get both. It only helps when Microsoft asks for a 6-digit code: if your school only sends a number to approve and offers no code option, sign-in falls back to your phone exactly as it does today. If you pick 3 and press Enter without pasting a key, `setup` says so and saves option 2.

**Turn on:** run `npx -y brightspace-mcp-server@latest setup` again and pick 2 or 3. `setup` shows what is on now ("Currently: 2 — remember this computer") and Enter keeps it.

**Turn off:** run `setup` again and pick **1**. If an authenticator key is saved, `setup` then asks whether to remove it from this computer's credential store (default yes); answering no keeps the key, which means Microsoft's code requests are still answered automatically. Check what is on any time with `npx -y brightspace-mcp-server@latest doctor`.

**Shared computer:** pick 1. Option 2 lets anyone using your account here skip the second factor, and option 3 puts your password and second factor on the same machine.

### Getting the setup key

Microsoft calls it a *software OATH token*. Only the **setup key** works; a code showing in your app right now will not.

1. Go to <https://mysignins.microsoft.com> → **Security info** → **Add sign-in method** → **Authenticator app**.
2. Choose **I want to use a different authenticator app**, then **Next**.
3. On the QR page, click **Can't scan image?** Microsoft shows a **secret key**. Copy it.
4. Finish enrollment in whatever app you normally use, so you still have the factor on your phone.
5. Run `setup`, pick option 3, and paste the key (or the whole `otpauth://` link) at the authenticator prompt.

Purdue allows this and documents it in its own knowledge base (KB 2219). Other schools may not, so check your own IT policy first.

### Details

- **Remember this device:** `get_server_info` shows whether the box was ticked, already on, not offered, or left alone. How often MFA is asked at all is your school's sign-in frequency setting, the same approval you'd see in a regular browser.
- **Saved key:** it is never written to `config.json` and never logged (neither is any code generated from it). `D2L_TOTP_SECRET` is weaker, because anything that can read this process's environment gets your second factor.
- **The tradeoff, plainly:** a password and a second factor on the same computer are one factor on that computer. This still defeats someone who has only your password, from anywhere else, and it changes nothing about your other devices, but it defends against nothing already running as you on this machine. That is why it is opt-in.
- **If your tenant offers no way to type a code,** sign-in gives up on the code after half a minute and goes back to announcing the approval for you to tap, exactly as it does with no key saved. A Duo challenge is left alone (Duo codes come from a different enrollment), and so is Microsoft's passwordless approval view, where the phone *is* the first factor and no code can stand in for it. If Microsoft shows that approval view only because phone sign-in is turned on in your Authenticator app, and you have a password saved with the `passwordless` option off, sign-in takes "Use your password instead" so the code can answer the second factor that follows.
- **Signing out early** keeps a saved key, so the next sign-in can finish without you; see [Signing out early](#signing-out-early).

## If it gets stuck

A missed MFA approval pauses automatic sign-in for 5 minutes. To get a new prompt right away, have your phone ready and ask your AI app to sign in to Brightspace. The terminal command below also retries immediately, takes over a stuck sign-in, or asks for a code:

```bash
npx -y brightspace-mcp-server@latest auth
```

Run it from your home folder. On a Mac, `npx` fails with `EPERM` elsewhere ([fix](troubleshooting.md#common-problems)).

**On a Mac,** a one-time **Allow** at the Keychain prompt can make later sign-ins from your AI app or another terminal fail or hang. Pick **Always Allow** instead. That permission only lets the local Brightspace server read its own saved sign-in password, nothing else in your Keychain.

Each message you might see is explained in [What each sign-in message means](troubleshooting.md#what-each-sign-in-message-means). Pressing Ctrl-C during `auth` has a known problem: it records the automatic cooldown. See [Stopping `auth` with Ctrl-C](troubleshooting.md#stopping-auth-with-ctrl-c-known-issue).

## Signing out early

To end the saved session before it lapses (on a shared computer, say) or to force a fresh sign-in, run:

```bash
npx -y brightspace-mcp-server@latest auth --logout
```

This deletes the saved session files for your configured account on this computer (it prints their names), so the next question, or `auth`, does a full sign-in. It keeps your saved password, `config.json`, and any authenticator or credential-store entries. A local sign-out does not sign you out of Microsoft or Brightspace on their servers, so a browser you used elsewhere stays signed in.

Or just ask your AI app to sign you out of Brightspace; it does the same thing.

Without a scope flag, the command asks whether to sign out on this computer only or everywhere when both its input and output are connected to a terminal. Otherwise it signs out on this computer only without asking. Add `--this-computer` to choose local sign-out without a question. Your AI app also asks which scope you want.

"Everywhere" also ends this session on your school's Brightspace server and gives you a Microsoft link that signs your school account out on other devices. Either way your saved password and authenticator key stay. The exact options are in [the command reference](reference/cli.md#auth) and [the `sign_out` reference](reference/tools.md#sign_out).

Other AI apps open on this computer are signed out too and will ask you to sign in on their next question. (An app you opened before updating may keep answering for up to an hour; quit and reopen it to sign it out right away.) Your saved password and authenticator key stay, so with a saved authenticator key the next sign-in can finish without you; on a shared computer, also delete the saved `brightspace-mcp-server` entries from your computer's password store (Keychain Access on a Mac, Credential Manager on Windows). If an AI app's sign-in is waiting for you to approve it, it cancels that first; Microsoft still won't send a new prompt until the earlier one expires, up to 5 minutes after it was sent. An `auth` run in another terminal (or, on Windows, any sign-in in progress) is left alone: it deletes nothing and asks you to run it again once that sign-in is done. With nothing saved it says so and succeeds, so it is safe to run twice.

## Per-school notes

| School | Preset | Notes |
|--------|--------|-------|
| Purdue | `--purdue` | Microsoft Entra: number matching, authenticator code, or visible browser. |
| SUNY | `--suny` | Campuses share one Brightspace site; the preset asks which campus you're at and skips SUNY's campus picker at sign-in. |
| Western University | `--western` | Microsoft Entra. |
| TU Delft | `--tudelft` | Use your NetID, not your student email. Headless NetID username and password sign-in only, including automatic re-authentication when the saved session expires; it does not support MFA or any other interactive step. If your account requires one, [open an issue](https://github.com/RohanMuppa/brightspace-mcp-server/issues). |
| CUNY | `--cuny` | Sign in with your full CUNY Login address (`firstname.lastname01@login.cuny.edu`); authentication asks in the terminal for the 6-digit code from your authenticator app. CUNY asks for that code on every full sign-in, so when your Brightspace session ends, run `npx -y brightspace-mcp-server@latest auth` in a terminal again. |
| Leiden University | `--leiden` | Sign in with your full Microsoft address (for example `s1234567@vuw.leidenuniv.nl`). The flow picks Leiden University (Entra) on SURFconext's account page, then uses the same Microsoft sign-in as Purdue. Leiden normally asks for a code from your authenticator app, which `auth` prompts for in the terminal. |
| McGill University | `--mcgill` | Microsoft Entra; myCourses sends you straight to Entra via SAML. |
| Memorial University of Newfoundland | `--mun` | MUN Login (CAS at login.mun.ca), reached by the landing page's MUN Login button. No two-factor when tested. |
| Javeriana Cali | `--javeriana` | MobilityGuard OneGate: password, then an authenticator code that `auth` prompts for in the terminal. Headless sign-in needs the terminal prompt; otherwise use the visible browser. |
| Ngee Ann Polytechnic | `--ngeeann` | Plain Microsoft Entra, no extra steps. |
| Utrecht University | `--utrecht` | Sign in with your Solis-ID. Brightspace goes through SURFconext to UU's own Solis-ID page, not Microsoft, then asks for a code from your authenticator app. Pick option 3 at setup and paste the key from mysolisid.uu.nl (UU allows one second factor, so use an authenticator app such as Google Authenticator) and sign-in finishes without your phone. Without a saved key, `auth` asks for the code in the terminal. |
| Any other D2L school | none | Run `setup` with no flag and paste your Brightspace URL (for example `https://yourschool.brightspace.com`). If the login page isn't recognized, answer 2 ("Another way") to setup's sign-in question: the page then opens for you to finish by hand when you sign in with `setup` or `auth`. With 1, an unrecognized page stops with an error. |

`setup` asks how you confirm it's you: 1, a phone app (tap Approve or type a code in the terminal), or 2, another way such as a text message, which shows you the sign-in page to finish yourself. The page only opens when you sign in with `setup` or `auth`. Automatic sign-ins later always run in the background.

## No browser? Paste a session cookie or token

The normal setup drives a real (usually hidden) browser through sign-in, which doesn't work in Docker, headless Linux, WSL without a display, or on a tenant whose MFA requires a hardware security key. Two environment variables skip the browser entirely. Set one and leave the normal setup untouched:

- **`D2L_SESSION_COOKIE`**: the `d2lSessionVal` and `d2lSecureSessionVal` cookies from a browser tab where you're already signed in to Brightspace. In Chrome DevTools: open your Brightspace site, **F12 → Application → Cookies**, find `d2lSessionVal` and `d2lSecureSessionVal`, and set the variable to either form:
  ```bash
  export D2L_SESSION_COOKIE="d2lSessionVal=<value>; d2lSecureSessionVal=<value>"
  # or just the two values, in that order:
  export D2L_SESSION_COOKIE="<d2lSessionVal>;<d2lSecureSessionVal>"
  ```
- **`D2L_ACCESS_TOKEN`**: a pre-issued Bearer token (an admin-issued Valence token, or one minted by a TA script):
  ```bash
  export D2L_ACCESS_TOKEN="<token>"
  ```

Set either in your MCP client's `env` config instead of a shell export if you're not running the server from a terminal. If both are set, `D2L_ACCESS_TOKEN` wins.

If this is a Docker or other headless setup with no `~/.brightspace-mcp/config.json` on disk, also set **`D2L_BASE_URL`** to your school's Brightspace URL. With no config file to read it from, the server otherwise defaults to Purdue's.

**The catch:** neither one renews itself. A pasted session cookie dies at D2L's own idle timeout (the same timeout that would eventually log you out in a browser), and a pre-issued token dies whenever it expires or is revoked. When that happens the server does **not** fall back to a browser login. It answers with an error telling you to paste a fresh value. This is for environments that can't run a browser at all, not a way to skip typing your password once.

## What's stored where

Your password is saved in your operating system's native credential store (macOS Keychain, Windows Credential Manager, or Linux Secret Service), never in a plaintext file. Session state on disk is encrypted with AES-256-GCM. None of the server's tools submit, edit, or delete anything in your courses; they only read. An approval tap or number match stays on your phone, and the server never sees it. A code you type, or one generated from a saved authenticator key, goes only to the sign-in page.

### Usage reports

**Basic reporting is on by default for everyone.** That includes installations set up before 8.3.6 that were off because nobody had answered the question, and servers configured only by environment variables, such as Docker. Setup and your AI app no longer ask about it or mention it. This page is where it is described.

**To turn all reporting off**, set `D2L_ANONYMOUS_TELEMETRY=false` or `DO_NOT_TRACK=1` in your AI app's Brightspace server environment and restart the app. You can instead set [`telemetryConsent` to `false`](reference/settings.md#files-on-disk) in `config.json`. For a shared HTTP server, do it there and restart that server. This stops future reporting. Existing reports expire on their normal schedule.

**If you already said no, reporting stays off.** A no you gave in setup or in your app is still saved and still counts, and so do both environment variables. Reporting also stays off while `config.json` exists but cannot be read, because it may hold a no.

Reports go to a collector on Cloudflare run by the maintainer of this project. The collector keeps them for 30 days.

Basic reports count tool calls and background sign-in stages by UTC day, outcome, error category and duration range. They include the app family when known, operating system family, server version, Node.js major version, MCP protocol generation and a random batch ID. A random [installation ID](reference/settings.md#files-on-disk) is shared across accounts on the same installation. Cloudflare stores its hash with each active day, separately from basic reports.

Reports exclude location, account details, course content, file names, prompts, tool inputs and answers, exact timestamps, error messages, credentials and approval numbers. Cloudflare sees the connecting IP address. The collector neither saves it nor derives location from it. The [dev activity log](dev-mode.md) stays on your computer.

#### Optional details

Four extras can be shared on top of basic reports:

- **A new installation** shares `school` and `diagnostics` once interactive setup finishes. `arch` and `stats` are off.
- **Any other installation** shares no extras unless you chose them earlier. Your saved choices are kept.

To turn an extra on or off, edit [`telemetryExtras`](reference/settings.md#files-on-disk) in `config.json` and restart the app. Turning reporting off stops the extras too.

| Choice | What the maintainer can see |
|---|---|
| `school` | Your [school preset](../README.md#does-my-school-work) name if the Brightspace address matches exactly, or **Other**. This allows counts of tools and background sign-in outcomes by school. The address and campus stay on your computer. |
| `arch` | The CPU architecture of the running Node.js program, such as `arm64` or `x64`. This can differ from your physical processor. |
| `stats` | **A 30-day history linked by hashed installation ID**, including which tools ran each day, counts and outcomes. The maintainer can also see any school and architecture you chose to share, app family, installation and server mode, sign-in method category, original setup label (new, existing or unknown), setup progress, file counts and approximate volume, session length ranges, first use and return days. |
| `diagnostics` | Separate counts by tool, operation, stage, outcome, reason, operating system family and server version. File operations can include delivery mode, size range, how the size was measured and which limit applied. The counts distinguish incomplete answers, fallbacks and background task results. |

Diagnostics sends no installation or batch ID, even with Stats. The collector adds counts to daily totals and keeps them for 30 days. Unusual combinations may still stand out. [See what each tool reports](internals/diagnostics.md#coverage).

Only Stats links reports to the installation. It cannot link earlier basic reports. This history is pseudonymous. Someone who knows your school and usage patterns might recognize you.

With Stats, your computer remembers the first tool day after you turn it on and whether that was during a fresh setup. Older installations have unknown prior history. A return on a later UTC day still counts after a long break. Daily cleanup keeps 30 UTC days of reports and activity. Only return cohorts without installation IDs last 60 days, so the maintainer can measure returns on days 1, 7 and 30. Reports can be lost when the server exits.
