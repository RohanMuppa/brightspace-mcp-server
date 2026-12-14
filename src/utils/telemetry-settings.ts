export const ENDPOINT = "https://brightspace-analytics.goony-worker.workers.dev/v1/counts";
export const CLIENT_LABEL_HEADER = "x-brightspace-client-label";

export interface ReportChoices {
  school: boolean;
  arch: boolean;
  stats: boolean;
  diagnostics?: boolean;
}

export const EXTRA_NOTICE = [
  "School shares the matching school name or Other, never the URL or campus.",
  "Arch shares Node's CPU architecture, which can differ from the physical CPU.",
  "Stats links tool names, counts and outcomes to a hashed installation ID for 30 days.",
  "It includes the original setup label (new, existing or unknown), setup progress,",
  "app family, install and server mode, sign-in method,",
  "files saved and approximate volume, session length ranges, first use and returns.",
  "Diagnostics sends separate anonymous counts by tool, operation, stage, outcome, reason, OS family",
  "and server version. File details include delivery mode, size range, measurement source and limit.",
  "Diagnostics has no installation or batch ID, even with Stats.",
  "Cloudflare keeps reports for 30 days and daily cohort totals for 60 days.",
];

export type Client = "claude-code" | "claude-desktop" | "codex-cli" | "codex-desktop"
  | "claude" | "cursor" | "chatgpt" | "codex" | "unknown";
export function clientLabel(name: unknown, detailed = true): Client {
  switch (name) {
    case "claude-code": case "claude-desktop": case "codex-cli": case "codex-desktop": return name;
  }
  if (!detailed || typeof name !== "string") return "unknown";
  switch (name.toLowerCase()) {
    case "claude code": case "claude-code": return "claude-code";
    case "claude desktop": case "claude-desktop": case "claude-ai-desktop": return "claude-desktop";
    case "claude": case "claude-ai": return "claude";
    case "cursor": case "cursor-vscode": case "cursor-agent": return "cursor";
    case "chatgpt": case "chatgpt-desktop": case "openai-mcp": return "chatgpt";
    case "codex": case "codex-mcp-client": case "codex_app_server": return "codex";
    case "codex cli": case "codex-cli": case "codex_cli_rs": return "codex-cli";
    case "codex desktop": case "codex-desktop": return "codex-desktop";
    default: return "unknown";
  }
}

export function runtimeArch(arch: string) {
  switch (arch) {
    case "arm": case "arm64": case "ia32": case "x64": case "ppc64": case "riscv64":
    case "s390x": case "loong64": return arch;
    default: return "other";
  }
}

export function installMethod(path: string, docker: boolean, prefix: string | undefined) {
  if (docker) return "docker";
  const normalized = path.replaceAll("\\", "/");
  if (normalized.includes("/_npx/")) return "npx";
  const root = prefix?.replaceAll("\\", "/").replace(/\/$/, "");
  if (root && ["/lib/node_modules/", "/node_modules/"].some(dir =>
    normalized.startsWith(root + dir + "brightspace-mcp-server/"))) return "global-npm";
  return "unknown";
}
