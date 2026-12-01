/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { McpServer } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { TokenManager, AuthRunner } from "./auth/index.js";
import { D2LApiClient } from "./api/index.js";
import { trackToolActivity } from "./utils/dev-activity.js";
import { log } from "./utils/logger.js";
import type { AppConfig } from "./types/index.js";
import { envCredentialRejectedMessage, ENV_COOKIE_REJECTED } from "./utils/commands.js";
import {
  registerGetMyCourses,
  registerGetUpcomingDueDates,
  registerGetCalendarEvents,
  registerGetMyGrades,
  registerGetAnnouncements,
  registerGetAssignments,
  registerGetAssignmentRubric,
  registerGetAssignmentFiles,
  registerGetAnnouncementFiles,
  registerGetCourseContent,
  registerDownloadFile,
  COURSE_FILE_NEEDS_COOKIE,
  registerDownloadCourseFiles,
  registerGetUnsavedCourseFiles,
  registerMarkCourseFilesSaved,
  registerGetClasslistEmails,
  registerGetRoster,
  registerGetMyGroups,
  registerGetAvailableGroups,
  registerGetSyllabus,
  registerGetDiscussions,
  registerGetVideoTranscript,
  registerGetServerInfo,
  registerSearchCourse,
  registerSignOut,
  registerSignIn,
  registerGetDropboxFolders,
  registerGetDropboxSubmissions,
  registerGetDropboxUserSubmissions,
  registerGetDropboxFeedback,
  registerGetRubricsForObject,
  registerDownloadDropboxSubmissionFile,
  keepLegacyWire,
  relayMfaChallenges,
  currentMfaAnnouncer,
  currentApprovalPrompt,
  signInWithApprovalPrompt,
  type RelayMfaOptions,
} from "./tools/index.js";
import { attachTaskMethods, type TaskStore } from "./tools/tasks.js";
import {
  registerWeeklyBriefingPrompt,
  registerGradeAuditPrompt,
  registerStudyPlannerPrompt,
  registerCourseSummaryPrompt,
} from "./prompts/index.js";

/**
 * Everything one server process shares across every MCP connection it
 * serves: the saved session, the single in-flight sign-in, and the API
 * client's cache, request coalescing, and rate limiter. Every chat shares
 * this one object, so a
 * cold session signs in once for all of them.
 */
export interface ServerRuntime {
  config: AppConfig;
  version: string;
  tokenManager: TokenManager;
  apiClient: D2LApiClient;
  authRunner?: AuthRunner;
  /**
   * The bundled skills, loaded once for this runtime (see loadBundledSkills).
   * Served only to 2026-07-28 requests; absent means no skills are served.
   */
  skills?: SkillCatalog;
  /**
   * The background tasks of this runtime (see TaskStore). Served only to
   * 2026-07-28 requests that declare the Tasks extension; absent means every
   * call runs to the end before it answers.
   */
  tasks?: TaskStore;
}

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
      ? () => signInWithApprovalPrompt(
          () => authRunner.run(currentMfaAnnouncer()),
          currentApprovalPrompt(),
          (first, options) => authRunner.joinApproval(first, options),
          () => authRunner.toldApproval(),
        )
      : undefined,
    authExpiredMessage: envCredentialRejectedMessage(config.envAccessToken, config.envSessionCookie),
  });

  return { config, version, tokenManager, apiClient, authRunner };
}

/**
 * The protocol revisions this server speaks before 2026-07-28, newest first:
 * what every client that opens with `initialize` is offered, exactly as before
 * 2026-07-28 was served. Pinned by tests/http/protocol-versions.test.ts.
 */
export const LEGACY_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

/**
 * Every protocol revision this server speaks, newest first. Listed here, not
 * left to the SDK's default, so a newer SDK cannot switch a revision on by
 * itself. 2026-07-28 is served to the clients that send its per-request
 * `_meta` envelope or `server/discover` (see src/http-server.ts); the others
 * negotiate through `initialize`, as they always did (#498, phase 2 step 3).
 */
export const SERVED_PROTOCOL_VERSIONS = ["2026-07-28", ...LEGACY_PROTOCOL_VERSIONS];

/**
 * An MCP server with every tool and prompt registered against the shared
 * runtime. stdio builds one; the HTTP server builds one per request, which is
 * cheap (registration only) and is what the SDK's stateless transport
 * requires. All state worth keeping lives in the runtime, not here.
 *
 * `options.clientCapabilities` is for that per-request case: this server never
 * saw its client connect, so the HTTP server passes in what the client's relay
 * reported (see CLIENT_ELICITATION_HEADER).
 */
export function createMcpServer(
  runtime: ServerRuntime,
  options: RelayMfaOptions & { era?: "legacy" | "modern" } = {},
): McpServer {
  const { config, version, tokenManager, apiClient, authRunner } = runtime;
  const server = new McpServer({
    name: "brightspace",
    version,
    description: "Brightspace MCP Server — by Rohan Muppa (github.com/rohanmuppa/brightspace-mcp-server)",
  }, {
    capabilities: { logging: {} },
    // A request from an older client is served exactly as it always was: the
    // server built for it never lists 2026-07-28.
    supportedProtocolVersions: options.era === "modern" ? SERVED_PROTOCOL_VERSIONS : LEGACY_PROTOCOL_VERSIONS,
  });

  // Keep the listing and the error answers as clients saw them on SDK v1
  // (see legacy-wire.ts). Must run before the first registration. A call with
  // `arguments` left off needs nothing here: SDK v2 reads it as `{}`.
  keepLegacyWire(server);

  // Register MCP tools. Each one, when its client sends a progress token,
  // shows an MFA challenge mid-call and waits for the approval instead of
  // asking to be called again (see relayMfaChallenges).
  relayMfaChallenges(server, {
    ...options,
    holdApproval: options.holdApproval ?? (typeof authRunner?.holdApproval === "function"
      ? (deadline) => authRunner.holdApproval(deadline)
      : undefined),
  });
  trackToolActivity(server);
  registerGetMyCourses(server, apiClient, config);
  registerGetUpcomingDueDates(server, apiClient, config);
  registerGetCalendarEvents(server, apiClient, config);
  registerGetMyGrades(server, apiClient, config);
  registerGetAnnouncements(server, apiClient, config);
  registerGetAssignments(server, apiClient, config);
  registerGetAssignmentRubric(server, apiClient);
  registerGetAssignmentFiles(server, apiClient, config.baseUrl);
  registerGetAnnouncementFiles(server, apiClient);
  registerGetCourseContent(server, apiClient);
  registerDownloadFile(
    server,
    apiClient,
    config.envSessionCookie ? ENV_COOKIE_REJECTED : config.envAccessToken ? COURSE_FILE_NEEDS_COOKIE : undefined,
  );
  // Tasks (the 2026-07-28 Tasks extension) exist only on a modern server, like skills.
  const tasks = options.era === "modern" ? runtime.tasks : undefined;
  registerDownloadCourseFiles(server, apiClient, tasks, async () => {
    // The cheapest authenticated read there is, through the same client every tool uses, so an
    // expired session signs in here exactly as it would in any call, and a revoked token that
    // still looks valid gets its 401 here instead of inside a task that has already returned.
    try {
      await apiClient.get(apiClient.lp("/users/whoami"));
      return true;
    } catch {
      return false;
    }
  });
  registerGetUnsavedCourseFiles(server, apiClient);
  registerMarkCourseFilesSaved(server, apiClient);
  registerGetClasslistEmails(server, apiClient);
  registerGetRoster(server, apiClient);
  registerGetMyGroups(server, apiClient);
  registerGetAvailableGroups(server, apiClient, config);
  registerGetSyllabus(server, apiClient);
  registerGetDiscussions(server, apiClient, config.baseUrl);
  registerGetVideoTranscript(server, apiClient);
  registerGetServerInfo(server, config, version, apiClient);
  registerSearchCourse(server, apiClient);
  registerSignOut(server, config, apiClient, tokenManager, authRunner);
  registerSignIn(server, config, tokenManager, authRunner);
  // Instructor / TA dropbox tools (read-only) — 403 for a student account.
  registerGetDropboxFolders(server, apiClient);
  registerGetDropboxSubmissions(server, apiClient);
  registerGetDropboxUserSubmissions(server, apiClient);
  registerGetDropboxFeedback(server, apiClient);
  registerGetRubricsForObject(server, apiClient);
  registerDownloadDropboxSubmissionFile(server, apiClient);
  log("DEBUG", "MCP tools registered");

  // Register MCP prompts — surfaced in clients (e.g. Claude Desktop) as a
  // picker, distinct from tools. Each one is a canned user message that
  // names our own tools by name, so a client with no idea what to ask
  // for still gets a one-click starting point.
  registerWeeklyBriefingPrompt(server);
  registerGradeAuditPrompt(server);
  registerStudyPlannerPrompt(server);
  registerCourseSummaryPrompt(server);
  log("DEBUG", "MCP prompts registered (4 prompts)");

  // Skills (SEP-2640) are served only on 2026-07-28. Attaching adds `resources`
  // and the skills extension to the server's capabilities, which a client that
  // opened with `initialize` must never see, so the legacy server is left as
  // it was. The catalog is the runtime's; only the wiring happens per request.
  if (options.era === "modern" && runtime.skills) runtime.skills.attach(server);

  // Likewise tasks/get and tasks/cancel, and the extension in the capabilities.
  if (tasks) attachTaskMethods(server, tasks);

  return server;
}
