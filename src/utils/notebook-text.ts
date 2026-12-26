/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 */

/** Jupyter stores source as one string or fragments that include their own line breaks. */
function cellSource(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every(part => typeof part === "string")) return value.join("");
  return null;
}

/** Read only saved source. Outputs can contain entire plots, HTML and long execution logs. */
export function notebookText(buffer: Buffer): string | null {
  let notebook: { cells?: unknown } | null;
  try {
    notebook = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
  } catch {
    return null;
  }
  if (!Array.isArray(notebook?.cells)) return null;

  const sections: string[] = [];
  let skipped = 0;
  for (const [index, cell] of notebook.cells.entries()) {
    const kind = cell?.cell_type;
    const source = cellSource(cell?.source);
    if (source === null || (kind !== "markdown" && kind !== "code" && kind !== "raw")) {
      skipped++;
      continue;
    }
    if (source.trim()) sections.push(`[Cell ${index + 1} (${kind})]\n${source}`);
  }
  if (!sections.length) return null;
  if (skipped) sections.unshift(`[Unreadable notebook cells skipped: ${skipped}]`);
  return sections.join("\n\n");
}

