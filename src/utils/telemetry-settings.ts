export const ENDPOINT = "https://brightspace-analytics.goony-worker.workers.dev/v1/counts";
export const CLIENT_LABEL_HEADER = "x-brightspace-client-label";

export type Client = "claude-code" | "claude-desktop" | "codex-cli" | "codex-desktop" | "unknown";
export function clientLabel(name: unknown): Client {
  switch (name) {
    case "claude-code": case "claude-desktop": case "codex-cli": case "codex-desktop": return name;
    default: return "unknown";
  }
}
