import { expect, it } from "vitest";
import { ApiError, DEFAULT_CACHE_TTLS } from "../../src/api/index.js";
import { registerGetClasslistEmails } from "../../src/tools/get-classlist-emails.js";
import { CallDiagnostic } from "../../src/utils/diagnostics.js";
import { trackToolActivity } from "../../src/utils/dev-activity.js";
import { resultErrorKind } from "../../src/utils/error-kind.js";
import { captureTool, le } from "./tool-fixtures.js";

const courseId = 101;
const listPath = le(courseId, "/classlist/paged/");
const listRequest = ["get", listPath, { ttl: DEFAULT_CACHE_TTLS.roster }];
const nextRequest = ["get", listPath + "?bookmark=second", { ttl: DEFAULT_CACHE_TTLS.roster }];
const row = (name: string, email?: unknown) => ({
  Identifier: 1, DisplayName: name, ...(email === undefined ? {} : { Email: email }), ClasslistRoleDisplayName: "Student",
});
const projected = (name: string, email: string) => ({ name, email, role: "Student" });
const wire = (data: unknown, notice?: string) => JSON.stringify({
  content: [{ type: "text", text: JSON.stringify(data) }, ...(notice ? [{ type: "text", text: notice }] : [])],
});
const errorWire = (text: string) => JSON.stringify({ content: [{ type: "text", text }], isError: true });
const hidden = (count: number, total: number) =>
  `${count} of ${total} ${count === 1 ? "person" : "people"} in this course ${count === 1 ? "has" : "have"} no email visible to you ` +
  "(Brightspace hides it), so they are not listed.";
const unreadable = (count: number, total: number) =>
  `Brightspace returned an unreadable email field for ${count} of ${total} ${total === 1 ? "person" : "people"} in this course. ` +
  "Their email addresses are unknown, so they are not listed.";
const incomplete = "Brightspace did not provide the complete class list, so people may be missing. " +
  "Do not report this as everyone in the course. The answer is kept for up to an hour, so asking again sooner may give the same list.";

async function read(respond: (path: string) => unknown) {
  const requested: unknown[][] = [];
  const reasons: string[] = [];
  const api = {
    le,
    async get(path: string, options: unknown) {
      requested.push(["get", path, options]);
      return respond(path);
    },
  };
  const { call } = captureTool(server => {
    trackToolActivity(server, () => {
      const diagnostic = new CallDiagnostic("get_classlist_emails", item =>
        reasons.push([item.stage, item.reason, item.outcome].join("/")));
      return { diagnostic, finish: (outcome: "success" | "error", _ms: number, kind: unknown) =>
        diagnostic.finish(outcome, kind) } as never;
    });
    registerGetClasslistEmails(server, api as never);
  });
  const result = await call({ courseId });
  return { result, requested, reasons, text: JSON.stringify(result) };
}
const observation = (text: string, reasons: string[]) => JSON.stringify([text, reasons]);

it("separates unreadable email values from genuine hidden emails without discarding visible strings", async () => {
  const { requested, text, reasons } = await read(() => ({ Objects: [
    row("Fixture A", "alpha@example.invalid"), row("Fixture malformed 1", { shape: "fixture" }),
    row("Fixture hidden 1", null), row("Fixture B", " "), row("Fixture malformed 2", 0),
    row("Fixture malformed 3", false), row("Fixture hidden 2", ""), row("Fixture malformed 4", ["fixture"]),
    row("Fixture malformed 5", 17), row("Fixture hidden 3"),
  ], Next: null }));
  expect(requested).toStrictEqual([listRequest]);
  const expected = wire([projected("Fixture A", "alpha@example.invalid"), projected("Fixture B", " ")],
    hidden(3, 10) + " " + unreadable(5, 10));
  expect(observation(text, reasons)).toBe(observation(expected, ["emailAvailability/filtered/partial"]));
});

it("does not report an all-malformed email list as empty or hidden", async () => {
  const values = [false, true, 0, 17, {}, []];
  const { requested, text, reasons } = await read(() => values.map((value, i) => row("Fixture " + i, value)));
  expect(requested).toStrictEqual([listRequest]);
  expect(observation(text, reasons)).toBe(observation(wire([], unreadable(6, 6)), ["emailAvailability/unreadable/partial"]));
});

it("keeps the incomplete-class-list caveat and exact continuation when a readable page has a malformed email", async () => {
  const { requested, text, reasons } = await read(path => path === listPath ? { Next: "second" }
    : { Objects: [row("Fixture malformed", ["fixture"]), row("Fixture C", "charlie@example.invalid")], Next: null });
  expect(requested).toStrictEqual([listRequest, nextRequest]);
  const expected = wire([projected("Fixture C", "charlie@example.invalid")], incomplete + " " + unreadable(1, 2));
  expect(observation(text, reasons)).toBe(observation(expected, ["classlist/unreadable/partial"]));
});

it("preserves nonempty string bytes and the existing hidden null, empty and absent count", async () => {
  const { requested, text, reasons } = await read(() => ({ Objects: [
    row("Fixture A", "  alpha@example.invalid  "), row("Fixture B", " "),
    row("Fixture C", "unvalidated"), row("Fixture hidden 1", ""), row("Fixture hidden 2", null), row("Fixture hidden 3"),
  ], Next: null }));
  const expected = wire([projected("Fixture A", "  alpha@example.invalid  "), projected("Fixture B", " "),
    projected("Fixture C", "unvalidated")], hidden(3, 6));
  expect(text).toBe(expected);
  expect(reasons).toEqual(["emailAvailability/filtered/partial"]);
  expect(requested).toStrictEqual([listRequest]);
});

it("retains the existing actual empty array and genuine all-hidden output", async () => {
  for (const [response, expected, reason] of [
    [[], wire([]), "classlist/none/success"],
    [{ Objects: [row("Fixture hidden", null)], Next: null }, wire([], hidden(1, 1)), "emailAvailability/filtered/partial"],
  ] as const) {
    const { requested, text, reasons } = await read(() => response);
    expect(text).toBe(expected);
    expect(reasons).toEqual([reason]);
    expect(requested).toStrictEqual([listRequest]);
  }
});

it("retains permission and missing-resource errors without treating them as hidden email fields", async () => {
  for (const [status, kind, message] of [
    [403, "permission", "Access denied. You may not have permission to access this resource."],
    [404, "notFound", "Resource not found. The course or item may not exist, or you may not have access."],
  ] as const) {
    const { result, requested, text, reasons } = await read(() => { throw new ApiError(status, listPath, "Synthetic refusal"); });
    expect(text).toBe(errorWire(message));
    expect(resultErrorKind(result)).toBe(kind);
    expect(reasons).toEqual(["classlist/" + kind + "/error"]);
    expect(requested).toStrictEqual([listRequest]);
  }
});
