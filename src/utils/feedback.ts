/** Public instructor feedback only; never substitute private comments. */
import { convertHtmlToMarkdown } from "./html-converter.js";

export interface FeedbackText {
  Text?: string | null;
  Html?: string | null;
}

export function feedbackText(value?: FeedbackText | null, renderedHtml?: Map<string, string>): string | null {
  if (!value) return null;
  // A non-text field should not discard an otherwise readable comment or grade.
  if (typeof value.Html === "string" && value.Html) {
    let markdown = renderedHtml?.get(value.Html);
    if (markdown === undefined) {
      markdown = convertHtmlToMarkdown(value.Html).markdown;
      renderedHtml?.set(value.Html, markdown);
    }
    if (markdown.trim()) return markdown;
  }
  return typeof value.Text === "string" && value.Text.trim() ? value.Text : null;
}

/** The rows of a list that are objects. One broken row, or no list at all, must not cost the caller the rest. */
export function objectRows<T>(rows: readonly (T | null | undefined)[] | null | undefined): T[] {
  return Array.isArray(rows) ? rows.filter((row): row is T => typeof row === "object" && row !== null) : [];
}

/** True when Brightspace sent a comment but none of it is text this server can read. That is not "no comment". */
export function feedbackUnreadable(value?: FeedbackText | null): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value !== "object") return String(value).trim() !== "";
  return feedbackText(value) === null && [value.Html, value.Text].some((part) => part != null && typeof part !== "string");
}

export const FEEDBACK_UNAVAILABLE_NOTE =
  "Brightspace did not return instructor comments through this API. Published feedback may still " +
  "be available in Brightspace; do not interpret null as no feedback. Check the source URL.";
