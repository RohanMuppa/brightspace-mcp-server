import { describe, it, expect, beforeEach } from "vitest";
import { toolResponse, sanitizeError } from "../../src/tools/tool-helpers.js";
import { ApiError } from "../../src/api/index.js";
import { seedNotice } from "../utils/update-fixtures.js";
import { textBlock } from "./tool-fixtures.js";
import { clearUpdateNotice } from "../../src/utils/update-checker.js";

/**
 * The update notice used to surface from one branch of one tool, once per
 * process. In practice that meant nobody ever saw it. Every tool returns
 * through toolResponse, so that is where it belongs.
 *
 * The payload must stay untouched: content[0].text has to remain a pure JSON
 * document, because that is what callers parse.
 */

beforeEach(() => { clearUpdateNotice(); });

describe("toolResponse", () => {
  it("returns only the payload when there is no notice", () => {
    const result = toolResponse({ courses: [1, 2] });
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(textBlock(result))).toEqual({ courses: [1, 2] });
  });

  it("appends the notice without touching the payload block", async () => {
    await seedNotice("1.0.0", "99.0.0");
    const result = toolResponse({ courses: [1, 2] });

    expect(result.content).toHaveLength(2);
    // The thing callers parse is unchanged and still pure JSON.
    expect(JSON.parse(textBlock(result))).toEqual({ courses: [1, 2] });
    expect(textBlock(result, 1)).toContain("99.0.0");
  });

  it("throttles, so a busy session is not spammed", async () => {
    await seedNotice("1.0.0", "99.0.0");

    expect(toolResponse({}).content).toHaveLength(2);
    expect(toolResponse({}).content).toHaveLength(1);
    expect(toolResponse({}).content).toHaveLength(1);
  });
});

describe("sanitizeError", () => {
  it("attaches the notice to a 401, where a stale install is a likely cause", async () => {
    await seedNotice("1.0.0", "99.0.0");
    const result = sanitizeError(new ApiError(401, "/courses", "Session expired."));

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(2);
    expect(textBlock(result)).toContain("Authentication expired");
    expect(textBlock(result, 1)).toContain("99.0.0");
  });

  it("pins the auth command it tells the user to run", () => {
    const result = sanitizeError(new ApiError(401, "/courses", "Session expired."));
    expect(textBlock(result)).toContain("brightspace-mcp-server@latest");
  });

  it("leaves unrelated errors alone", async () => {
    await seedNotice("1.0.0", "99.0.0");
    const result = sanitizeError(new ApiError(404, "/courses", "Nope"));
    expect(result.content).toHaveLength(1);
  });
});

