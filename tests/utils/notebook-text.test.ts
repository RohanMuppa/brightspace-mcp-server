import { describe, expect, it } from "vitest";
import { notebookText } from "../../src/utils/notebook-text.js";

describe("notebookText", () => {
  it("keeps cell numbers, source fragments and a late malformed-cell count at the preview limit", () => {
    const buffer = Buffer.from(JSON.stringify({ cells: [
      { cell_type: "markdown", source: ["\t", "\r\n"] },
      { cell_type: "raw", source: [" introduction", "\n", "✓ complete"] },
      { cell_type: "code", source: ["x = ", "1\n"] },
      { cell_type: "code", source: ["unreadable", 3] },
    ] }));
    const expected = "[Unreadable notebook cells skipped: 1]\n\n" +
      "[Cell 2 (raw)]\n introduction\n✓ complete\n\n[Cell 3 (code)]\nx = 1\n";
    for (const limit of [1, 39, 48, 71, expected.length, expected.length + 1]) {
      expect(notebookText(buffer, limit)).toBe(expected.slice(0, limit));
    }
  });

  it("keeps leading whitespace when the cell's first visible character lies beyond the limit", () => {
    const buffer = Buffer.from(JSON.stringify({ cells: [
      { cell_type: "code", source: [" ".repeat(100), "text later"] },
    ] }));
    expect(notebookText(buffer, 25)).toBe("[Cell 1 (code)]\n" + " ".repeat(9));
  });
});
