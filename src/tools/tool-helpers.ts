/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { CallToolResult } from "@modelcontextprotocol/server";
import { ZodError } from "zod";
import { ApiError, RateLimitError, NetworkError } from "../api/index.js";
import { CredentialRejectedError, TokenRefreshError } from "../api/errors.js";
import { approvalStep, AuthProcessError, automaticPendingElapsedMs, claimChallengeInstructions, type AuthFailureKind } from "../auth/auth-runner.js";
import { log } from "../utils/logger.js";
import { AUTH_COMMAND, SETUP_COMMAND } from "../utils/commands.js";
import { dependencyRepairHint, PLAYWRIGHT_INSTALL_HINT } from "../utils/browser-install.js";
import { getUpdateNotice } from "../utils/update-checker.js";
import { mfaShortcutTip } from "../utils/two-factor-shortcuts.js";
import {
  DownloadError,
  isSafeDetail,
  type DownloadFailureKind,
} from "../utils/download-errors.js";
import { tagErrorKind, withErrorKind, type ErrorKind } from "../utils/error-kind.js";
import { failureReason } from "../utils/diagnostics.js";
import { currentUsage } from "../utils/dev-activity.js";

/**
 * What an agent must do to find what is new or missing from a student's saved
 * files. Shared by every tool description that mentions pulling or syncing,
 * because the agent reads only tool text.
 * Why: a file uploaded weeks before release and un-hidden later keeps its old
 * lastModified, so a modifiedSince filter missed a homework PDF.
 */
export const FIND_NEW_FILES_GUIDANCE =
  "To find what is new or missing from the student's saved files (\"pull from Brightspace\", \"what don't I have yet\"), call get_whats_new (what the instructor released that the student has not saved): it compares the course's content topics by topic id with what download_file and download_course_files saved, then download each listed topic with download_file (topicId). Never conclude a file is absent or not new from get_course_content's modifiedSince: an instructor can upload a file weeks before releasing it, and releasing it does not change its lastModified.";

/**
 * Append an available-update notice to an already-built content array and
 * wrap it as a CallToolResult. This is the one place an update notice can
 * reach a user regardless of which tool (or which response mode within a
 * tool) they happen to hit, and it is throttled inside getUpdateNotice so a
 * busy session is not spammed. `toolResponse` and any hand-built multi-block
 * result (e.g. download_file's inline mode) both funnel through here so
 * neither path can silently drop the notice.
 */
export function withUpdateNotice(content: CallToolResult["content"]): CallToolResult {
  const notice = getUpdateNotice();
  if (notice) content.push({ type: "text", text: notice });

  return { content };
}

/**
 * A plain-text answer, as the sign-in tools give: prose a model relays to the
 * user, not a JSON envelope to read fields out of. Carries the update notice
 * like every other response.
 */
export function textResponse(message: string, isError = false): CallToolResult {
  const result = withUpdateNotice([{ type: "text", text: message }]);
  return isError ? { ...result, isError: true } : result;
}

/**
 * Wrap data as MCP-compatible tool result.
 *
 * Every tool returns through here, which makes it the one place an update
 * notice can reach a user regardless of which tool they happen to call. The
 * notice is appended as a separate content block so content[0].text stays a
 * pure JSON document for anything parsing it.
 */
export function toolResponse(data: unknown): CallToolResult {
  return withUpdateNotice([
    {
      type: "text",
      text: JSON.stringify(data),
    },
  ]);
}

/**
 * Wrap data as an MCP-compatible tool result, with a notice appended as a
 * second content block.
 *
 * Some callers already depend on content[0] being a specific shape (a bare
 * array, for instance) and must not see that shape change just because there
 * is something to tell the user — a pending sign-in, say. This keeps
 * content[0] exactly what toolResponse(data) alone would have produced and
 * puts `notice` in content[1], ahead of (and separate from) any update notice
 * toolResponse would itself append.
 */
export function toolResponseWithNotice(data: unknown, notice: string): CallToolResult {
  const result = toolResponse(data);
  result.content.push({ type: "text", text: notice });
  return result;
}

/**
 * Wrap error message as MCP-compatible tool result
 */
export function errorResponse(message: string, kind?: ErrorKind): CallToolResult {
  const result: CallToolResult = {
    content: [
      {
        type: "text",
        text: message,
      },
    ],
    isError: true,
  };
  // The dev activity log records the category, never the message.
  return kind ? tagErrorKind(result, kind) : result;
}

/**
 * What to tell the user for each way an automatic sign-in can fail.
 *
 * Authentication is the one failure mode where "an unexpected error occurred"
 * costs the user a fix they could apply themselves, and it now happens inside
 * an ordinary tool call rather than in a dedicated auth step. The text is
 * keyed off AuthProcessError.kind, a closed set this package assigns itself;
 * nothing is derived from the caught message, so a child process cannot put
 * words in the response. The full error still goes to the log.
 */
/**
 * Issue #199: a client running calls in a parallel batch can hold the answer
 * carrying the number until the whole batch finishes, and the user never sees
 * it in time. Ask the model to relay it on its own and call one tool at a time.
 */
const MFA_SOLO_CALL =
  "Don't run other Brightspace calls in parallel until the sign-in completes: a batched " +
  "answer can reach the user too late to approve. Make one call at a time.";

/**
 * What a retry does to the prompt on the user's phone. Without this a model
 * filled the gap itself, telling a user that a call timing out would make the
 * server send a new push: the retry joins the background sign-in instead, and
 * only a sign-in that is cancelled (sign_out) or left alone for ABANDON_MS
 * (auth-runner.ts) is replaced.
 */
const MFA_SAME_PROMPT =
  "Calling again doesn't send a new prompt, and neither does a call timing out: the sign-in " +
  "keeps waiting, for up to 5 minutes, on the prompt already sent.";

/** Entra number match only: purdue-sso.ts asks for another request when one expires or is denied. */
const MFA_NEW_NUMBER =
  "If Microsoft's number expires or is denied, the sign-in asks Microsoft for a new one by itself " +
  "and the next answer shows it, with its own 5 minutes to approve (at most twice, so a sign-in can run up " +
  "to 15 minutes in all); always give the user the latest number.";

/**
 * Why a missed prompt cannot be skipped. Microsoft keeps a prompt open for up
 * to 5 minutes and refuses another for the same account until then
 * (UserAuthFailedDuplicateRequest, seen live on Purdue's tenant 2026-10-25),
 * so cancelling the sign-in only throws away the one that could finish.
 */
const MFA_NO_FASTER =
  "Cancelling the sign-in (sign_out) doesn't get one sooner: Microsoft sends no other prompt to " +
  "this account until the one already sent expires, up to 5 minutes after it was sent.";

const AUTH_FAILURE_GUIDANCE: Record<AuthFailureKind, string> = {
  browserInstall: PLAYWRIGHT_INSTALL_HINT,
  dependencyMissing: dependencyRepairHint(),
  busy: "A sign-in is already running in another process. Let it finish, then try again, " +
    `or run \`${AUTH_COMMAND}\` in a terminal (from your home folder) to take over that background attempt.`,
  cooldown:
    "Automatic sign-in is paused because an MFA prompt went unanswered; the pause ends 5 minutes " +
    "after that prompt was missed. Until then other tool " +
    "calls send no prompt and return this message; after that, the next call starts a new sign-in " +
    "and sends a new prompt. " +
    "To sign in now, call sign_in: it sends a new prompt despite the pause. Call it for that " +
    "only when the user asks to sign in or says they are ready to approve, never as an automatic retry. " +
    `If sign_in cannot finish, run \`${AUTH_COMMAND}\` in a terminal (from your home folder); it shows the number to enter.`,
  unsupported:
    "This login needs something your AI client cannot supply, usually a code from an "
    + "authenticator app. " +
    `Run \`${AUTH_COMMAND}\` in a terminal (from your home folder) and sign in there.`,
  secureStorage:
    "The operating system credential store is locked or unavailable, so the saved " +
    "password could not be read. Unlock your keychain or keyring, then try again. " +
    "On a Mac, choose Always Allow when Keychain asks: a one-time Allow can make later sign-ins fail.",
  transport:
    "Brightspace could not be reached to sign in. The saved session was kept. " +
    "Call sign_in once more without visible; forcing a browser window does not help. " +
    "If it fails again, ask the user to check their connection and try again in a few minutes.",
  stuck:
    "Sign-in got stuck on the school's sign-in page and stopped; the saved session was kept. " +
    "Call sign_in again — no window is needed.",
  timeout:
    "The sign-in did not finish in time, usually a missed MFA prompt, and has stopped: the prompt it " +
    "sent no longer works. The next call starts a new sign-in, or says automatic sign-in is paused. " +
    "Don't open a window to retry; a window does not skip the prompt. " +
    `Run \`${AUTH_COMMAND}\` in a terminal (from your home folder) to complete it with the number visible.`,
  failed:
    `The sign-in did not complete. Run \`${AUTH_COMMAND}\` in a terminal (from your home folder) to see why, ` +
    `or \`${SETUP_COMMAND}\` if your saved school or username is wrong.`,
  automaticPending:
    "Brightspace sign-in is answering its own verification code from the saved authenticator " +
    "enrollment. No phone approval is being requested, so don't ask the user to approve anything. " +
    "Call this tool again right away: the next call joins the same sign-in and returns the result " +
    "as soon as it completes.",
  mfaPending:
    "Approve the sign-in request on your phone (Microsoft Authenticator or Duo). " +
    "Tell the user that now, as text in your reply, before you make any other tool call: they " +
    "can't see tool results, and some apps show nothing until you write it. Then call this tool " +
    "again right away without waiting for them to " +
    "confirm: each call waits up to 45 seconds for the approval and returns the result as soon " +
    "as the sign-in completes. Keep calling until it succeeds or reports a different error. " +
    `${MFA_SAME_PROMPT} ${MFA_NO_FASTER} ${MFA_SOLO_CALL}`,
  cancelled:
    "The sign-in was cancelled before it finished (by sign_out, or its process was stopped), so " +
    "the prompt or number from it no longer works. Calling this tool again starts a new sign-in. " +
    "Microsoft keeps the cancelled prompt open for up to 5 minutes after sending it and sends this " +
    "account no other until then, so a new number can take that long; give the user the new number " +
    "when an answer carries one.",
  mfaHeld:
    "Microsoft is still holding an earlier sign-in prompt for this account (one that was missed, or " +
    "whose sign-in was cancelled) and won't send a new prompt until that one expires, up to 5 minutes " +
    "after it was sent. There is nothing to approve right now, and the earlier number no longer works. " +
    "The sign-in asks Microsoft again every minute. Tell the user that, then call this tool again " +
    "right away: each call waits up to 45 seconds and returns the new number as soon as Microsoft " +
    "sends it. If a prompt the user didn't start shows on their phone, they should deny it.",
  inProgress:
    "Brightspace sign-in is still starting in the background (opening the browser and the " +
    "school's login pages). Call this tool again right away: the next call picks up that " +
    "sign-in and returns the number to approve as soon as one appears. No prompt has been sent " +
    "yet, and calling again doesn't start a second sign-in. Don't ask the user to do anything yet.",
};

/**
 * mfaPending is the one kind whose guidance is partly dynamic: `numberMatch`
 * on AuthProcessError, unlike its `message`, is populated only from a
 * strictly `/^\d{1,3}$/`-matched marker the child process printed (see
 * auth-runner.ts MFA_NUMBER_MARKER) — a bounded, pre-validated value, not
 * arbitrary child output, so it is safe to interpolate here.
 *
 * The short answer for the other calls in a batch (issue #212) still carries
 * the number. **Why:** the call with the full text can reach the chat later
 * than this one, or not at all, and "another call has the number" left the
 * agent with nothing to tell the user (T3 Code, 2026-11-30).
 */
function mfaAlreadyReported(numberMatch: string | undefined): string {
  const step = numberMatch
    ? `${approvalStep(numberMatch)} within 5 minutes`
    : "Approve the sign-in request on your phone (Microsoft Authenticator or Duo)";
  return `${step}: Brightspace sign-in is waiting for that approval. Tell the user now, as text in your ` +
    "reply, before you make any other tool call. Another call, possibly in another open chat, has the " +
    "full instructions. Then make one Brightspace call at a time until the sign-in completes.";
}

const AUTOMATIC_ALREADY_REPORTED =
  "Brightspace sign-in is already in progress, answering its own verification code; another call, " +
  "possibly in another open chat, has the details. Retry this call once the sign-in completes. " +
  "Don't ask the user to approve anything.";

// For unattended grade reads, repeatedly asking for the same unread courses
// can hide partial results and outlast a recoverable attempt. Keep this advice
// specific to grades; the ordinary approval and sign-in paths are unchanged.
function gradeAutomaticMessage(error: AuthProcessError, full: boolean): string {
  const guidance = full
    ? "Brightspace sign-in is answering its own verification code. No phone approval is being requested. " +
      "A retry joins the same attempt while it is running; each auth call has a 55-second budget, with polls up to 45 seconds. " +
      "In an unattended run retry this grade call now at most once, alone. If still pending, keep readable grades, report unread grades and pause. " +
      "Do not call sign_in automatically. Use the retry result if it returns requested data without pending; follow a different status."
    : "Brightspace sign-in is already in progress, answering its own verification code. No phone approval. " +
      "Unattended: retry at most once now, alone; pause if pending. No auto sign_in. " +
      "Keep known grades; use nonpending result; follow new status.";
  const elapsed = automaticPendingElapsedMs(error);
  const seconds = elapsed === undefined ? undefined : Math.floor(elapsed / 1000);
  return seconds !== undefined && Number.isSafeInteger(seconds)
    ? `${guidance} Local sign-in elapsed at observation: ${seconds}s.`
    : guidance;
}

function authFailureMessage(error: AuthProcessError, context?: "grades"): string {
  const usage = currentUsage();
  if (usage) usage.authFailure = error.kind;
  // Another call in this parallel batch (which, behind the shared HTTP
  // server, may be another chat's) already carries the number and the
  // instructions (issue #212). Repeating them in every response made a batch
  // unreadable; one short line is enough for this call.
  if (error.kind === "mfaPending" && !claimChallengeInstructions(error)) return mfaAlreadyReported(error.numberMatch);
  if (error.kind === "automaticPending") {
    const full = claimChallengeInstructions(error);
    if (context === "grades") return gradeAutomaticMessage(error, full);
    if (!full) return AUTOMATIC_ALREADY_REPORTED;
  }
  if (error.kind === "mfaPending") {
    return withShortcutTip(mfaPendingMessage(error));
  }
  return AUTH_FAILURE_GUIDANCE[error.kind];
}

/** Appends the one-line "ask for 2FA less often" tip, when it applies (see two-factor-shortcuts.ts). */
function withShortcutTip(message: string): string {
  const tip = mfaShortcutTip();
  return tip ? `${message} ${tip}` : message;
}

function mfaPendingMessage(error: AuthProcessError): string {
  if (error.numberMatch) {
    return `${approvalStep(error.numberMatch)} within 5 minutes to finish signing in to Brightspace. ` +
      "Show the user that number now, as text in your reply, before you make any other tool call: " +
      "they can't see tool results, and some apps show nothing until you write it. Then call this " +
      "tool again right away without waiting for them " +
      "to confirm: each call waits up to 45 seconds for the approval and returns the result as " +
      "soon as the sign-in completes. Keep calling until it succeeds or reports a different error. " +
      `${MFA_SAME_PROMPT} ${MFA_NEW_NUMBER} ${MFA_NO_FASTER} ${MFA_SOLO_CALL}`;
  }
  return AUTH_FAILURE_GUIDANCE[error.kind];
}

/**
 * What to tell someone when a download fails.
 *
 * Same contract as AUTH_FAILURE_GUIDANCE: keyed off a kind this package
 * assigns, never off the caught message, so a Content-Disposition header or a
 * file body cannot put words in a tool response. The only value that crosses
 * from the remote side is a detected MIME type, and only after isSafeDetail
 * confirms it is a bare type token.
 */
const DOWNLOAD_FAILURE_GUIDANCE: Record<DownloadFailureKind, string> = {
  unsupportedType:
    "The file's format is not on the allowed download list. " +
    "Open it from Brightspace in a browser instead.",
  undetectableType:
    "The file's format could not be identified, so it was not saved. " +
    "This usually means Brightspace returned an error page instead of the file.",
  badFilename:
    "The name Brightspace gave this file cannot be used on disk. " +
    "Pass customFilename to choose one yourself.",
  pathTraversal:
    "The name Brightspace gave this file pointed outside the download " +
    "directory and was refused. Pass customFilename to choose one yourself.",
  tooLarge:
    "The file is larger than the download size limit. " +
    "Open it from Brightspace in a browser instead.",
  incomplete:
    "Download incomplete: the connection closed before the whole file arrived, so nothing was saved. " +
    "Try again.",
  empty:
    "The file is empty (0 bytes) on Brightspace, so nothing was saved.",
  diskFull:
    "The disk or the folder's storage limit is full. " +
    "Free up space or choose a different folder, then try again.",
  diskPermission:
    "This computer would not let the server write to that folder: permission was denied, or another program has it locked. " +
    "Choose a folder you can write to, such as ~/Documents/Brightspace, then try again.",
  readOnly:
    "That folder is on a read-only drive or share. " +
    "Choose a folder on a drive you can write to, then try again.",
  fileBusy:
    "Another program is using the file or folder right now. " +
    "Close it, wait a moment, then try again.",
  forbiddenDestination:
    "That folder is not an allowed place to save files: it is the home folder itself, a drive root, a hidden folder, a system folder, an application-data folder or a network path. " +
    "Choose a folder such as ~/Documents/Brightspace, or have the person who runs the server add the folder to D2L_DOWNLOAD_ROOTS.",
};

/** Safe message shared by failed downloads and partial attachment results. */
export function downloadFailureMessage(error: DownloadError): string {
  const detail = error.detail && isSafeDetail(error.detail) ? ` (detected type: ${error.detail})` : "";
  return `Could not save the file.${detail} ${DOWNLOAD_FAILURE_GUIDANCE[error.kind]}`;
}

/**
 * True when an error means the session itself is unusable, not that one
 * resource refused: a sign-in that failed or is still waiting on MFA, a 401
 * left over after re-authentication, or a token that could not be renewed.
 * Tools that tolerate per-route failures must not tolerate these, or a pending
 * sign-in reads as a successful empty result.
 */
export function isAuthUnavailable(error: unknown): boolean {
  return error instanceof AuthProcessError ||
    error instanceof TokenRefreshError ||
    (error instanceof ApiError && error.status === 401);
}

/**
 * Guidance for a tool that returned a *successful* envelope anyway, because
 * the sign-in blocking one or more of its routes is still being worked on in
 * the background (see isAuthUnavailable). Reuses the same per-kind wording
 * sanitizeError gives an AuthProcessError — including the dynamic MFA number,
 * when one is known — so a caller sees identical instructions whether the
 * tool reported isError or not; only the framing differs. Only call this once
 * isAuthUnavailable(error) is true; it has no fallback for other errors.
 */
export function authPendingNotice(error: unknown, context?: "grades"): string {
  if (error instanceof AuthProcessError) {
    return authFailureMessage(error, context);
  }
  currentUsage()?.diagnostic?.caught("auth", error);
  if (error instanceof TokenRefreshError) {
    return "Brightspace could not renew your session right now. Your saved login was kept. " +
      "Try again in a few minutes.";
  }
  // The remaining isAuthUnavailable case: a 401 ApiError left over after
  // automatic re-authentication was attempted and failed.
  return "Authentication expired. Auto-reauthentication was attempted but failed. " +
    `Please run \`${AUTH_COMMAND}\` in your terminal, then try again.`;
}

/** Grades can be unread even after a relayed lock disappeared without a usable session. */
export function gradeAuthReadNotice(error: unknown, subject: string): string {
  if (error instanceof ApiError && error.status === 401) {
    // A residual 401 is not evidence of an ongoing sign-in.
    return `Brightspace could not return ${subject}. ${authPendingNotice(error)}`;
  }
  const prefix = `Sign-in to Brightspace is still in progress, so ${subject} could not be fetched yet. `;
  if (error instanceof AuthProcessError && error.kind === "automaticPending") {
    return prefix + authPendingNotice(error, "grades");
  }
  return prefix + authPendingNotice(error) + " Call get_my_grades again once sign-in finishes.";
}

/**
 * A rejected pasted credential (D2L_ACCESS_TOKEN or D2L_SESSION_COOKIE) never
 * recovers by waiting, unlike a pending sign-in. Tools call this before
 * reporting "sign-in is still in progress", so the whole call fails instead
 * and sanitizeError tells the user how to replace the credential.
 */
export function throwIfCredentialRejected(error: unknown): void {
  if (error instanceof CredentialRejectedError) throw error;
}

/**
 * Sanitize errors for user-friendly messages
 *
 * SECURITY: Never include stack traces, raw API responses, or token values
 */
export function sanitizeError(error: unknown, context?: "grades"): CallToolResult {
  // Log full error to stderr for debugging (token redaction handled by logger)
  log("ERROR", "Tool error", error);
  if (!(error instanceof AuthProcessError)) currentUsage()?.diagnostic?.fail(failureReason(error));
  return withErrorKind(describeError(error, context), error);
}

function describeError(error: unknown, context?: "grades"): CallToolResult {

  // Authentication runs inside the tool call now, so its failures surface
  // here rather than from a dedicated auth tool. Checked first: the kind
  // carries guidance that the generic branches below would throw away.
  if (error instanceof AuthProcessError) {
    // A pending approval is not a failure, and the number has to be the first
    // thing the agent reads (T3 Code, 2026-11-30).
    if (error.kind === "mfaPending") return errorResponse(authFailureMessage(error));
    if (context === "grades" && error.kind === "automaticPending") {
      return errorResponse(`Grades could not be read yet. ${authFailureMessage(error, context)}`);
    }
    return errorResponse(
      `Could not sign in to Brightspace automatically. ${authFailureMessage(error)}`
    );
  }

  // Checked before NetworkError, which it extends: a token service that is
  // briefly down is not a dead internet connection, and the saved session
  // survives it.
  if (error instanceof TokenRefreshError) {
    return errorResponse(
      "Brightspace could not renew your session right now. Your saved login was kept. " +
      "Try again in a few minutes."
    );
  }

  // Map to user-friendly messages
  // Without this every validation failure lands in the generic fallback, which
  // is how a .doc download reported nothing more than "unexpected error".
  if (error instanceof DownloadError) return errorResponse(downloadFailureMessage(error));

  if (error instanceof ApiError) {
    if (error.status === 404) {
      return errorResponse(
        "Resource not found. The course or item may not exist, or you may not have access."
      );
    }
    if (error instanceof CredentialRejectedError) {
      return errorResponse(error.guidance);
    }
    if (error.status === 401) {
      // A stale install is a common cause of sign-in failing, so this is the
      // one error worth attaching the update notice to.
      const result = errorResponse(
        "Authentication expired. Auto-reauthentication was attempted but failed. " +
        `Please run \`${AUTH_COMMAND}\` in your terminal, then try again.`
      );
      const notice = getUpdateNotice();
      if (notice) result.content.push({ type: "text", text: notice });
      return result;
    }
    if (error.status === 403) {
      return errorResponse(
        "Access denied. You may not have permission to access this resource."
      );
    }
  }

  if (error instanceof RateLimitError) {
    return errorResponse(
      "Rate limited by Brightspace. Please wait a moment and try again."
    );
  }

  if (error instanceof NetworkError) {
    return errorResponse(
      "Could not connect to Brightspace. Check your internet connection."
    );
  }

  if (error instanceof ZodError) {
    const issues = error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    return errorResponse(`Invalid input: ${issues.join(", ")}`);
  }

  // Default fallback
  return errorResponse("An unexpected error occurred. Please try again.");
}
