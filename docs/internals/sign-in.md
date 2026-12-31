# Sign-in internals

This file explains how sign-in works inside the server, and why. It covers the code under `src/auth/` and the sign-in text in `src/tools/tool-helpers.ts`. It is for an agent or developer about to change either one. Read the rules first, because many of them came from a live failure on a real school tenant, and the dates and issue numbers sit beside each rule.

The student-facing guides are [../sign-in.md](../sign-in.md) and [../troubleshooting.md](../troubleshooting.md). They hold the how-to steps, so this file links to them instead of repeating those steps. The tool reference is at [../reference/tools.md](../reference/tools.md), and the settings are at [../reference/settings.md](../reference/settings.md).

## Sign-in and sign-out test map

For [usage counters](architecture.md#usage-reporting), a background sign-in is one recovery attempt, not one per waiting tool. A phase ending gives a duration, not proof of successful sign-in. Neither a pending tool call nor a finished approval wait proves that a student signed in.

- A sign-in that ends only because an approval or another sign-in is still pending (`mfaPending`, `automaticPending`, `inProgress`) counts as `pending`, not `error`.
- That includes a child that only relayed another process's number.
  - **Why:** those short relay children were counted as failed sign-ins (opt-in usage reports, 2026-12-14).

The [separate diagnostics extra](diagnostics.md) records sign-in and sign-out stages, including pending approval, failed verification and unconfirmed remote logout. No approval number or account label enters those counts.

With Stats enabled, the automatic child reports only a fixed method marker. A live session without a credential prompt counts as saved. A credential prompt on the school origin suggests local login, and a different HTTPS origin suggests SSO. The page address never leaves the child. Approval-only, visible or unrecognized flows can stay unknown. The parent counts the method once at child exit. Token and cookie settings are separate access categories.

Run `npm run build` and then `sh tests/setup/client-matrix/run.sh` on macOS with Python 3, Claude Code and Codex CLI installed. The opt-in runner blocks network access, isolates client homes and substitutes a fake credential store and synthetic approval screens. The browser, school and phone are simulated. The tests do not verify chat rendering or app restarts.

| Transition | Where to check |
|---|---|
| Fresh registration and retry | [Registration tests](../../tests/setup/client-matrix/registration.test.mjs) check stale, shared, disabled, malformed and unwritable configurations. They run the installed [Claude Code](https://code.claude.com/docs/en/mcp) and [Codex](https://developers.openai.com/codex/mcp/) registration commands. They inspect the [Claude Desktop JSON](https://modelcontextprotocol.io/docs/develop/connect-local-servers) and the Codex Desktop TOML fallback with no CLI on PATH. |
| Usage reports | [Codex app-server](../../tests/setup/client-matrix/codex-usage.test.mjs) and [stdio clients](../../tests/setup/client-matrix/usage-reports.test.mjs) that support forms get their tool answers with no usage question. [Terminal tests](../../tests/setup/client-matrix/terminal.test.mjs) check that setup never mentions reporting and which settings it saves. |
| Prompt handling | [Terminal tests](../../tests/setup/client-matrix/terminal.test.mjs) launch the public setup command under Bash and Zsh and check corrected input, saved defaults, hidden values, failed sign-in, redirected output, Ctrl+C and EOF. |
| Interactive setup and background sign-in | [Sign-in tests](../../tests/setup/client-matrix/sign-in.test.mjs) run setup on a [pseudoterminal](https://nodejs.org/api/tty.html) and compare its transcript with MCP answers. They cover [pasting](https://code.claude.com/docs/en/terminal-config), late numbers, replacements, plain pushes, cancellation and timeout. |
| Parallel calls, cancellation and a new approval | [T3 Code simulation](../../tests/setup/client-matrix/t3.test.mjs) uses SDK clients over stdio. [T3 Code](https://t3.codes/docs/tools) can supply a server when an agent starts or use one configured in the provider. Its [integrated terminal](https://t3.codes/docs/terminal) runs on the environment host. |
| A student asks a question before signing in | [Student requests](../../tests/setup/client-matrix/student-requests.test.mjs) run parallel calls with known course IDs and across courses. [Tool coverage](../../tests/setup/client-matrix/tool-coverage.test.mjs) checks the registered catalog, pending or incomplete answers and untouched files. |
| A number appears late, changes or is cancelled in another app | [Changing approvals](../../tests/setup/client-matrix/approval-changes.test.mjs) use synthetic screens. In two-client cases the processes share a temporary home and the real sign-in lock, including while the process reporting a number is still exiting. |
| Another client signs out and signs back in | [API cache tests](../../tests/api/signout-cache.test.ts) and [token manager tests](../../tests/auth/token-manager-signout.test.ts) verify that the next request discards stale data and picks up a replacement session, even with a course list still loading and an empty cache. |

### Checking student language separately

The MCP server receives tool calls. Only the host sees a student's original question. The default matrix checks the server with specified tool arguments. To measure tool selection independently on Apple silicon, use Python 3.12 with `mlx-lm` 0.32.2 on PATH and a local model directory. The [offline adapter](../../tests/setup/client-matrix/select-tools.py) was tested with `mlx-community/Qwen3-4B-Instruct-2507-4bit` at revision `50d427756c6b1b2fe0c0a10f67fbda1fc8e82c1b`.

```sh
BRIGHTSPACE_TEST_MLX_MODEL=/absolute/path/to/local/model sh tests/setup/client-matrix/run.sh --test-name-pattern='Offline student language'
```

The adapter receives the live tool descriptions and each [student question](../../tests/setup/client-matrix/student-prompts.json) independently. It assumes the host already knows the relevant IDs and download folder. It never sees the expected tool sets or executes generated calls.

An exact match ignores order and rejects extra tools. Inspect mismatches for alternate interpretations, missing tasks and inappropriate actions. This measures the chosen local model, without testing a commercial host's routing, argument generation or rendering.

## What an agent using the tools must do

- There is no authentication step and no tool to check one.
- Call the tool that answers the user's question. If no valid session exists, the request signs in first and then goes on.
- Never tell the user to authenticate before asking something.
- Never call a tool only to establish a session.
- Relay a sign-in error text as given. It names the cause and the next step. Causes include a locked credential store, a paused MFA cooldown, an unsupported login page, and a network outage.
- When a tool answer carries a number, relay that text as given. Tell the user to approve it, then call the tool again right away.
- Every answer to a call that meets a pending approval carries the number, and the first one returns as soon as the number exists. The answer leads with the number. No prompt and no wait holds it back.
- Before any sign-in has started, firing several tools at once is safe. Concurrent calls on a cold session share one sign-in and produce a single MFA prompt.
- Once an answer has shown an MFA number, call one Brightspace tool at a time until sign-in finishes. See [How long a call waits](#how-long-a-call-waits) for why.
- A `cooldown` answer is not a dead end. When the user asks to sign in, call `sign_in`, which sends a new prompt despite the pause.
- Only some failures need the terminal command (`auth`). The tool texts in `src/tools/tool-helpers.ts` name it for `cooldown`, `unsupported`, `busy`, `timeout` and `failed`.
- These rules reach a running agent only through the tool answers in `src/tools/tool-helpers.ts`. A running agent never reads this file. If you change a rule here, change the matching answer text too.

## Limits at a glance

Each value below was checked against the code on 2026-11-11. The code is the authority: if a value here disagrees with it, fix this table.

| Name | Value | File |
|------|-------|------|
| `MFA_APPROVAL_WINDOW_MS` | 5 minutes, for each number | `src/auth/mfa-challenge.ts` |
| `MFA_MAX_RESENDS` | 2 resends per sign-in | `src/auth/mfa-challenge.ts` |
| `MFA_MAX_WAIT_MS` | 15 minutes (window times 1 + resends) | `src/auth/mfa-challenge.ts` |
| `AUTH_TIMEOUT_MS` | 18 minutes (`MFA_MAX_WAIT_MS` plus 3 minutes) | `src/auth/auth-runner.ts` |
| `MFA_POLL_MS` | 45 seconds per call | `src/auth/auth-runner.ts` |
| `CALL_BUDGET_MS` | 55 seconds per call, the cap | `src/auth/auth-runner.ts` |
| `ABANDON_MS` | 45 seconds (equal to `MFA_POLL_MS`) | `src/auth/auth-runner.ts` |
| `SIBLING_GRACE_MS` | 1.5 seconds | `src/auth/auth-runner.ts` |
| `WAVE_MS` | 5 seconds | `src/auth/auth-runner.ts` |
| `SIBLING_CHAIN_MS` | 20 seconds | `src/auth/auth-runner.ts` |
| `MFA_COOLDOWN_MS` | 5 minutes | `src/auth/auth-cooldown.ts` |
| `HELD_RETRY_MS` | 1 minute between asks during a hold | `src/auth/purdue-sso.ts` |
| `MAX_HELD_RETRIES` | 6 asks during a hold | `src/auth/purdue-sso.ts` |
| `MFA_TIMEOUT_MS` | equal to `MFA_APPROVAL_WINDOW_MS` (5 minutes) | `src/auth/purdue-sso.ts` |
| `MAX_RESENDS` | equal to `MFA_MAX_RESENDS` (2) | `src/auth/purdue-sso.ts` |
| `AUTOMATIC_PENDING_NOTICE_MS` | 15 seconds | `src/auth/purdue-sso.ts` |
| `AUTOMATIC_FALLBACK_MS` | 30 seconds | `src/auth/purdue-sso.ts` |
| `MIN_CODE_LIFETIME_S` | 5 seconds | `src/auth/purdue-sso.ts` |
| `VISIBLE_LOGIN_TIMEOUT_MS` | 5 minutes | `src/auth/browser-auth.ts` |
| `TAKEOVER_WAIT_MS` | 10 seconds | `src/auth/auth-lock.ts` |

## Tokens and when a browser is needed

- Access tokens are re-minted from the stored session cookie. No browser is needed for that.
- The runtime's warm-up may look at the saved session before any tool call, only through `TokenManager.peekToken()`.
  - It reads the saved token and answers it only if it is still valid. It never mints, writes or deletes the session, never starts the auth runner and never opens a browser. A stale, missing or unreadable session answers `null` and is left for the first request to deal with.
  - Each request it makes (the course list, then each visible course's grades and announcements) is dropped on any failure, a 401 included, and never reaches the sign-in path. See [architecture.md](architecture.md).
  - **Why:** a sign-in pushes an approval to the student's phone, so something that runs whether or not they asked a question must be unable to start one.
- When browser authentication is required, setup's MFA choice decides how Chromium runs.
  - It stays hidden for approval or terminal code entry.
  - Or it opens for other interaction.
- Automatic MCP authentication cannot read a code from stdio. Tell the user to run the explicit command below.
  - The explicit command prompts for the code without echoing it into MCP logs.

```bash
npx -y brightspace-mcp-server@latest auth
```

- Network errors and locked native storage are reported without retrying MFA.

## How long a call waits

- A tool call that triggers browser auth does not block for the whole approval window.
- It returns within seconds of an MFA challenge appearing.
- The answer carries the number to enter. On tenants that never show a number, it says "approve on your phone" instead.
- The text is in the tool's own error text. Relay it verbatim, tell the user to approve it, and call the tool again immediately.
- Do not wait for the user to say they have approved. Sign-in keeps running in the background.
- The retry polls the sign-in for up to 45 seconds. It never goes past 55 seconds from the retry's start.
- The retry returns the result as soon as the sign-in completes.
- If the sign-in has not completed, the retry returns the same number-to-enter error.
- Keep calling until the tool succeeds or reports a different error.

**Progress tokens**

- When the client sends a progress token with the call, the challenge goes out as a progress notification on that call instead.
- The call keeps waiting up to 45 seconds for the sign-in. It never goes past 55 seconds from the start of authentication.
- **Why:** this lets it answer inside the common 60-second client timeout.
- An approval in that window completes the original request.
- Past that window, the call returns the same number-to-enter error.

**Approval prompt (elicitation)**

- When the client declared it can show an elicitation, a retry made while an approval number is pending opens a prompt in the chat: "Open Microsoft Authenticator or Duo Mobile and enter 57, then accept this prompt to continue." The call then waits for the approval and answers normally.
- The call that first meets the number never prompts. It answers with the number at once, like a call from a client with no elicitation.
  - **Why:** a call held on the prompt held its whole parallel batch, so the number reached the chat only when the 55-second budget ran out. Seen in T3 Code on 2026-11-30: the number existed at 04:05:36 and the agent wrote it at 04:06:26, and the other call in the batch had answered without it. A 2026-07-28 client held the number until the user answered the prompt. `tests/http/time-to-number.test.ts` measures every kind of client: before, 54.7 seconds or never; after, under 15 ms.
- Code: `signInWithApprovalPrompt` in `src/tools/mfa-prompt.ts`. The prompt itself is built in `src/tools/mfa-relay.ts` (`currentApprovalPrompt`). It is used by the API client's re-auth hook (`src/server.ts`) and by `sign_in` when no window was opened.
- **Why the prompt exists:** an assistant that had to relay the number and call again left the number in a place the user might not read in time (#498, phase 1 of the MCP elicitation work). Skills and Tasks are not part of this.
- How it works:
  - `AuthRunner.toldApproval` answers the number a caller here was already told for the sign-in still running. With no told number, `run()` answers as always. A changed number, a queued sibling (`SIBLING_GRACE_MS`) and another process's sign-in also get no prompt, because `run()` answers them at once.
  - With a told number, the prompt opens at once, and the call joins the sign-in already running with `AuthRunner.joinApproval`. It never calls `run()`.
  - **Why `joinApproval` and not `run()`:** `joinApproval` skips the sibling and wave checks, never starts a sign-in (with none running it throws the number it was given), and waits on the background child.
  - It waits until the sign-in finishes, the deadline passes, or its `AbortSignal` aborts. A changed number answers at once, as for a retry. While it waits it counts as a caller, so the sign-in is not abandoned under a user who is approving (`ABANDON_MS`). It does not touch what callers were told (`challengeTold`).
  - The wait finishing first (the user approved on the phone) withdraws the prompt and the call succeeds. Accepting the prompt keeps the call waiting.
  - Declining or cancelling the prompt, a client error (including a JSON-RPC error answer), no answer, or the deadline answers with the first run's `mfaPending` error. The text and the number in the answer are unchanged. The wait is aborted at that moment, so it holds no caller count and keeps nothing alive.
  - **One deadline for the whole call:** `PROMPT_BUDGET_MS` (55 seconds, the same as `CALL_BUDGET_MS`) counts from when the tool call began, not from the prompt, and the joined wait is given that deadline. A call that spent 30 seconds reaching the number holds for at most 25 more.
  - With less than `MIN_PROMPT_MS` (10 seconds) left, no prompt opens and the call answers with the number.
  - **Why:** clients commonly time a tool call out at 60 seconds.
  - Several retries in one parallel batch each open their own prompt with the same number. The tool text asks for one call at a time while a sign-in is pending.
  - The prompt is cancelled when the tool call is cancelled.
- The prompt is form mode with a schema of no fields. **Why:** MCP forbids sensitive data in form mode, and this server never asks for a password, a passcode or an authenticator key in the chat. `tests/tools/mfa-prompt.test.ts` pins both the schema and the text.
- Only the client whose call hit the sign-in is asked: the question goes out on that call's own request. The router below is runtime-wide, but a question's id is an unguessable random UUID that appears only on the asking call's stream. A second chat whose call hits the same pending sign-in is told the same number in its own answer (and prompted on its own call), as before (#201).
- **Through the relay:** the shared runtime builds a new server for every POST, which never sees the client's `initialize`, and the client's answer arrives as a POST of its own. Two things make that work:
  - The relay (`src/runtime-relay.ts`) reads `capabilities.elicitation` from the client's `initialize` and sends it on every request in the `x-brightspace-client-elicitation` header (for a 2026-07-28 request, from that request's own `_meta` instead: see the next section) (`CLIENT_ELICITATION_HEADER`, `src/shared-runtime.ts`). Without it the runtime cannot tell what the client can show.
  - `ServerRequestRouter` (`src/utils/server-request-router.ts`) renumbers each question the server asks to a random id and hands the answer back to the call that asked.
    - **Why:** every per-request server numbers its questions from 0, so two chats prompting at once would otherwise both wait for "0".
    - An answer carrying such an id (`bs-` and a UUID) always gets a 202 from `src/http-server.ts` and never a server of its own, whether or not anything still waits for it.
    - A withdrawn question is forgotten at once.
- A client that connects to `http` directly, with no relay, sends no header and gets today's behaviour, unless it adds the header itself.
- Not used, and why:
  - URL mode. There is no page the user has to open to finish a sign-in: a window opens on the user's own screen, which is not a URL. If the sign-in ever serves one, add it with the same fallback rules.
  - Prompting while a window is open: the window shows the number.
  - Opening the prompt on the first call and answering it with the number at once. After the answer, nothing can withdraw a prompt the user still sees, and its "accept to continue" would continue nothing.
  - The number as an MCP log message (`notifications/message`). No client in use is known to show those to the user or the model. Clients that send a progress token already get the number as a progress message (see Progress tokens above).
- Not verified live: a prompt in Claude Code or another real client. The tests use the SDK's client and a fake sign-in.

### Approval prompt on 2026-07-28 (input required)

A client on protocol revision 2026-07-28 gets the same question, the same text and the same empty schema, but asked a different way. That revision has no question sent to the client mid-call (the SDK's `elicitInput` and `ctx.mcpReq.send` throw on such a request). The tool answers "input required" and the client calls it again with the user's answer. Older clients keep the path above, unchanged.

- **Why:** the prompt would otherwise be silently lost for every client on the new revision, which falls back to the number in the text. Phase 1 had to gain this path before the revision could be served (#498, phase 2 step 3).
- Code: the round trip is in `signInWithApprovalPrompt` (`src/tools/mfa-prompt.ts`, `roundTrip`), the question and the retry are in `relayMfaChallenges` (`src/tools/mfa-relay.ts`, `roundTripPromptFor`), and the parked state is `ApprovalRounds` (`src/tools/approval-rounds.ts`).
- **Who is asked:** a request whose own `_meta` (`io.modelcontextprotocol/clientCapabilities`) declares form-mode elicitation. Not the relay's header, and not an `initialize` this server never saw. A client that declared none, or only URL mode, gets the number in the answer, as before.
- **The first round:** only a retry made while a told number is pending is asked, as above. The call that first meets the number answers with it in the text.
  - With at least `MIN_PROMPT_MS` of the budget left, the retry does not wait. It parks the told error and the deadline (`startedAt + PROMPT_BUDGET_MS`) in `ApprovalRounds`, and the tool wrapper answers `inputRequired` with one question, `approval`, whatever the tool did with the error on its way out. The sign-in keeps running in the background.
  - **Why the wrapper decides the answer:** the sign-in error passes through the API client and the tool's own error handling, which turn it into text. A flag set where the call stopped survives that. Throwing an `inputRequired` result from the sign-in would not.
  - A call that makes several reads in parallel parks once, for whichever read asked first.
- **The state id:** `requestState` is `bsa1.` and 192 random bits. It is a key into the runtime's memory, not the state. The state never leaves the runtime, so there is nothing to forge, and a client that edits it only gets "unknown".
  - It is used once (`take` removes it), only by a call with the same tool name and arguments as the one that parked it (`callKey`), and not after the deadline. At most 32 are held. Past that the oldest is dropped, its retry starts over, and a WARN is logged with no id and no number.
  - **Why the arguments too:** the server cannot tell two chats apart (they share one token), so a retry that presents another chat's id with its own arguments must not take over that chat's wait.
  - It holds the sign-in error (the approval number and plain words). It never holds a credential.
  - **Why in the runtime:** the runtime builds a new server for every request, and the retry can reach it by any connection.
- **The retry** carries `inputResponses.approval` and the `requestState`:
  - Accepted: the call joins the sign-in already running (`joinApproval`, as in phase 1) with the original deadline, not a new 55 seconds. It never starts another sign-in. Whether the user approved before or after accepting makes no difference: if the sign-in finished, the call finds a valid session and never reaches the prompt. If nothing is left to join before the deadline, it makes one ordinary attempt (`run()`), which finds the session signed in or answers with a number as any call does.
  - Declined, cancelled or no answer: the call answers with the number, as with no prompt. It waits on nothing.
  - An unknown, replayed, other-tool or expired id is not an error: the call starts over as a first call, with a new number and a new 55 seconds. **Why:** the user's accept answered a question that no longer exists. Asking again is safe and refusing would strand them.
  - At the deadline the call answers with the number, as phase 1 does.
- **Between rounds the sign-in is held, not abandoned.** Nobody is waiting on it while the client asks, so parking also calls `AuthRunner.holdApproval(deadline)`, which counts as attending until the original deadline (`abandonDelayMs`).
  - **Why:** without it the abandon watcher (`ABANDON_MS`, 45 seconds from the last caller) killed the sign-in under a user who approved after 45 seconds, who then got a new number.
  - The hold ends when the entry is taken (the retry's `joinApproval` then counts as a caller), expires, or is dropped for room. A declined retry falls back to the normal clock.
  - It protects this process's own sign-in. A sign-in relayed from another process keeps that process's own clock.
- **Through the relay and straight to `http`:** the capabilities come from `_meta`, so a client pointed at the URL with no relay gets the prompt too. The relay adds the HTTP headers that revision needs, and its elicitation header is derived from that request's `_meta`.
- Not verified live: a real client on 2026-07-28 with a real Microsoft approval. The tests use the SDK's 2026-07-28 client, which fulfils `input_required` itself, and raw requests for the retry cases.

**Still starting**

- No call waits more than 55 seconds, even before a challenge appears.
- A sign-in that is still opening the browser or the school's login pages returns a "still starting in the background" error. It keeps running.
- Call again right away. The retry joins the same sign-in, with no second MFA prompt. It returns the number as soon as one appears.
- The `inProgress` answer text is in `src/tools/tool-helpers.ts`.
- The relayed case uses `STILL_SIGNING_IN` in `src/auth/auth-runner.ts`. That text says "still running", not "still starting".

**Parallel batches**

- While MFA is pending, call one Brightspace tool at a time.
- Every call in a batch gets the number. The first tool that formats a visible answer gives the full instructions. Other answers lead with the number (`mfaAlreadyReported` in `src/tools/tool-helpers.ts`).
  - A grade lookup can discard an optional quiz error. A single enrollment error can also reach several tools. Count the instructions when formatting the answer so neither pattern loses or repeats the full text.
  - **Why:** the short answer used to say only that another call had the number. When the call with the full text was held, or reached the chat later, the agent had nothing to tell the user (T3 Code, 2026-11-30). The long text is still given once, because repeating it made a batch unreadable (#212).
- **Why:** a client that holds parallel results until the whole batch finishes can keep the number from the user until it is too late.
- The code comment on `MFA_SOLO_CALL` in `src/tools/tool-helpers.ts` cites issue #199.

**Sibling and wave calls**

- A call that arrives within 1.5 seconds of an MFA answer is treated as a sibling in a queued batch, not as a retry (`SIBLING_GRACE_MS`).
- Sibling answers can chain for up to 20 seconds (`SIBLING_CHAIN_MS`).
- Calls that arrive within 5 seconds of a batch's first call count as that batch (`WAVE_MS`).
- The code comments cite issues #199 and #212.
- **Why:** a queued batch would otherwise make each call wait up to 45 seconds for an approval the user cannot give yet.

## MFA numbers and resends

When a sign-in helper finishes, `sign_in` reads the saved session before reporting success. A second process can release the lock after cancellation or failure. The sign-in tests cover missing, expired and unreadable sessions as well as a failed write in the synthetic credential store.

The shared number marker identifies the digits. It carries no provider name. The answer, progress message and approval form therefore name both Microsoft Authenticator and Duo Mobile. If another app owns the sign-in, read the current challenge and check the owner before reusing a report from a process that is still exiting.

In `src/auth-cli.ts`, a headless terminal sign-in writes each new number to stderr immediately. Automatic sign-in reserves stdout for structured markers. A manual timeout must never replay an expired marker into the setup transcript.

**Why:** the Microsoft poller logs the number at DEBUG. At the default INFO level, a terminal without a challenge callback showed only the five-minute wait. The synthetic screen tests check the output before each screen closes.

- The Microsoft number can change while the sign-in waits. This happens when the number-match request expires, or when it is denied before approval.
- **Seen live:** the request expired at about five minutes, on 2026-11-08. Earlier tenants showed one or two minutes.
- The background sign-in then asks Microsoft for another number by itself. The resend is in `src/auth/purdue-sso.ts`.
  - It resends at most twice per sign-in.
  - It applies to Microsoft number match only. Duo does not resend.
- Each new number gets its own full five minutes. The wait deadline moves to the resend time plus five minutes.
  - So a sign-in waits at most 15 minutes in all. `MFA_MAX_WAIT_MS` in `src/auth/mfa-challenge.ts` sets this.
  - The parent's `AUTH_TIMEOUT_MS` is that plus three minutes.
- **Why:** a resent number is a new number, so it gets a new window. A resend should not cut the user's time short.
- The next tool response carries the new number. Always relay the latest number, not one from an earlier call.
- The tool text is in `MFA_NEW_NUMBER` in `src/tools/tool-helpers.ts`.
- On macOS the number is also shown as a system notification, sent from `publishChallenge` in `src/auth/auth-runner.ts` through `src/utils/notify.ts`. The same number is not repeated within 2 minutes, and a number counts as shown only after the notification was sent. `D2L_NOTIFY=0` turns it off.
  **Why:** a background sign-in can ask for approval when no chat is showing the answer, so the number reached nobody (#424).

## Microsoft's held prompt

This is the only full explanation in this file. Other sections point here.

- Microsoft sometimes shows a page that says "having trouble verifying your account". The list is headed "Verify your identity".
- The code matches the text with `MFA_HELD_TEXT` in `src/auth/purdue-sso.ts`.
- **Cause:** an earlier prompt for the account is still open. Microsoft refuses a new prompt until that one expires, up to five minutes after it was sent.
- Microsoft's `BeginAuth` call answers the sign-in request with `UserAuthFailedDuplicateRequest`, error `500121`.
  - **Seen live:** on Purdue's tenant, 2026-10-25.
- The sign-in (`PurdueSSOFlow` in `src/auth/purdue-sso.ts`) recognises the page and reports `AUTH_MFA_HELD` once. The marker is `MFA_HELD_MARKER` in `src/auth/mfa-challenge.ts`.
- Callers hear `mfaHeld`. The answer gives the real wait, not "still starting".
- During the hold, the sign-in asks Microsoft again once a minute, through its Authenticator option.
  - The option is "Approve a request on my Microsoft Authenticator app". The code matches it with `PUSH_METHOD_LABEL` in `src/auth/purdue-sso.ts`.
  - It asks up to six times. `HELD_RETRY_MS` is one minute, and `MAX_HELD_RETRIES` is six.
  - It asks only while the page names the configured account.
- A request during the hold sends nothing. Asking sooner is refused the same way.
- The first ask after the earlier prompt expires sends one new prompt. Its number ends the hold. The next answer carries that number.

**What the answers say**

- The `mfaHeld` answer text says that the earlier number no longer works. Relay only the newest number.
- The same text says that, if a prompt the user did not start shows on their phone, the user should deny it.
- Cancelling the sign-in does not make Microsoft send a prompt sooner. Call the tool again, and the call joins the sign-in.
- The message-by-message guidance is in [What each sign-in message means](../troubleshooting.md#what-each-sign-in-message-means).

## Cooldown after a missed prompt

- A missed MFA approval pauses automatic browser authentication for five minutes. The pause length is `MFA_COOLDOWN_MS` in `src/auth/auth-cooldown.ts`.
- The pause is saved in `auth-status.json` in the session folder.
- During the pause, data tools send no prompt at all. They get the `cooldown` answer, which names `sign_in` as the way to sign in now.
- When the pause ends, the next call starts a new sign-in and sends a new prompt.
- HTTP token renewal is still allowed during the pause. Only automatic browser authentication is paused.
- The explicit `auth` command bypasses the pause, and so does the `sign_in` tool. The check runs only for automatic attempts nobody asked for (`options.automatic` without `options.userRequested` in `src/auth/browser-auth.ts`).
  - `sign_in` calls `AuthRunner.run()` with `userRequested`. A child it starts gets `--requested` beside `--automatic`. It is still a background child in every other way: same markers, same lock mode, and `sign_out` can still cancel it.
  - A prompt still pending is joined, not replaced. The running child or the lock is found before any pause is checked, and the pause is only recorded once a prompt has failed or expired. If Microsoft still holds an interrupted prompt, see [Microsoft's held prompt](#microsofts-held-prompt).
  - If `sign_in` joined a background child that the pause then refused (exit 3), the runner starts the requested child in the same call. A missed approval (exit 7) is answered as it is: a prompt already went out.
  - A successful sign-in ends the pause. A missed one starts it again.
  - **Why:** the pause exists so unattended calls do not spam a phone, and a student who asks to sign in is watching it. `sign_in` was refused like a background call and told the student to open a terminal. In the opt-in usage reports one installation was answered `cooldown` 3 times by `sign_in` and 5 times by background sign-ins (2026-12-14).
- A failed automatic code sign-in records the same cooldown (`recordMfaFailure` in `src/auth/browser-auth.ts`).
- Exit codes 3 and 7 both mean cooldown. See [Failure kinds and exit codes](#failure-kinds-and-exit-codes).
- Ctrl-C during `auth` records the cooldown too ([issue #428](https://github.com/RohanMuppa/brightspace-mcp-server/issues/428), what a student sees is in [the known issue](../troubleshooting.md#stopping-auth-with-ctrl-c-known-issue)).
  - The SIGINT handler is in `attemptAuthentication` in `src/auth/browser-auth.ts`.
  - The login catch in `src/auth/purdue-sso.ts` turns an interrupted approval into an MFA approval error, which records the cooldown.
  - The CUNY and Javeriana flows (`src/auth/cuny-sso.ts`, `src/auth/javeriana-sso.ts`) raise the same error. Other sign-in flows were not checked for this.

## Background sign-ins, sharing and cancelling

- A sign-in keeps running after the tool call returns. Later calls poll it.
- Neither a retry nor a tool call that times out or is cancelled sends a new prompt.
  - The background sign-in keeps running and keeps waiting on the prompt already sent.
  - It waits for up to five minutes. A resent number restarts that five minutes.
  - The next call joins it.
- A background sign-in that nobody is waiting on stops 45 seconds after the last call that polled it, or relayed its number, was answered.
  - It stops without starting the MFA cooldown. The next call starts a fresh sign-in.
  - **Why:** an unanswered prompt should not hold the browser and the cross-process lock for the whole five-minute window.
  - The code is `abandonDelayMs` and `ABANDON_MS` in `src/auth/auth-runner.ts`.
  - A caller that is still waiting keeps the sign-in alive. Otherwise the 45 seconds count from the last time anyone attended to it.
- The stop uses SIGKILL, not SIGTERM. A graceful stop would run the MFA failure path, which records the cooldown.
  - **Why:** the user never had a chance to answer (code comment in `src/auth/auth-runner.ts`).
- **Note:** the five-minute wait and the 45-second stop both apply. Read together, the five-minute wait holds while a caller keeps polling. With no caller, the 45-second rule stops the sign-in.
- Cancelling with `sign_out` does not get a new prompt sooner. See [Microsoft's held prompt](#microsofts-held-prompt).
- The tool texts say all of this. `MFA_SAME_PROMPT`, `MFA_NEW_NUMBER` and `MFA_NO_FASTER` in `src/tools/tool-helpers.ts` cover it, and so does the `mfaHeld` guidance.
  - So a model has no gap to fill with a guess.
  - **Why:** without these texts, a model filled the gap itself. It told a user that a timed-out call would make the server send a new push.

## Several processes and the lock

- Several server processes can share one session store. There is one process per MCP client window.
- The sign-in lock is `.auth.lock` in the session folder (`authLockPath` in `src/auth/mfa-challenge.ts`). Only the lock holder can sign in.
- The owner writes its challenge into the lock directory. The challenge goes away with the lock.
- A call in a process whose sign-in finds another process's sign-in holding the lock is answered with that sign-in's number. It is not a bare "already in progress".
  - The contender reads the challenge back and relays it (`relayChallenge` in `src/auth/mfa-challenge.ts`).
- A call that cannot join another process's sign-in gets `busy`, which is exit code 2. See the failure kinds below.
- The explicit `auth` command takes over a stuck background sign-in. It does not wait for that sign-in to finish or time out.
  - **Note:** the takeover sends SIGTERM, then waits up to 10 seconds for the owner to let go of the lock (`TAKEOVER_WAIT_MS` in `src/auth/auth-lock.ts`).

## Duo

- On a Duo tenant, a device-trust question gates the push. The question is "Is this your device?".
- The sign-in answers yes automatically. The code clicks the "Yes, this is my device" button (`answerDeviceQuestion` in `src/auth/duo-mfa.ts`).
  - **Why:** nothing proceeds until the question is answered, and the MFA deadline then expires (code comment in `src/auth/duo-mfa.ts`).
- Answering yes also makes Duo remember this device. Later logins from this machine skip Duo's device check.
  - Mention this to a user who signs in from a shared computer.
- `D2L_DUO_PASSCODE` switches from waiting for a push to typing a Duo Mobile passcode (`src/auth/duo-mfa.ts`).
- Duo does not resend a number. Verified push can show three to six digits. A headless automatic attempt maps numbers longer than the one-to-three-digit MCP marker to `unsupported` so the user gets the terminal command before the prompt expires.
- The automatic code path never engages after a Duo challenge.

## Remember this device

- On Microsoft Entra's MFA page, the "Don't ask again for N days" checkbox is ticked once when remember-MFA is on.
  - This applies to number match and to the verification-code page, on `login.microsoftonline.com` only.
  - The tick happens before the number is announced or a code is asked for.
  - A box that is already checked is left alone.
- Remember-MFA is `setup` option 2 or 3. The default is option 1, which is off.
  - It is saved as `rememberMfa` in `config.json`.
  - `D2L_REMEMBER_MFA` overrides it either way. The order is env, then `config.json`, then `false`.
- This is opt-in and off by default. Unless it is turned on, the box is left alone and the outcome is recorded as `off`.
- The window length is the tenant's setting. A tenant that never shows the box keeps asking.
- A sign-in that fails after Entra renewed its cookies still saves the browser state, when those cookies are strictly newer than the saved ones.
  - Any other failure leaves the saved state untouched.
- `get_server_info` reports `microsoftSession`. It has these fields:
  - `staySignedIn` and `staySignedInExpires`.
  - `rememberMfa`, with the values `ticked`, `already`, `absent`, `unknown`, or `off`.
  - `rememberMfaAt`.
  - `note`, a plain sentence. It says that staying signed in alone does not skip 2FA, and what the `rememberMfa` outcome means for it.
  - **Why:** users read "stay signed in" as "no 2FA" (#227).
- The summary is read from `microsoft-session.json`, which holds no cookie values. It sits beside the browser state.
- The `microsoftSession` field is left out when no browser state is saved.

## Authenticator key (automatic codes)

- This is opt-in per account. `setup` option 3 takes an authenticator setup key or an `otpauth://` URI.
- `saveSecureConfig` (`src/utils/secure-config.ts`) normalises the key and stores it in the native credential store, under a `totp:`-prefixed account.
  - It is never written to `config.json`. `saveConfigStore` throws on it, as it does for a password.
- `loadConfig` reads it back as `totpUri` whenever a username is configured.
- `D2L_TOTP_SECRET` overrides the stored value.
  - It is documented as weaker, because it lives in the process environment and not in the OS keychain.
- An unreadable credential store is treated as "no enrollment". It is not a startup failure (`src/utils/config.ts`).
- With `totpUri` set, the Entra MFA loop clicks "Use a verification code".
  - If that control is missing, it tries "sign in another way" or "I can't use my ... right now".
  - Each control is tried at most once per login.
- It verifies the account Microsoft is showing before it types anything.
- It submits an RFC 6238 code that it generates locally.
  - It waits out the rest of the period rather than submit a code with under five seconds of life (`MIN_CODE_LIFETIME_S`).
  - It never resubmits a rejected code.
- The gate is the identity provider and the challenge on screen. It is never a school URL.
  - It never engages off `login.microsoftonline.com`.
  - It never engages after a Duo challenge.
  - It never engages on Microsoft's passwordless approval view.
  - One school flow answers its own code page with the same key: Utrecht (`src/auth/uu-sso.ts`), whose Solis-ID identity provider is NetIQ, not Microsoft.
    - It types the password only on `https://login.uu.nl` and the code only on `https://mfa.uu.nl`, checking the exact HTTPS origin of the document that owns each input before filling it.
    - It waits out a code with under five seconds of life and never resubmits a rejected code.
    - **Why:** UU's Brightspace never reaches Microsoft, so the Entra loop could not answer it, and the default flow stopped at "password submit button did not appear" (seen live 2026-12-03).
- If Entra offers no way to reach a code within 30 seconds (`AUTOMATIC_FALLBACK_MS`), the login falls back to the ordinary announce-and-approve path.
- Fifteen seconds in (`AUTOMATIC_PENDING_NOTICE_MS`), the flow reports progress.
  - It prints `AUTH_AUTOMATIC_PENDING` on the auth child's stdout (`AUTOMATIC_PENDING_MARKER`).
  - It writes a `{"kind":"automatic"}` challenge into the lock directory, so other processes can relay it.
  - A tool call receives this as the `automaticPending` failure kind. There is no phone approval to request.
  - Grade reads report the local attempt's elapsed time at observation when known, measured monotonically from spawning the owned child. A relayed owner has no locally measured attempt age. This is distinct from the 55-second budget for each auth call and its polling windows of up to 45 seconds.
  - For unattended grade reads, retry the same call now at most once, alone, while the attempt is running. If it is still pending, keep readable grades, report unread courses and pause rather than retrying indefinitely or starting an automatic `sign_in`. A retry returning the requested data without pending is the result to use. Follow a different status if one appears.
  - A relayed lock disappearing does not prove a usable session: the API client rechecks it. A residual 401 in a grade read gives the existing authentication-expired guidance, not a claim that sign-in is ongoing. **Why:** #674 reported repeat pending grade reads without a successful response.
- A failed automatic sign-in records the same MFA cooldown.
- Dev mode logs `mfa_method_selected` and `mfa_code_submitted`. It never logs the code or the seed.
- **Security:** the seed beside the password collapses two factors into one on that machine.
  - It still defeats a remote attacker who holds only the password.
  - It defends against nothing already running as that user.
  - That is why it ships off by default.

## Fewer 2FA prompts (the setup question)

- `setup` asks one multiple-choice question: "How often do you want to approve sign-ins on your phone?"
- The question comes right after the MFA-method question.
- The choices are:
  - **1, every time.** This is the default and the safest.
  - **2, remember this computer.** It sets `rememberMfa` (`D2L_REMEMBER_MFA` overrides it), and ticks Microsoft's "Don't ask again" box.
  - **3, this computer answers Microsoft's code requests itself.** It uses a saved authenticator key from the OS keychain, or `D2L_TOTP_SECRET`. The server types the 6-digit code. It also sets `rememberMfa` to true.
- Options 2 and 3 are opt-in. Neither is for a shared computer.
- Option 3 only helps when Microsoft asks for a code. Otherwise sign-in falls back to the phone.
- The steps for getting the key are in [the sign-in guide](../sign-in.md#fewer-2fa-prompts). They start at `https://mysignins.microsoft.com`.
- Send users to that guide. Do not re-explain the steps.
- To turn it on, rerun `setup` and pick 2 or 3. To turn it off, rerun `setup` and pick 1.
- The wording and the question live in `src/utils/two-factor-shortcuts.ts`.
  - `askShortcutQuestion` drives the question through a small `ShortcutIO`, so it can be tested.
  - `setup`, the MFA tip and `doctor` all share this file.
- If a key is saved and the user picks 1 or 2, `setup` asks "Remove the saved authenticator key from this computer? (yes/no) [yes]".
  - On yes, the key is deleted after the config is saved (`deleteStoredTotpUri`).
- Picking 3 with no key saved shows a short how-to, then the hidden key prompt.
  - Enter with no key saves option 2, and `setup` says so.
- With a key already saved, an explicit 3 offers a replacement. Enter keeps the key.
- On a rerun, `setup` prints "Currently: N" and makes that choice the Enter default.
- A key saved without remember-this-device keeps remember off on Enter.
- The question is asked for every school and every mode. There is no per-school gating, because whether a code can be typed is known only at sign-in time.
  - `askShortcutQuestion` takes an `applicable` pair. It renumbers or skips the question if that ever changes.
- The key is never printed.
- **MFA tip:** a pending MFA approval message (`mfaPending` in `src/tools/tool-helpers.ts`) ends with one line.
  - The line reads "Tip for the user: to be asked less often, rerun setup", with the docs link.
  - It appears only when both options are off.
  - It is never added when either option is on, to a duplicate in the same batch, or to any other failure kind.
- `src/index.ts` records the state at startup with `setActiveShortcuts`. Until then, no tip is shown.
- `doctor` prints one line after its checks: `2FA shortcuts: remember this device on/off, authenticator key saved/not saved`.
  - The line is informational. It never changes the exit code.
  - When both options are off, it adds the docs link.
  - It checks only that a key exists, and never reads the key into its output.
  - If the credential store cannot be read, it says "not checked".

## Passwordless (shelved)

- Passwordless sign-in is shelved.
- `setup` no longer asks about it. It always saves a password.
- `setup` drops a `passwordless` value that was carried over in `config.json`.
- Only `D2L_PASSWORDLESS` turns it on. A hand-edited `passwordless` value in `config.json` also does. The order is env, then `config.json`, then `false`.
- When it is on:
  - `loadConfig` reads no saved password.
  - The default Entra flow counts a username alone as credentials. It submits only the username.
  - It waits on Microsoft's passwordless approval view as an MFA challenge. It does not click through to the password page.
  - The view is recognised by the "Use your password instead" link or the `#idRemoteNGC_*` markers.
  - It announces its number the same way as number match.
- A password page in this mode fails at once. The error names `D2L_PASSWORDLESS`.
- Every sign-in then needs a phone approval. This mode is for interactive use only.

## Visible browser mode

- Visible mode applies to the manual `auth` command.
  - Its window stays open for up to five minutes (`VISIBLE_LOGIN_TIMEOUT_MS`).
  - It does so when automatic credential handling is unavailable, or when the identity provider needs direct interaction.
- Automatic recovery started by `AuthRunner` runs headless. The exception is when `D2L_HEADLESS` is set explicitly.
  - The runner sets `D2L_HEADLESS` to true before the inherited environment, so an explicit value wins (`src/auth/auth-runner.ts`).
- Rerunning `setup` keeps the existing hidden or visible preference as the default choice.
- The manual command is:

```bash
npx -y brightspace-mcp-server@latest auth
```

- A visible window requested by `sign_in` goes through `requestVisibleBrowser`. See [The `sign_in` tool](#the-sign_in-tool).

## The `sign_in` tool

- `sign_in` (`src/tools/sign-in.ts`) is the only way an AI app can start a sign-in.
  - **Why:** before it, recovery ran only as a side effect of another tool getting a 401.
  - The documented fix for a first sign-in was to open a window. A window was reachable only through a CLI flag or `D2L_HEADLESS`.
  - Neither can be set from a chat, so an assistant could only tell the user to run a terminal command.
- It reads the saved session first, with `TokenManager.getToken` and `isValid`.
  - If the session is valid, it returns without starting anything.
  - So calling it speculatively costs the user no MFA approval.
  - Otherwise it calls `AuthRunner.run()` with `userRequested`, which skips the [missed-prompt pause](#cooldown-after-a-missed-prompt).
- Window rule when `visible` is left out:
  - A window opens exactly when the school's sign-in flow reports no credentials.
  - The test is `createSSOFlow(config).hasCredentials()`. It is true for a username plus a saved password, or for Purdue's passwordless mode.
  - **Why:** a headless sign-in with nothing to sign in with can only wait and time out.
- `visible: false` with no credentials is refused outright. The answer is `NEEDS_PASSWORD_FOR_HEADLESS`, so the timeout is not spent.
- A window is requested with `AuthRunner.requestVisibleBrowser()`.
  - It sets `D2L_HEADLESS=false` on the next child the runner starts.
  - It is one-shot.
  - It is placed after `...process.env`, so an explicit request wins over an inherited value.
  - It is opt-in, because background recovery must never open a browser over the user's work on its own.
- A call that joins a sign-in already in flight keeps that sign-in's mode. So `busy()` is checked before a window is promised.
- A window is for the user's own hands only. That means no saved password, or the user asks to see one.
  - The `visible` description and the failure answers say never to pass `visible: true` after a `transport`, `stuck` or `timeout` failure.
  - **Why:** the saved password is typed in the background, so a window adds nothing.
- When a window opens, the answer says why: it was requested, or no password is saved.
- A requested window that joined a running sign-in says that no window was opened.

## Failure kinds and exit codes

The exit codes come from `src/auth/auth-exit-code.ts`. The kinds come from the `failures` table in `src/auth/auth-runner.ts`.

| Exit code | Kind | Notes |
|-----------|------|-------|
| 0 | signed in | The normal exit. No failure code is set. |
| 1 | `failed` | Also any code the server does not recognise. |
| 2 | `busy` | `AUTH_IN_PROGRESS`. It becomes `mfaPending`, `automaticPending` or `inProgress` when a challenge was seen or relayed. |
| 3 | `cooldown` | `AUTH_COOLDOWN`. |
| 4 | `unsupported` | `AUTH_UNSUPPORTED`. It becomes `mfaHeld` when a held prompt was seen. |
| 5 | `secureStorage` | `NativeCredentialStoreError`. |
| 6 | `transport` | `AUTH_TRANSPORT`. |
| 7 | `cooldown` | An MFA approval was not completed (`MfaApprovalError`). |
| 8 | `browserInstall` | Chromium is missing and could not be restored. |
| 9 | `dependencyMissing` | Playwright's package code is missing. |
| 10 | `stuck` | `AUTH_STUCK`. |

- The kinds `mfaPending`, `automaticPending`, `inProgress`, `cancelled` and `timeout` have no exit code of their own. The server sets them itself, and the tool answers them.
- Each `AuthFailureKind` maps to its own answer. The answer names the next step. The text is in `src/tools/tool-helpers.ts`.
- `cooldown`, `mfaHeld` and `mfaPending` say that waiting is the fix.
- `mfaPending` and `automaticPending` are not marked as errors. **Why:** a prompt awaiting approval is progress, not a failure.
- The full message for each kind is in [What each sign-in message means](../troubleshooting.md#what-each-sign-in-message-means). The exit codes a person sees are listed in [Commands: auth](../reference/cli.md#auth).

**Where each kind comes from**

Each kind's answer text is its entry in `AUTH_FAILURE_GUIDANCE` in `src/tools/tool-helpers.ts`. The cause is set here:

- `mfaPending`: `mfaPendingFailure` in `src/auth/auth-runner.ts`. The batched answer is `mfaAlreadyReported` in `src/tools/tool-helpers.ts`.
- `mfaHeld`: `MFA_HELD_TEXT` and `HELD_RETRY_MS` in `src/auth/purdue-sso.ts`, and `mfaHeldFailure` in `src/auth/auth-runner.ts`.
- `automaticPending`: `automaticPendingFailure` in `src/auth/auth-runner.ts`.
- `inProgress`: `inProgressFailure` in `src/auth/auth-runner.ts` handles both a call reaching its time budget and a sign-in relayed from another process.
- `cancelled`: `cancelledFailure` in `src/auth/auth-runner.ts`, and `src/tools/sign-out.ts`.
- `cooldown`: `src/auth/auth-cooldown.ts`, and the `recordMfaFailure` call in `src/auth/browser-auth.ts`.
- `timeout`: `watchAttention` and `AUTH_TIMEOUT_MS` in `src/auth/auth-runner.ts`. When nobody was waiting on the sign-in, `watchAttention` kills the process at once and records no cooldown.
- `busy`: `AuthenticationInProgressError` in `src/auth/auth-lock.ts`.
- `unsupported`: `UnsupportedAuthenticationError` in `src/auth/sso-flow.ts`.
- `secureStorage`: `NativeCredentialStoreError` in `src/auth/credential-store.ts`.
- `transport`: `BrowserAuthTransportError` in `src/auth/browser-auth.ts`.
- `stuck`: `BrowserAuthStuckError` in `src/auth/browser-auth.ts`, and `retryableStuck` in `src/auth/auth-runner.ts`.
- `failed`: the `failures` table in `src/auth/auth-runner.ts`.
- `browserInstall`: `PLAYWRIGHT_INSTALL_HINT` in `src/utils/browser-install.ts`.
- `dependencyMissing`: `dependencyRepairHint` in `src/utils/browser-install.ts`.
- The other `sign_in` and `sign_out` answers: `ALREADY`, `ENV_CREDENTIAL`, `NO_RUNNER`, `NEEDS_PASSWORD_FOR_HEADLESS` and `WINDOW_*` in `src/tools/sign-in.ts`, and `IN_PROGRESS` in `src/tools/sign-out.ts`.

**transport and stuck**

- `transport` (exit 6) is a real network or server failure. Examples are DNS failure, a refused connection, HTTP 5xx or 429, and a dead browser.
  - The saved session is kept.
  - The answer says to call `sign_in` once more, without `visible`.
  - A window opens by itself only when no password is saved.
- `stuck` (exit 10) is `BrowserAuthStuckError`. It is a subclass of `BrowserAuthTransportError`, with code `AUTH_STUCK`, in `src/auth/browser-auth.ts`.
  - Brightspace answered, but the school's sign-in page never settled on anything the flow could act on, within the silent-SSO budget.
  - The answer says "call sign_in again — no window is needed".
- A page that navigates while it is being read is "not ready yet", not a failure.
  - Playwright errors such as "Execution context was destroyed", "Cannot find context", or "frame was detached" make the server poll again.
  - The session check after a sign-in reads the page that arrived once more before it gives up (`NAVIGATION_RACE` in `src/auth/browser-auth.ts`).
- `AuthRunner` retries a `stuck` child once by itself. It does this only if that child never showed a number, an automatic-code notice, or a held prompt.
  - **Why:** a retry must never send a second MFA prompt.
- Exit codes live in `src/auth/auth-exit-code.ts`.
- Terminal `auth` keeps its explicit retry advice for exits 6 and 10, but does not suggest updating saved credentials with `setup`: neither failure tells us the credentials are wrong.
- The `Authentication failed:` line in `src/auth-cli.ts` is followed by one `caused by:` line per cause.
  - Each cause is its first line, with URLs cut to their origin (`src/auth/error-cause.ts`).


## Signing out

Use `sign_out` only when the user asks to sign out, or asks to cancel a waiting sign-in. Never call it on your own to recover from an error.

- The user can run this command instead:

```bash
npx -y brightspace-mcp-server@latest auth --logout
```

**What `auth --logout` deletes**

- It resolves the session folder the way sign-in does.
  - `D2L_SESSION_DIR` is used if it is set.
  - Otherwise the configured or default `~/.d2l-session` is used.
  - It adds `accounts/<account-hash>/` only when a username is configured.
- It deletes these files in that folder: `session.json`, `storage-state.encrypted.json` and `microsoft-session.json`.
- It also deletes a plaintext `storage-state.json` if an old install left one.
- It prints the names of the files it removed.
- The next tool call, or `auth`, does a full sign-in.

**What it keeps**

- It never touches the saved password.
- It never touches `config.json`.
- It never touches any authenticator or credential-store entry. The session encryption key stays and is reused.
- It never touches other accounts' directories.
- It never touches the MFA cooldown record.

**Scope**

- Local sign-out does not log out of Microsoft or Brightspace on their servers. The [CLI scope rules](../reference/cli.md#auth) also let a terminal user select everywhere from the unflagged command. See [Signing out everywhere](#signing-out-everywhere) for what that wider scope adds.
- Every MCP server already running on this computer notices on its next request.
  - Before it uses its in-memory token or a cached response, it checks that `session.json` still exists.
  - A deleted file means signed out.
- Two exceptions:
  - A server started with `D2L_ACCESS_TOKEN` or `D2L_SESSION_COOKIE` is never signed out by a deleted file. It has no saved session.
  - A server older than this check keeps its in-memory token and cached answers, up to about an hour, which is the token lifetime.
- A user on an old version should quit and reopen their AI app.

**Stopping a background sign-in first**

- Before deleting, it stops a background sign-in that an AI app started for this session. It does this the same way `sign_out` does (`stopAutomaticSignIn`).
- It says so, and mentions the 5-minute wait for a new prompt.
- It stops only a verified `auth-cli.js --automatic` owner. It never does this on Windows.
- It holds the sign-in lock while it deletes. It never takes over a running sign-in.

**Exit codes for `auth --logout` (`runLogout` in `src/auth/logout.ts`)**

- If a sign-in it cannot stop is in progress, it deletes nothing, says so, and exits 2. A terminal `auth` run is one case. Any sign-in on Windows is the other. Exit 2 is the code `auth` uses for the same case.
- With nothing to clear, it says so and exits 0.
- With `--everywhere`, a server sign-out it could not confirm exits 1, after the local files are deleted.
- Any other failure exits 1.

**Choosing the scope (`chooseLogoutScope`)**

- `--this-computer` or `--everywhere` picks the scope. Both together print the usage line and exit 2.
- With neither flag, and stdin and stdout both a terminal, it asks "Sign out of Brightspace on this computer only, or everywhere?" An empty answer means this computer only.
- With neither flag and no terminal, it asks nothing and prints exactly what it printed before the flags existed. **Why:** scripts and AI agents run it without a terminal and must not hang or see new output.

**`sign_out` (`src/tools/sign-out.ts`)**

1. It cancels a sign-in that is still waiting on MFA. There are two kinds of sign-in it can cancel.
   - This server's own sign-in, through `AuthRunner.cancel()`.
     - It SIGKILLs the child, its Chromium descendants, and its process group.
     - The MFA loop's failure path never runs, so no cooldown is recorded.
     - Every call waiting on that sign-in gets a `cancelled` error at once. This holds for calls here and for calls behind the shared HTTP server.
     - Those calls do not ride out the 5-minute window.
   - Another server process on this computer, through `stopAutomaticSignIn`.
     - Only a live owner is stopped. Its lock mode must be `automatic`, and `ps` must show its command line as an `auth-cli.js --automatic` child.
     - **Why:** so a reused PID is never killed.
     - This check is unavailable on Windows, so nothing is stopped there.
     - That other server answers its own waiting calls `cancelled`, because its child closed on SIGKILL.
     - A caller relaying a sign-in whose owner died gets `cancelled` too.
     - The dead owner's lock is reclaimed by the deletion that follows. The next tool call starts a new sign-in at once.
2. A cancelled sign-in does not get a new prompt sooner. See [Microsoft's held prompt](#microsofts-held-prompt).
3. A terminal `auth` run (lock mode `explicit`) is never cancelled.
4. It calls `clearSavedSession(config.sessionDir)`.
5. It calls `apiClient.clearCache()` and `tokenManager.forgetSession()`. The second drops this process's in-memory token and touches no files.
6. It answers in plain text, not JSON. With `scope: "everywhere"` it also ends the session on the server, as in [Signing out everywhere](#signing-out-everywhere), and adds `structuredContent`.
7. A call without `scope`, and `scope: "this_computer"`, give the same answer as before `scope` existed. **Why:** [STABILITY.md](../../STABILITY.md) forbids repurposing an existing call. The tool description tells the agent to ask the user and always pass `scope`.

**`sign_out` answers**

- A cancelled sign-in is reported first. The text begins "Cancelled the Brightspace sign-in that was waiting for approval".
  - Then comes either the sign-out report, or "There was no saved session to remove."
  - It also says that the next question can take up to 5 minutes to show a new number.
- Signed out: it lists the files removed and what was kept.
  - It says other Brightspace apps on this computer are signed out, and sign in again from scratch on their next question.
  - It says a saved password or authenticator key can make that sign-in finish with little or no approval.
- Already signed out: there was no saved session.
- Cannot cancel: the lock is still held after cancelling, for example by a terminal `auth` run.
  - Nothing is deleted. Ask again after it finishes.
  - This is not flagged as an error.
- `D2L_ACCESS_TOKEN` or `D2L_SESSION_COOKIE` is in use: nothing is deleted. Remove the setting from the client config or `.env`.
- A file that cannot be deleted, `session.json` included: the answer is `isError`. It names the file and says to try again.
- Any other failure: the answer is `isError`, with fixed text and no raw error. The detail goes to the log.

`auth --logout` cancels the same way for a background sign-in that another app started. It has no server of its own to cancel.

### Signing out everywhere

`sign_out` with `scope: "everywhere"` and `auth --logout --everywhere` share `src/auth/sign-out-everywhere.ts`. They do everything the local sign-out does, in this order:

1. Read the saved session with `SessionStore.peek()`, before anything is deleted. `peek()` never creates a key. A session that cannot be read becomes `not_confirmed`, so the local sign-out still runs.
2. Run the local sign-out above. If a sign-in that cannot be cancelled holds the lock, nothing is deleted and no request is sent.
3. Send `GET /d2l/logout` to the configured school's origin, with only the saved session's `cookieHeader`. A session saved for a different origin is never sent.
4. Ask `/d2l/home` with the same cookies (`fetchXsrfToken`). The session counts as `ended` only when Brightspace answers as signed out. Any other answer is `not_confirmed`, with the reason in words.
5. Give the Microsoft Security info page, `https://mysignins.microsoft.com/security-info`, for signing the school account out on other devices. This server cannot do that for the user.

No scope deletes the saved password, the authenticator key, the session encryption key or `config.json`. **Why:** maintainer decision, 2026-12-02 (PR #515).

"Could not confirm" is never "signed out". A failed or unconfirmed server step still finishes the local sign-out, and the answer says plainly that the session may stay valid on the server until it times out.

**What is unverified**

- D2L documents no `/d2l/logout` route, and no live school has confirmed that it ends the session. That is why only the `/d2l/home` check can turn the result into `ended`.
- Ending the Brightspace session does not end the school's own sign-in. D2L's SAML sign-in has no Single Logout, so a Brightspace logout leaves the identity provider signed in ([D2L community: SSO restricting complete logout](https://community.d2l.com/brightspace/discussion/5924/sso-restricting-complete-logout)).
- Microsoft documents the Security info page ([combined security information registration](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-registration-mfa-sspr-combined)). Its "Sign out everywhere" option is confirmed only by school help pages, such as [UWM's](https://kb.uwm.edu/79765).
- Not every school signs in through Microsoft. The answer offers the link only "if your school signs you in through a Microsoft sign-in page", and sends everyone else to their school's IT help desk.

## Browser-free sign-in

Two opt-in environment variables skip the Playwright browser entirely. They suit Docker, headless Linux, WSL without a display, or a tenant whose MFA requires a hardware key. Neither changes anything for a user who does not set them.

- **`D2L_ACCESS_TOKEN`** is a pre-issued Bearer token. It is an admin-issued Valence token, or one minted by a TA script. It is used directly on every request.
- **`D2L_SESSION_COOKIE`** holds the `d2lSessionVal` and `d2lSecureSessionVal` cookies copied from a logged-in browser.
  - It accepts the cookie-header form, `"d2lSessionVal=...; d2lSecureSessionVal=..."`. Extra cookies are fine, and either order works.
  - It also accepts just the two values, separated by a semicolon: `"<d2lSessionVal>;<d2lSecureSessionVal>"`.
  - It is sent on every request through the client's existing cookie auth, with the `cookie:` prefix in `D2LApiClient.buildAuthHeaders`.
  - It is not minted into a Bearer JWT. **Why:** minting needs an XSRF token, which only a live browser page can produce. A pasted cookie never carries one.

**Precedence**

- `D2L_ACCESS_TOKEN` beats `D2L_SESSION_COOKIE`. Both beat the normal stored-credential browser flow.
- Both are validated at config load (`src/utils/config.ts`), whichever one wins.
  - **Why:** a typo in the losing variable still fails loudly at startup, rather than falling back silently.

**Validation**

- Both values are rejected at config load. They are not trimmed or ignored.
  - The rejection applies if a value contains a CR, an LF, or a NUL character.
  - It also applies if a value has leading or trailing whitespace.
- Neither value is ever logged. The redaction rules are in `src/utils/logger.ts`.

**No renewal, by design**

- A token built from either variable is returned by `TokenManager.getToken()`.
  - It carries a far-future `expiresAt`, because there is no real expiry to track.
  - Its `source` is `"env"`.
- Only Brightspace can end it. When Brightspace answers 401, `TokenManager` returns `null` instead of the rejected value.
- `D2LApiClient` then throws an error that tells the user to paste a fresh cookie or token.
- It never starts `AuthRunner` or `auth-cli`, because there is no stored credential to drive a browser login from.
- `src/index.ts` wires up `AuthRunner` and the normal "session expired" message only when neither variable is set.
