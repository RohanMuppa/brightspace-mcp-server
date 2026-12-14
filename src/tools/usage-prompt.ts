import { createHash, randomUUID } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY, inputRequired, inputResponse,
  type ClientCapabilities, type McpServer, type ServerContext,
} from "@modelcontextprotocol/server";
import type { ServerRuntime } from "../server.js";
import { loadConfigStore, saveConfigStore } from "../utils/config-store.js";
import { withConfigWriteLock } from "../utils/secure-config.js";
import { reportingSettings } from "../utils/config.js";
import { EXTRA_NOTICE } from "../utils/telemetry-settings.js";
import { sameSchool } from "../setup/config.js";
import { createTelemetry } from "../utils/telemetry.js";
import { callKey } from "./approval-rounds.js";
import { supportsFormElicitation } from "./mfa-prompt.js";

const form = {
  message: "Share optional Brightspace usage reports on this computer? " +
    "Cloudflare keeps 30 days of tool and sign-in counts, outcomes, error categories, timing ranges, " +
    "app, OS, software versions and a random installation ID. No account details, course content, inputs or answers. " +
    "Leave unchecked to decline. Extras require Share usage reports. " + EXTRA_NOTICE.join(" "),
  requestedSchema: {
    type: "object" as const,
    properties: {
      share: { type: "boolean" as const, title: "Share usage reports", default: false },
      school: { type: "boolean" as const, title: "Include school", default: false },
      arch: { type: "boolean" as const, title: "Include Node CPU architecture", default: false },
      diagnostics: { type: "boolean" as const, title: "Include anonymous tool diagnostics", default: false },
      stats: { type: "boolean" as const, title: "Include additional usage stats", default: false },
    },
    required: ["share"],
  },
};

// A shared runtime builds a new MCP server for each request. Keep only a digest
// of the initiating call so the retry cannot change tools or arguments.
const rounds = new WeakMap<ServerRuntime, { id: string; digest: string; expires: number }>();
const tried = new WeakSet<ServerRuntime>();

// Claim the notice before displaying it, without holding the config lock while
// the user decides. Losing the connection leaves reporting off and avoids nagging.
async function record(baseUrl: string, answer?: Record<string, unknown>) {
  return withConfigWriteLock(async () => {
    const saved = loadConfigStore();
    if (saved.telemetryInstallation === "new" || saved.telemetryConsent !== undefined) return false;
    if (answer === undefined) {
      if (saved.telemetryNotice === 2) return false;
      saved.telemetryInstallation = "existing";
      saved.telemetryNotice = 2;
    } else {
      if (saved.telemetryInstallation !== "existing" || saved.telemetryNotice !== 2) return false;
      saved.telemetryConsent = answer.share === true;
      if (saved.telemetryConsent) {
        saved.telemetryExtras = {
          school: answer.school === true && !!saved.baseUrl && sameSchool(saved.baseUrl, baseUrl),
          arch: answer.arch === true,
          stats: answer.stats === true,
          diagnostics: answer.diagnostics === true,
        };
      }
    }
    saveConfigStore(saved);
    return reportingSettings(saved, baseUrl);
  });
}

async function ask(runtime: ServerRuntime, req: ServerContext["mcpReq"], capabilities: ClientCapabilities | undefined,
  name: string, args: unknown) {
  const envelope = req.envelope as {
    [PROTOCOL_VERSION_META_KEY]?: string;
    [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities;
  } | undefined;
  const modern = envelope?.[PROTOCOL_VERSION_META_KEY] !== undefined;
  if (!supportsFormElicitation(modern ? envelope[CLIENT_CAPABILITIES_META_KEY] : capabilities)) return;
  const digest = () => createHash("sha256").update(callKey(name, args)).digest("hex");
  let choices: Record<string, unknown> = {};
  if (modern && req.requestState() !== undefined) {
    const round = rounds.get(runtime);
    if (!round || round.id !== req.requestState() || round.expires <= Date.now() || round.digest !== digest()) return;
    rounds.delete(runtime);
    const answer = inputResponse(req.inputResponses, "usageReports");
    if (answer.kind === "elicit" && answer.action === "accept") choices = answer.content ?? {};
  } else {
    if (tried.has(runtime) || req.signal.aborted) return;
    tried.add(runtime);
    if (!await record(runtime.config.baseUrl)) return;
    if (modern) {
      const id = randomUUID();
      rounds.set(runtime, { id, digest: digest(), expires: Date.now() + 120_000 });
      return inputRequired({ inputRequests: { usageReports: inputRequired.elicit(form) }, requestState: id });
    }
    const answer = await req.send(
      { method: "elicitation/create", params: { mode: "form", ...form } },
      { signal: req.signal, timeout: 20_000 },
    );
    if (answer.action === "accept") choices = answer.content ?? {};
  }
  const settings = await record(runtime.config.baseUrl, choices);
  if (settings && settings.telemetry) runtime.telemetry = createTelemetry({ ...runtime.config, ...settings }, runtime.version);
}

/** Run before MFA and activity tracking. Discovery never enters a tool callback. */
export function offerUsageReports(server: McpServer, runtime: ServerRuntime, forwarded?: ClientCapabilities): void {
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, callback: (...args: any[]) => unknown) =>
    register(name, config as never, (async (...args: any[]) => {
      const ctx = args.at(-1) as ServerContext;
      const question = await ask(runtime, ctx.mcpReq, forwarded ?? server.server.getClientCapabilities(),
        name, args.length > 1 ? args[0] : {}).catch(() => undefined);
      return question ?? callback(...args);
    }) as never)) as typeof server.registerTool;
}
