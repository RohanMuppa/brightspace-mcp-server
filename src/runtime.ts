/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { TokenManager } from "./auth/token-manager.js";
import { AuthRunner } from "./auth/auth-runner.js";
import { D2LApiClient } from "./api/client.js";
import { fileVersionCache } from "./api/version-cache.js";
import type { AppConfig } from "./types/index.js";
import { envCredentialRejectedMessage } from "./utils/commands.js";
import type { ServerRuntime } from "./server.js";
import { createTelemetry } from "./utils/telemetry.js";

/**
 * Build the shared runtime. Nothing here reaches Brightspace: API versions
 * are discovered by the first request that needs them, and the first request
 * with no saved session authenticates on its own (see
 * D2LApiClient.withAuthentication). A server that signed in at startup would
 * open an MFA prompt on the user's phone every time their editor restarted,
 * whether or not they ever asked about a course, and a tenant that was
 * briefly unreachable would take the whole server down with it.
 *
 * The runtime serves many clients, so the sign-in child's progress lines go
 * only to its own log, never to a client that did not ask. Each call's MFA
 * challenge still reaches that call's client (see relayMfaChallenges).
 *
 * This file imports the session and the API client and nothing else, so a
 * runtime can start reading from Brightspace (warm-up) before the tools and
 * the MCP SDK have loaded. The tool code the sign-in prompt needs is loaded on
 * the first sign-in instead of at startup.
 */
export function createRuntime(config: AppConfig, version: string): ServerRuntime {
  const tokenManager = new TokenManager({
    sessionDir: config.sessionDir,
    baseUrl: config.baseUrl,
    tokenTtl: config.tokenTtl,
    envAccessToken: config.envAccessToken,
    envSessionCookie: config.envSessionCookie,
    mintEnvCookie: true,
  });

  // D2L_ACCESS_TOKEN / D2L_SESSION_COOKIE are opt-in browser-free sign-in
  // escape hatches (Docker, headless Linux, WSL, hardware-key MFA
  // tenants). When either is set, AuthRunner is never created: there is
  // no stored credential to drive a browser login from, and a rejected
  // pasted credential should fail with a clear "paste a fresh one"
  // message rather than spawning auth-cli.
  const envAuthActive = Boolean(config.envAccessToken || config.envSessionCookie);
  const authRunner = envAuthActive
    ? undefined
    : new AuthRunner({ sessionDir: config.sessionDir });

  // currentMfaAnnouncer() is read inside the tool call that hit the expired
  // session, so the challenge is announced to that call's client only.
  const apiClient = new D2LApiClient({
    baseUrl: config.baseUrl,
    tokenManager,
    onAuthExpired: authRunner
      ? async () => {
          const [{ signInWithApprovalPrompt }, { currentMfaAnnouncer, currentApprovalPrompt }] = await Promise.all([
            import("./tools/mfa-prompt.js"),
            import("./tools/mfa-relay.js"),
          ]);
          return signInWithApprovalPrompt(
            () => authRunner.run(currentMfaAnnouncer()),
            currentApprovalPrompt(),
            (first, options) => authRunner.joinApproval(first, options),
            () => authRunner.toldApproval(),
          );
        }
      : undefined,
    authExpiredMessage: envCredentialRejectedMessage(config.envAccessToken, config.envSessionCookie),
    versionCache: fileVersionCache(config.sessionDir, config.baseUrl),
  });

  return { config, version, tokenManager, apiClient, authRunner, telemetry: createTelemetry(config.telemetry, version) };
}
