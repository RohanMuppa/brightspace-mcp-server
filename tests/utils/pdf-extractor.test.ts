import { minimalPdf } from "../file-fixtures.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { extractPdfText } from "../../src/utils/pdf-extractor.js";

/**
 * PDF bytes come from a course attachment, so they are remote input and can be
 * malformed, truncated, or hostile. The contract is graceful degradation: the
 * extractor returns null and the download still succeeds without text. Nothing
 * it is handed may throw out of it and take the tool call down.
 */

describe("extractPdfText", () => {
  let spy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // The failure path logs at ERROR; keep the suite's output readable.
    spy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it.each([
    ["an empty buffer", () => Buffer.alloc(0)],
    ["bytes that are not a PDF at all", () => Buffer.from("this is plainly not a pdf")],
    ["a PDF header with a broken body", () => Buffer.from("%PDF-1.4\nnot actually a pdf body")],
    ["a truncated PDF", () => Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\ntrailer\n")],
  ])("returns null for %s", async (_, bytes) => {
    await expect(extractPdfText(bytes())).resolves.toBeNull();
  });

  it("yields no text for a PDF claiming a page count it does not have", async () => {
    // pdf.js repairs this one rather than throwing, so the result is an empty
    // extraction rather than null. Either way the caller gets nothing usable
    // and nothing escapes: `extracted?.text?.trim() || null` at both call
    // sites turns both shapes into the same "no text layer" note.
    const result = await extractPdfText(
      Buffer.from(
        "%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
          "2 0 obj\n<< /Type /Pages /Count 999999 /Kids [] >>\nendobj\n" +
          "trailer\n<< /Root 1 0 R >>\n%%EOF\n"
      )
    );
    expect(result?.text ?? "").toBe("");
  });

  it("extracts text from a well-formed PDF", async () => {
    const result = await extractPdfText(minimalPdf("Homework 3 is due Friday"));
    expect(result).not.toBeNull();
    expect(result?.totalPages).toBe(1);
    expect(result?.text).toContain("Homework 3 is due Friday");
  });
});

