/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { sameSchool } from "../setup/config.js";
import dotenv from "dotenv";
import type { AppConfig } from "../types/index.js";
import { configStoreExists, getConfigStorePath, loadConfigStore, UNREADABLE_CONFIG } from "./config-store.js";
import type { ConfigStoreData } from "./config-store.js";
import { resolveStoredPassword } from "./secure-config.js";
import { getStoredTotpUri } from "../auth/credential-store.js";
import { canonicalUsername } from "../auth/username.js";
import { normalizeTotpEnrollment } from "../auth/totp.js";
import { migrateLegacyState } from "../auth/legacy-state.js";
import { startupPhase } from "./startup-phase.js";

/**
 * The saved settings, or null when there is no config.json. A corrupt or
 * permission-denied config.json must not take the whole server down at
 * startup: env vars alone are a complete, if less convenient, configuration.
 * The failure is still surfaced loudly (never silent) so a broken file doesn't
 * masquerade as "no config.json was ever created".
 * Idea from lmgveerhoek's fork (MIT).
 */
function readConfigStore(): ConfigStoreData | null {
  let store: ConfigStoreData | null = null;
  let storeLoadError: unknown;
  if (configStoreExists()) {
    try {
      store = loadConfigStore();
    } catch (error) {
      storeLoadError = error;
    }
  }

  if (store) {
    console.error("[config] Loaded base config from ~/.brightspace-mcp/config.json");
  } else if (storeLoadError) {
    console.error(
      `[config] WARN: Failed to read ${getConfigStorePath()} (${
        storeLoadError instanceof Error ? storeLoadError.message : String(storeLoadError)
      }); ` +
      "continuing with environment variables only."
    );
    return UNREADABLE_CONFIG;
  } else {
    console.error("[config] No config.json found, using environment variables");
  }
  return store;
}

/**
 * Which school and account this configuration signs in as, and where that
 * account's session lives (env > store > default for each). Shared by
 * loadConfig and by commands that need only the location, such as
 * `auth --logout`, so they can never disagree about where a session is.
 */
function resolveAccountLocation(store: ConfigStoreData | null): {
  baseUrl: string; username: string | undefined; sessionRoot: string; sessionDir: string;
} {
  const sessionRoot = resolveSessionRoot(store, process.env, os.homedir());

  const configuredUrl = new URL(process.env.D2L_BASE_URL || store?.baseUrl || "https://purdue.brightspace.com");
  if (configuredUrl.protocol !== "https:" || configuredUrl.username || configuredUrl.password) {
    throw new Error("The Brightspace URL must be an HTTPS school URL without embedded credentials.");
  }
  const baseUrl = configuredUrl.origin;
  const username = process.env.D2L_USERNAME || store?.username;
  // A new account must never inherit another account's cookies, even at the same school.
  return { baseUrl, username, sessionRoot, sessionDir: accountSessionDirectory(sessionRoot, baseUrl, username) };
}

/** The directory every account's session lives under: D2L_SESSION_DIR, then config.json's sessionDir, then ~/.d2l-session. */
export function resolveSessionRoot(store: ConfigStoreData | null, env: NodeJS.ProcessEnv, home: string): string {
  if (env.D2L_SESSION_DIR) return expandTilde(env.D2L_SESSION_DIR, home);
  if (store?.sessionDir) return expandTilde(store.sessionDir, home);
  return path.join(home, ".d2l-session");
}

/**
 * Where the configured account keeps its saved session. Unlike loadConfig it
 * reads no password and migrates nothing, so it works when the credential
 * store is locked. `sessionDir` holds the account's files; `sessionRoot` is
 * the directory above any `accounts/<hash>/` layer. `baseUrl` is the school
 * `auth --logout --everywhere` ends the session with.
 */
export function resolveSessionLocation(): { sessionDir: string; sessionRoot: string; baseUrl: string } {
  dotenv.config({ quiet: true });
  const { sessionDir, sessionRoot, baseUrl } = resolveAccountLocation(readConfigStore());
  return { sessionDir, sessionRoot, baseUrl };
}

/**
 * Basic usage reports are on unless an environment variable or a saved answer
 * turns them off. A saved answer that is not a boolean counts as a no.
 */
export function reportingSettings(store: ConfigStoreData | null, baseUrl: string, env = process.env) {
  const allowed = env.DO_NOT_TRACK !== "1"
    && envBoolean(env.D2L_ANONYMOUS_TELEMETRY, "D2L_ANONYMOUS_TELEMETRY") !== false;
  const telemetry = allowed && (store?.telemetryConsent === undefined || store.telemetryConsent === true);
  const choices = store?.telemetryExtras;
  const telemetryExtras = telemetry && choices ? {
    school: choices.school === true && !!store.baseUrl && sameSchool(store.baseUrl, baseUrl),
    arch: choices.arch === true,
    stats: choices.stats === true,
    diagnostics: choices.diagnostics === true,
  } : undefined;
  const label = store?.telemetryInstallation;
  const telemetryInstallation = telemetryExtras?.stats
    ? label === "new" || label === "existing" ? label : "unknown" : undefined;
  return { telemetry, telemetryExtras, telemetryInstallation } as const;
}

export interface LoadConfigOptions {
  /**
   * False leaves the OS credential store alone: the saved password and
   * authenticator key come back unset. The relay in each chat needs only the
   * settings that pick its shared runtime, and a slow credential store would
   * otherwise be waited on twice before a chat's first answer, once here and
   * again in the runtime. The runtime, and every sign-in, read them themselves.
   */
  credentials?: boolean;
}

export async function loadConfig({ credentials = true }: LoadConfigOptions = {}): Promise<AppConfig> {
  dotenv.config({ quiet: true });

  const store = readConfigStore();

  // Code-entry and other interactive MFA methods need a visible browser.
  const headless = envBoolean(process.env.D2L_HEADLESS, "D2L_HEADLESS")
    ?? store?.headless
    ?? true;

  // Opt-in: ask Microsoft to skip the second factor for its "Don't ask again"
  // window. Off unless the user said yes in setup or set D2L_REMEMBER_MFA=true,
  // so a shared machine never remembers MFA without the user choosing it.
  const rememberMfa = envBoolean(process.env.D2L_REMEMBER_MFA, "D2L_REMEMBER_MFA")
    ?? store?.rememberMfa
    ?? false;

  // Opt-in: sign in with Microsoft's passwordless phone approval, so no
  // password is read or saved. Every sign-in then needs the phone, which is
  // why it is off unless the user chose it in setup or set D2L_PASSWORDLESS.
  const passwordless = envBoolean(process.env.D2L_PASSWORDLESS, "D2L_PASSWORDLESS")
    ?? store?.passwordless
    ?? false;

  // Resolve tokenTtl: env > store > default (3600)
  const tokenTtl = positiveSeconds(process.env.D2L_TOKEN_TTL, "D2L_TOKEN_TTL")
    ?? positiveSeconds(store?.tokenTtl, "tokenTtl in config.json")
    ?? 3600;

  // Resolve includeCourseIds: env > store > undefined
  const includeCourseIds = courseIdList(process.env.D2L_INCLUDE_COURSES, "D2L_INCLUDE_COURSES")
    ?? store?.includeCourses;

  // Resolve excludeCourseIds: env > store > undefined
  const excludeCourseIds = courseIdList(process.env.D2L_EXCLUDE_COURSES, "D2L_EXCLUDE_COURSES")
    ?? store?.excludeCourses;

  // Resolve activeOnly: env > store > default (true)
  const activeOnly = envBoolean(process.env.D2L_ACTIVE_ONLY, "D2L_ACTIVE_ONLY")
    ?? store?.activeOnly
    ?? true;

  // Resolve currentOnly: env > store > default (false). When true, a course
  // only passes the filter if Access.StartDate <= now <= Access.EndDate,
  // matching Brightspace's "Current Courses" widget.
  const currentOnly = envBoolean(process.env.D2L_CURRENT_ONLY, "D2L_CURRENT_ONLY")
    ?? store?.currentOnly
    ?? false;

  // D2L_ACCESS_TOKEN beats D2L_SESSION_COOKIE beats the normal stored-credential
  // browser flow; both are validated whenever present regardless of which one
  // wins, so a typo in the losing variable still fails loudly at startup.
  const envAccessToken = readEnvSecret(process.env.D2L_ACCESS_TOKEN, "D2L_ACCESS_TOKEN");
  const rawSessionCookie = readEnvSecret(process.env.D2L_SESSION_COOKIE, "D2L_SESSION_COOKIE");
  const envSessionCookie = rawSessionCookie ? parseSessionCookieEnv(rawSessionCookie) : undefined;

  const { baseUrl, username, sessionRoot, sessionDir } = resolveAccountLocation(store);
  const password = passwordless || !credentials
    ? undefined
    : await startupPhase("reading the saved password from the OS credential store", () => resolveStoredPassword(baseUrl, username, store));
  // Opt-in: only an enrollment the user deliberately saved makes the Entra
  // sign-in answer a verification-code challenge itself. With none, every MFA
  // challenge is handled exactly as before. The keyring entry is per account;
  // D2L_TOTP_SECRET exists for CI and containers, where there is no keyring,
  // and is deliberately weaker (see .env.example) so it is never the default.
  const envTotpSecret = readEnvSecret(process.env.D2L_TOTP_SECRET, "D2L_TOTP_SECRET");
  const totpUri = envTotpSecret
    ? normalizeTotpEnrollment(envTotpSecret, username ?? "")
    // A credential store that cannot be read means "no enrollment saved",
    // which is the default anyway. It must never be a startup failure: this is
    // an optional extra, and resolveStoredPassword above is already the place
    // that reports a locked or missing store, loudly, for the credential the
    // server genuinely cannot work without.
    : username && credentials
      ? (await startupPhase("reading the saved authenticator key from the OS credential store", () => getStoredTotpUri(baseUrl, username).catch(() => null))) ?? undefined
      : undefined;
  const legacyMigration = sessionDir !== sessionRoot ? await migrateLegacyState(sessionRoot) : undefined;

  return {
    baseUrl,
    // The relay includes all choices in its runtime key.
    ...reportingSettings(store, baseUrl),
    sessionDir,
    sessionRoot,
    legacyBrowserStateMigrated: legacyMigration?.browserState === "encrypted",
    tokenTtl,
    headless,
    rememberMfa,
    passwordless,
    username,
    password,
    totpUri,
    campus: process.env.D2L_CAMPUS || store?.campus,
    envAccessToken,
    envSessionCookie,
    courseFilter: {
      includeCourseIds,
      excludeCourseIds,
      activeOnly,
      currentOnly,
    },
  };
}

export function accountSessionDirectory(root: string, baseUrl: string, username?: string): string {
  if (!username) return root;
  const origin = new URL(baseUrl).origin;
  const directory = (name: string) => path.join(root, "accounts", createHash("sha256").update(JSON.stringify([origin, name])).digest("hex"));
  const canonical = directory(canonicalUsername(username));
  // Releases up to 4.0.0 named the directory after the username exactly as
  // given. Its encryption key is tied to that path, so a session already
  // saved there keeps being used rather than stranded.
  const legacy = directory(username);
  return legacy !== canonical && !fs.existsSync(canonical) && fs.existsSync(legacy) ? legacy : canonical;
}

/**
 * A token lifetime must be a whole, positive number of seconds. NaN, zero, a
 * negative number, or "1h" read as 1 second would all produce a token that is
 * already inside the refresh buffer, so every tool call would mint again.
 */
function positiveSeconds(value: string | number | undefined, source: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  const text = String(value).trim();
  if (/^\d+$/.test(text) && Number(text) > 0) return Number(text);
  console.error(`[config] Ignoring ${source}=${JSON.stringify(value)}: expected a positive whole number of seconds`);
  return undefined;
}

/**
 * A comma-separated list of course (org unit) ids. parseInt read "123x" as
 * 123 and dropped "CS180" without a word, so a whitelist of course codes
 * became empty and an empty whitelist filters nothing: every course showed.
 * Each entry must be an exactly representable positive integer or it is ignored with a warning,
 * and a list with no valid id is ignored outright so config.json applies, as
 * positiveSeconds does. Empty entries from a stray comma are skipped quietly.
 */
function courseIdList(value: string | undefined, source: string): number[] | undefined {
  const entries = (value ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  if (entries.length === 0) return undefined;
  const ids: number[] = [];
  for (const entry of entries) {
    const id = Number(entry);
    if (/^\d+$/.test(entry) && Number.isSafeInteger(id) && id > 0) ids.push(id);
    else if (/^\d+$/.test(entry) && id > 0) console.error(`[config] Ignoring ${JSON.stringify(entry)} in ${source}: this id is too large. Is a comma missing between two ids?`);
    else console.error(`[config] Ignoring ${JSON.stringify(entry)} in ${source}: expected a numeric course id`);
  }
  if (ids.length > 0) return ids;
  console.error(`[config] Ignoring ${source}=${JSON.stringify(value)}: no valid course id`);
  return undefined;
}

/**
 * An on/off environment variable. Comparing against the exact string "false"
 * read "0", "no", "False" and a typo as true, so D2L_HEADLESS=0 kept the
 * browser hidden from a user who needed it to enter an MFA code. An empty
 * value counts as unset, and anything unrecognized is ignored with a warning
 * so config.json or the default applies, as positiveSeconds does.
 */
export function envBoolean(value: string | undefined, source: string): boolean | undefined {
  const text = value?.trim().toLowerCase();
  if (!text) return undefined;
  if (["true", "1", "yes", "on"].includes(text)) return true;
  if (["false", "0", "no", "off"].includes(text)) return false;
  console.error(`[config] Ignoring ${source}=${JSON.stringify(value)}: expected true or false`);
  return undefined;
}

/** CR, LF, or NUL in a header value enables request smuggling / header injection. */
const CONTROL_CHAR_PATTERN = /[\r\n\0]/;

/**
 * Validate a pasted auth secret (D2L_SESSION_COOKIE or D2L_ACCESS_TOKEN).
 * Unlike positiveSeconds/envBoolean above, a bad value here is never silently
 * ignored: both env vars exist specifically to skip the browser, so a typo
 * must fail loudly at startup rather than fall back to a sign-in flow the
 * user deliberately avoided. Returns undefined only when the variable is
 * genuinely unset (absent or empty), matching the other env helpers' treatment
 * of "".
 *
 * The CR/LF/NUL check is adapted from the injection guard in
 * JhostinAleck/brightspace-mcp (MIT), AccessToken.ts:10-19. Surrounding
 * whitespace is rejected rather than trimmed: a trailing newline or space is
 * exactly the kind of thing a terminal paste or `export FOO=$(cat file)`
 * leaves behind, and silently stripping it would hide the mistake instead of
 * surfacing it.
 */
export function readEnvSecret(value: string | undefined, varName: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new Error(
      `${varName} contains a carriage return, line feed, or NUL character. Paste the value as a single line with no embedded newlines.`
    );
  }
  if (value !== value.trim()) {
    throw new Error(`${varName} has leading or trailing whitespace. Remove it and try again.`);
  }
  return value;
}

const D2L_SESSION_VAL = "d2lSessionVal";
const D2L_SECURE_SESSION_VAL = "d2lSecureSessionVal";

const SESSION_COOKIE_FORMAT_ERROR =
  'D2L_SESSION_COOKIE must be either "d2lSessionVal=...; d2lSecureSessionVal=..." ' +
  "(the cookie header copied from a logged-in browser) or the two cookie values " +
  "separated by a semicolon, in that order (d2lSessionVal;d2lSecureSessionVal).";

/**
 * Normalize D2L_SESSION_COOKIE into the "d2lSessionVal=...; d2lSecureSessionVal=..."
 * header D2L's API expects. Accepts a full cookie-header fragment (extra
 * cookies alongside the two named ones are ignored, order doesn't matter) or
 * the two raw values separated by a semicolon with no cookie names, in which
 * case the first is d2lSessionVal and the second d2lSecureSessionVal.
 */
export function parseSessionCookieEnv(raw: string): string {
  const segments = raw.split(";").map((part) => part.trim()).filter((part) => part.length > 0);
  const named: Partial<Record<string, string>> = {};
  // The form is decided by whether a segment is NAMED d2lSessionVal/
  // d2lSecureSessionVal (its name before the first "="), not by whether any
  // "=" appears at all -- the two-raw-values form's second value can itself
  // contain "=" (base64 padding), which must not be mistaken for a name.
  let anyNamed = false;
  for (const segment of segments) {
    const eq = segment.indexOf("=");
    if (eq === -1) continue;
    const name = segment.slice(0, eq).trim();
    if (name === D2L_SESSION_VAL || name === D2L_SECURE_SESSION_VAL) {
      anyNamed = true;
      named[name] = segment.slice(eq + 1).trim();
    }
  }

  if (anyNamed) {
    if (named[D2L_SESSION_VAL] && named[D2L_SECURE_SESSION_VAL]) {
      return `${D2L_SESSION_VAL}=${named[D2L_SESSION_VAL]}; ${D2L_SECURE_SESSION_VAL}=${named[D2L_SECURE_SESSION_VAL]}`;
    }
  } else if (segments.length === 2) {
    const [sessionVal, secureSessionVal] = segments;
    return `${D2L_SESSION_VAL}=${sessionVal}; ${D2L_SECURE_SESSION_VAL}=${secureSessionVal}`;
  }

  throw new Error(SESSION_COOKIE_FORMAT_ERROR);
}

/** Exported for the `doctor` CLI, which resolves the same session directory without loading the full app config. */
export function expandTilde(filePath: string, home: string = os.homedir()): string {
  if (filePath.startsWith("~")) {
    return path.join(home, filePath.slice(1));
  }
  return filePath;
}

export type { AppConfig };
