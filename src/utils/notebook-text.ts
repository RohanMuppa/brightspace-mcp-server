/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

/** Jupyter stores source as one string or fragments that include their own line breaks. */
function sourceFragments(value: unknown): string[] | null {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every(part => typeof part === "string")) return value;
  return null;
}

/**
 * Read saved source, not outputs. Keep only the preview and the extra
 * character the caller requests to detect truncation.
 */
export function notebookText(buffer: Buffer, maxChars: number): string | null {
  let notebook: { cells?: unknown } | null;
  try {
    notebook = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
  } catch {
    return null;
  }
  if (!Array.isArray(notebook?.cells)) return null;

  let text = "";
  let skipped = 0;
  for (const [index, cell] of notebook.cells.entries()) {
    const kind = cell?.cell_type;
    const source = sourceFragments(cell?.source);
    if (source === null || (kind !== "markdown" && kind !== "code" && kind !== "raw")) {
      skipped++;
      continue;
    }
    // Continue validating cells after reaching the limit: even a late
    // malformed cell contributes to the count at the start of the preview.
    if (text.length === maxChars || !source.some(part => /\S/.test(part))) continue;
    const heading = `${text ? "\n\n" : ""}[Cell ${index + 1} (${kind})]\n`;
    text += heading.slice(0, maxChars - text.length);
    for (const part of source) {
      if (text.length === maxChars) break;
      text += part.slice(0, maxChars - text.length);
    }
  }
  if (!text) return null;
  const notice = skipped ? `[Unreadable notebook cells skipped: ${skipped}]\n\n` : "";
  return (notice + text).slice(0, maxChars);
}
