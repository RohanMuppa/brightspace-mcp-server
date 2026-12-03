/**
 * Brightspace MCP Server. Copyright (c) 2026 Rohan Muppa. MIT licensed.
 *
 * The part of a sign-out that reaches past this computer, shared by
 * `sign_out` with scope "everywhere" and `auth --logout --everywhere`. The
 * caller reads the saved session, deletes the local files (clearSavedSession),
 * and only then ends that session on the school's Brightspace server here.
 * No sign-out deletes the saved password or authenticator key. The D2L logout
 * route is unverified; docs/internals/sign-in.md ("Signing out everywhere")
 * has the research and its sources.
 */

import type { TokenData } from "../types/index.js";
import { SessionStore } from "./session-store.js";
import { fetchXsrfToken, USER_AGENT } from "./xsrf-fetch.js";

export type SignOutScope = "this_computer" | "everywhere";

/** The Microsoft Security info page, where a work or school account can "Sign out everywhere". */
export const MICROSOFT_SIGN_OUT_URL = "https://mysignins.microsoft.com/security-info";

/**
 * "ended" only when Brightspace, asked again with the same cookies after the
 * logout, answered as a signed-out session. Anything short of that is
 * "not_confirmed", never "ended".
 */
export type ServerSignOutStatus = "ended" | "not_confirmed" | "no_session";

export interface ServerSignOut {
  status: ServerSignOutStatus;
  /** Why it is not confirmed, in words a user can read. */
  detail?: string;
}

export type SavedSessionRead = { token: TokenData | null } | { unreadable: string };

export interface EverywhereDeps {
  /** The saved session, read before the files are deleted. */
  readSession(sessionDir: string): Promise<TokenData | null>;
  fetchImpl: typeof fetch;
}

export const defaultEverywhereDeps: EverywhereDeps = {
  readSession: (sessionDir) => new SessionStore(sessionDir).peek(),
  fetchImpl: (input, init) => fetch(input, init),
};

const LOGOUT_TIMEOUT_MS = 15000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Read the saved session before the local sign-out deletes it. A session that
 * cannot be read is reported, not thrown, so the local sign-out still runs.
 */
export async function readSessionForSignOut(sessionDir: string, deps: EverywhereDeps): Promise<SavedSessionRead> {
  try {
    return { token: await deps.readSession(sessionDir) };
  } catch (error) {
    return { unreadable: message(error) };
  }
}

/**
 * GET /d2l/logout with the saved session cookies, then ask /d2l/home with the
 * same cookies whether the session still works. Only the cookie pair is sent,
 * and only to the configured school's origin.
 */
export async function endBrightspaceSession(baseUrl: string, saved: SavedSessionRead, fetchImpl: typeof fetch): Promise<ServerSignOut> {
  if ("unreadable" in saved) {
    return { status: "not_confirmed", detail: `the saved session could not be read (${saved.unreadable})` };
  }
  const { token } = saved;
  if (!token) return { status: "no_session" };
  const origin = new URL(baseUrl).origin;
  if (!token.cookieHeader) {
    return { status: "not_confirmed", detail: "the saved session has no Brightspace session cookies to sign out with" };
  }
  if (token.tenantOrigin && token.tenantOrigin !== origin) {
    return { status: "not_confirmed", detail: "the saved session belongs to a different Brightspace address than the one configured" };
  }
  try {
    const response = await fetchImpl(`${origin}/d2l/logout`, {
      method: "GET",
      headers: { cookie: token.cookieHeader, "User-Agent": USER_AGENT, accept: "text/html" },
      redirect: "manual",
      signal: AbortSignal.timeout(LOGOUT_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    return { status: "not_confirmed", detail: `the sign-out request to Brightspace failed (${message(error)})` };
  }
  const check = await fetchXsrfToken({ baseUrl: origin, cookieHeader: token.cookieHeader, fetchImpl });
  if (!check.ok && check.reason === "sessionExpired") return { status: "ended" };
  if (check.ok) return { status: "not_confirmed", detail: "Brightspace still accepted the session after the sign-out request" };
  if (check.reason === "transport") {
    return { status: "not_confirmed", detail: `Brightspace could not be reached to check${check.detail ? ` (${check.detail})` : ""}` };
  }
  return { status: "not_confirmed", detail: "Brightspace's answer did not show whether the session ended" };
}

/** The lines both surfaces print about the server and Microsoft, in that order. */
export function everywhereLines(server: ServerSignOut): string[] {
  const first =
    server.status === "ended"
      ? "Ended this Brightspace session on your school's Brightspace server, so it no longer works anywhere, even from a copy."
      : server.status === "not_confirmed"
        ? `Could not confirm that Brightspace ended this session on your school's server: ${server.detail}. It is deleted from this computer, but it may stay valid on the server until it times out.`
        : "There was no saved Brightspace session to end on your school's server.";
  return [
    first,
    "Brightspace sessions open in browsers on other devices are separate: each one ends when it times out or when you sign out there.",
    `This can't sign your school account out on other devices. If your school signs you in through a Microsoft sign-in page, open ${MICROSOFT_SIGN_OUT_URL} and choose "Sign out everywhere" to end that Microsoft sign-in on every device. If your school uses its own sign-in page instead, ask its IT help desk how to sign out everywhere.`,
  ];
}
