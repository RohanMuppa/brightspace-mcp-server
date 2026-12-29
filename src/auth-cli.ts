#!/usr/bin/env node
/** Brightspace MCP Server. Copyright (c) 2026 Rohan Muppa. MIT licensed. */

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import dotenv from "dotenv";
import { loadConfig } from "./utils/config.js";
import { BrowserAuth, TokenManager } from "./auth/index.js";
import { MfaApprovalError, UnsupportedAuthenticationError } from "./auth/sso-flow.js";
import { retireLegacyProfile } from "./auth/legacy-profile.js";
import type { BrowserAuthOptions } from "./auth/browser-auth.js";
import { formatPhaseMarker } from "./auth/auth-phases.js";
import { AuthenticationInProgressError } from "./auth/auth-lock.js";
import { AUTOMATIC_PENDING_MARKER, MFA_HELD_MARKER, challengeMarker, relayedLockLines } from "./auth/mfa-challenge.js";
import { chooseLogoutScope, LogoutUsageError, runLogout } from "./auth/logout.js";
import { configureDevActivity } from "./utils/dev-activity.js";
import { AUTH_COMMAND, LOGOUT_COMMAND, SETUP_COMMAND } from "./utils/commands.js";
import { initUpdateChecker, peekUpdateNotice } from "./utils/update-checker.js";
import { reexecLatestIfStale } from "./utils/self-update.js";
import { detectSkew } from "./utils/install-sites.js";
import { causeSummaries } from "./auth/error-cause.js";
import { authExitCode, authFailureAdvice } from "./auth/auth-exit-code.js";

dotenv.config({ quiet: true });
const pkg = JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));

async function requestMfaCode(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    while (true) {
      const code = (await rl.question("Enter the code from your authenticator app: ")).replace(/\s/g, "");
      if (/^\d{6,8}$/.test(code)) return code;
      console.error("Enter the 6-8 digit code shown by your authenticator app.");
    }
  } finally {
    rl.close();
  }
}

async function askLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  if (!process.argv.includes("--logout") && (process.argv.includes("--this-computer") || process.argv.includes("--everywhere"))) {
    console.error(`--this-computer and --everywhere require --logout.\nUsage: ${LOGOUT_COMMAND} [--this-computer | --everywhere]`);
    process.exitCode = 2;
    return;
  }

  // No banner, no update check, no hand-off to a newer release. Only
  // --everywhere goes online, to end the session on the school's server.
  if (process.argv.includes("--logout")) {
    try {
      // Only a person at a terminal is asked; a script keeps the local sign-out.
      const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      const scope = await chooseLogoutScope(process.argv, terminal ? askLine : undefined);
      process.exitCode = await runLogout({ scope });
    } catch (error) {
      if (!(error instanceof LogoutUsageError)) throw error;
      console.error(error.message);
      process.exitCode = 2;
    }
    return;
  }

  const automatic = process.argv.includes("--automatic");
  // Set beside --automatic when the student asked, through sign_in.
  const userRequested = process.argv.includes("--requested");

  // If this copy is stale, hand off to the current release instead of running
  // our own out-of-date sign-in code. No prompt, no user action.
  const reexecCode = await reexecLatestIfStale({ installedVersion: pkg.version });
  if (reexecCode !== null) {
    process.exitCode = reexecCode;
    return;
  }

  // Both started early so results are ready by the time we print, and awaited
  // in finally so a fast failure cannot outrun them. The skew scan needs no
  // network, so it still reports when the registry is unreachable.
  const updateCheck = initUpdateChecker({ installedVersion: pkg.version });
  const skewCheck = detectSkew(pkg.version);

  try {
    const config = await loadConfig();
    // The sign-in itself runs here, not in the server, so the dev activity log
    // only sees its MFA events if this process is configured for them too.
    configureDevActivity(config.sessionDir, { version: pkg.version, role: "auth" });
    console.error(`\n=== Brightspace Authentication v${pkg.version} ===\n`);
    console.error(config.headless
      ? "Authentication runs headlessly. MFA numbers and code prompts appear here."
      : "Authentication opens a browser so you can complete MFA in the sign-in page.");

    const tokenManager = new TokenManager({
      sessionDir: config.sessionDir,
      baseUrl: config.baseUrl,
      tokenTtl: config.tokenTtl,
    });
    const codePrompt = config.headless && !automatic && process.stdin.isTTY ? requestMfaCode : undefined;
    // AuthRunner reads structured markers only from stdout. Report each
    // status immediately so the caller can answer while sign-in continues.
    const onMfaChallenge: BrowserAuthOptions["onMfaChallenge"] = !automatic && !config.headless ? undefined : (number) => {
      if (automatic) {
        if (number && number.length > 3 && config.headless) {
          throw new UnsupportedAuthenticationError(`Run ${AUTH_COMMAND} in a terminal to see the Duo approval code.`);
        }
        console.log(challengeMarker(number));
      } else if (number) {
        console.error(`Enter ${number} in your authenticator app. Use only the latest number for the sign-in you started.`);
      }
    };
    const progress: BrowserAuthOptions = automatic ? {
      onPhase: (phase, elapsedMs) => console.log(formatPhaseMarker(phase, elapsedMs)),
      onAutomaticPending: () => console.log(AUTOMATIC_PENDING_MARKER),
      onMfaHeld: () => console.log(MFA_HELD_MARKER),
      ...(config.telemetryExtras?.stats ? { onMethod: (method) => console.log("AUTH_METHOD:" + method) } : {}),
    } : {};
    await new BrowserAuth(config, { requestMfaCode: codePrompt, onMfaChallenge, ...progress }).authenticate({
      automatic,
      userRequested,
      onAuthenticated: async (token) => {
        await tokenManager.setToken(token);
        await retireLegacyProfile(config.sessionDir);
        if (config.legacyBrowserStateMigrated && config.sessionRoot && config.sessionRoot !== config.sessionDir) {
          await retireLegacyProfile(config.sessionRoot);
        }
      },
    });
    console.error("\nAuthentication successful. Your encrypted session is ready for the MCP server.");
  } catch (error) {
    // Only a background parent consumes markers. The terminal number has expired.
    if (automatic && error instanceof MfaApprovalError && error.numberMatch) {
      console.log(challengeMarker(error.numberMatch));
    }
    // Another process's sign-in holds the lock and is showing a challenge:
    // pass it on, so this caller can tell its user what to approve.
    // Before it has one, say that it is starting, so the caller can wait on
    // it. Only the auth lock's own contention sets challenge/ownerMode
    // (BrowserAuth.authenticate); any other lock stays a plain "busy".
    if (automatic && error instanceof AuthenticationInProgressError) {
      for (const line of relayedLockLines(error.challenge, error.ownerMode)) console.log(line);
    }
    const exitCode = authExitCode(error);
    process.exitCode = exitCode;
    console.error("\nAuthentication failed:", error instanceof Error ? error.message : "Unknown authentication error");
    for (const cause of causeSummaries(error)) console.error(`  caused by: ${cause}`);
    const advice = authFailureAdvice(exitCode);
    if (advice.setup) console.error(`Run \`${SETUP_COMMAND}\` to update saved credentials.`);
    if (advice.retry) console.error(`Run \`${AUTH_COMMAND}\` to retry explicitly. This bypasses the automatic MFA cooldown.`);
  } finally {
    // The failure path is exactly where knowing you are out of date matters
    // most, so print these either way.
    await updateCheck;
    const notice = peekUpdateNotice();
    if (notice) console.error(`\n${notice}`);

    const skew = await skewCheck;
    if (skew) console.error(`\n${skew}`);
  }
}

await main();
