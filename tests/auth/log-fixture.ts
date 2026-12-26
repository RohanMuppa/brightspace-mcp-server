import { vi } from "vitest";

export function captureWarnings(includeDebug = false) {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    const first = typeof args[0] === "string" ? args[0] : "";
    if (first.includes("[WARN]") || (includeDebug && first.includes("[DEBUG]"))) lines.push(first);
  });
  return lines;
}

