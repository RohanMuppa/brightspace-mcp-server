import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { cleanLine, parseSyncArgs, runSync, SYNC_USAGE } from "../../src/sync/sync-cli.js";
import { parseScheduleArgs, runSchedule, SCHEDULE_USAGE, type ScheduleDeps } from "../../src/sync/schedule-cli.js";

const reject = vi.hoisted(() => ({
  destination: vi.fn(async () => { throw new Error("Unexpected destination check"); }),
  sync: vi.fn(async () => { throw new Error("Unexpected sync operation"); }),
  notify: vi.fn(async () => { throw new Error("Unexpected notification"); }),
  suppress: vi.fn(() => { throw new Error("Unexpected notification change"); }),
}));
vi.mock("../../src/utils/sensitive-paths.js", () => ({
  sensitiveDestination: reject.destination, sensitiveDestinationMessage: () => "Unused fixture message",
}));
vi.mock("../../src/sync/course-sync.js", () => ({
  SyncInputError: class extends Error {}, syncCourse: reject.sync,
}));
vi.mock("../../src/tools/tool-helpers.js", () => ({
  sanitizeError: () => ({ content: [{ type: "text", text: "Unexpected fixture operation" }] }),
}));
vi.mock("../../src/utils/notify.js", () => ({
  notify: reject.notify, setApprovalNotificationsSuppressed: reject.suppress,
}));

const multiline = "--fixture\nsecond\tpart";
const rawMultiline = "Unknown option: --fixture\nsecond\tpart";
const cleanMultiline = "Unknown option: --fixture second part";
const positional = "fixture\tword\u2028second";
const rawPositional = "Unexpected argument: fixture\tword\u2028second";
const cleanPositional = "Unexpected argument: fixture word second";
const longFlag = "--" + "x".repeat(410);
const rawLong = "Unknown option: " + longFlag;
const prefix = "Unknown option: --";
const cleanLong = prefix + "x".repeat(297 - prefix.length) + "...";

function capture() {
  let stdout = "", stderr = "";
  const io = {
    stdout: (text: string) => { stdout += text; },
    stderr: (text: string) => { stderr += text; },
  };
  return { io, result: (status: number) => ({ status, stdout, stderr }) };
}

function noExternalOps() {
  for (const dep of Object.values(reject)) expect(dep).not.toHaveBeenCalled();
}

async function sync(argv: string[]) {
  const { io, result } = capture();
  const createClient = vi.fn(async () => { throw new Error("Unexpected client construction"); });
  const notify = vi.fn(async () => { throw new Error("Unexpected notification dependency"); });
  const status = await runSync(argv, io, { createClient, notify });
  expect(createClient).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  noExternalOps();
  return result(status);
}

async function schedule(argv: string[]) {
  const { io, result } = capture();
  const operation = vi.fn(async () => { throw new Error("Unexpected schedule operation"); });
  const deps: ScheduleDeps = {
    platform: "darwin", uid: 123, agentsDir: "/fixture/agents", logDir: "/fixture/logs",
    nodePath: "/fixture/node", scriptPath: "/fixture/entry.js",
    launchctl: operation,
    checkDestination: operation,
    fs: {
      mkdir: operation, chmod: operation, readdir: operation, readFile: operation,
      writeFileAtomic: operation, rm: operation, exists: operation,
    },
  };
  const status = await runSchedule(argv, io, deps);
  expect(operation).not.toHaveBeenCalled();
  noExternalOps();
  return result(status);
}

type Output = { status: number; stdout: string; stderr: string };
function diagnostic(value: Output, usage: string) {
  const suffix = "\n\n" + usage;
  expect(value.stderr.endsWith(suffix)).toBe(true);
  return value.stderr.slice(0, -suffix.length);
}

function expectedError(stderrMessage: string, usage: string, jsonMessage?: string): Output {
  return { status: 2, stdout: jsonMessage === undefined ? "" : JSON.stringify({ error: jsonMessage }) + "\n",
    stderr: stderrMessage + "\n\n" + usage };
}

describe("sync and schedule usage diagnostics share the existing printable line rule", () => {
  it("uses the same single-line message in sync JSON and stderr for a multiline option", async () => {
    const value = await sync(["--json", multiline]);
    expect(diagnostic(value, SYNC_USAGE)).toBe(cleanMultiline);
    expect(value).toStrictEqual(expectedError(cleanMultiline, SYNC_USAGE, cleanMultiline));
  });
  it("bounds a long sync usage diagnostic exactly as its JSON text", async () => {
    const value = await sync(["--json", longFlag]);
    expect(diagnostic(value, SYNC_USAGE)).toBe(cleanLong);
    expect(value).toStrictEqual(expectedError(cleanLong, SYNC_USAGE, cleanLong));
  });
  it("keeps a pasted positional sync argument on one error line without JSON", async () => {
    const value = await sync([positional]);
    expect(diagnostic(value, SYNC_USAGE)).toBe(cleanPositional);
    expect(value).toStrictEqual(expectedError(cleanPositional, SYNC_USAGE));
  });
  it("keeps a pasted multiline schedule option on one error line", async () => {
    const value = await schedule([multiline]);
    expect(diagnostic(value, SCHEDULE_USAGE)).toBe(cleanMultiline);
    expect(value).toStrictEqual(expectedError(cleanMultiline, SCHEDULE_USAGE));
  });
  it("bounds a long schedule usage diagnostic", async () => {
    const value = await schedule([longFlag]);
    expect(diagnostic(value, SCHEDULE_USAGE)).toBe(cleanLong);
    expect(value).toStrictEqual(expectedError(cleanLong, SCHEDULE_USAGE));
  });
  it("retains exact ordinary unknown and missing-course usage errors", async () => {
    expect(await sync(["--json", "--bogus"])).toStrictEqual(expectedError("Unknown option: --bogus", SYNC_USAGE, "Unknown option: --bogus"));
    expect(await schedule(["--bogus"])).toStrictEqual(expectedError("Unknown option: --bogus", SCHEDULE_USAGE));
    expect(await sync([])).toStrictEqual(expectedError("--course must be a course id (a whole number).", SYNC_USAGE));
    expect(await schedule([])).toStrictEqual(expectedError("--course must be a course id (a positive whole number).", SCHEDULE_USAGE));
  });
  it("preserves help, valid argument parsing and pure parser error values", async () => {
    expect(await sync(["--help", "--json"])).toStrictEqual({ status: 0, stdout: SYNC_USAGE, stderr: "" });
    expect(await schedule(["--help"])).toStrictEqual({ status: 0, stdout: SCHEDULE_USAGE, stderr: "" });
    expect(parseSyncArgs(["--course=42", "--dest=fixture-destination", "--existing=keep_both",
      "--module=7", "--max-files=9", "--dry-run", "--json", "--notify"])).toStrictEqual({
      courseId: 42, destination: path.resolve("fixture-destination"), existing: "keep_both",
      moduleId: 7, maxFiles: 9, dryRun: true, json: true, notify: true,
    });
    expect(parseScheduleArgs(["--course", "42", "--dest", "/fixture/dest", "--at", "8:05", "--existing", "replace"])).toStrictEqual({
      action: "add", courseId: 42, destination: "/fixture/dest", hour: 8, minute: 5, existing: "replace",
    });
    expect(parseScheduleArgs(["--list"])).toStrictEqual({ action: "list" });
    expect(parseScheduleArgs(["--remove", "--course", "7"])).toStrictEqual({ action: "remove", courseId: 7 });
    expect(parseSyncArgs([multiline])).toStrictEqual({ error: rawMultiline });
    expect(parseScheduleArgs([longFlag])).toStrictEqual({ error: rawLong });
  });
  it("retains the existing empty, ordinary, newline, tab and length normalization rule", () => {
    expect(cleanLine("")).toBe("");
    expect(cleanLine("Ordinary diagnostic")).toBe("Ordinary diagnostic");
    expect(cleanLine(rawMultiline)).toBe(cleanMultiline);
    expect(cleanLine(rawPositional)).toBe(cleanPositional);
    expect(cleanLine(rawLong)).toBe(cleanLong);
    expect(cleanLong.length).toBe(300);
  });
});
