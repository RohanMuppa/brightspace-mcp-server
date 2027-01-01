/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * `schedule` — run `sync --notify` for one course every day at a set time,
 * through a per-user launchd agent (macOS only; #424). Nothing here needs
 * administrator rights: the agent lives in ~/Library/LaunchAgents.
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
// launchd is macOS: its paths are always POSIX, whatever machine the tests run on.
import { posix as path } from "node:path";
import { writeFileAtomic } from "../utils/atomic-write.js";
import { sensitiveDestination, sensitiveDestinationMessage } from "../utils/sensitive-paths.js";
import { cleanLine, courseFlags, existingMode, processIO, wholeNumber, type SyncCliIO } from "./sync-cli.js";

export const SCHEDULE_USAGE = `Usage: brightspace-mcp-server schedule --course <id> --dest <dir> --at HH:MM [--existing <mode>]
       brightspace-mcp-server schedule --list
       brightspace-mcp-server schedule --remove --course <id>

Run "sync --notify" for a course every day at a set time, as a per-user
launchd agent (macOS only). A notification shows when files arrive or the
sign-in has expired.

Options:
  --course <id>        Course (org unit) id. Required to add or remove.
  --dest <dir>         Directory to save into, under the same rules as sync. Required to add.
  --at HH:MM           Time of day, 24-hour, local time. Required to add.
  --existing <mode>    skip (default), replace or keep_both, as for sync
  --list               Show the schedules this tool created
  --remove             Stop and delete the schedule for --course
  --help               Show this help

Adding a schedule for a course that already has one replaces it.
Exit status: 0 done, 1 failed, 2 usage error or not supported on this system.
`;

export const LABEL_PREFIX = "com.brightspace-mcp-server.sync.";

export interface LaunchctlResult { code: number; stderr: string }

export interface ScheduleFs {
  mkdir: (dir: string, options: { recursive: true; mode?: number }) => Promise<unknown>;
  chmod: (dir: string, mode: number) => Promise<unknown>;
  readdir: (dir: string) => Promise<string[]>;
  readFile: (file: string) => Promise<string>;
  writeFileAtomic: (file: string, data: string, options: { mode: number }) => Promise<void>;
  rm: (file: string) => Promise<void>;
  exists: (file: string) => Promise<boolean>;
}

export interface ScheduleDeps {
  platform: NodeJS.Platform;
  uid: number;
  /** ~/Library/LaunchAgents */
  agentsDir: string;
  /** Where the agent's stdout/stderr log goes. */
  logDir: string;
  nodePath: string;
  scriptPath: string;
  /** The environment to take D2L_* settings from. Default: none. */
  env?: NodeJS.ProcessEnv;
  /** Resolves symlinks; defaults to fs.realpath. */
  realpath?: (file: string) => Promise<string>;
  /** Stable node locations to prefer over a versioned install path. */
  nodeCandidates?: string[];
  sleep?: (ms: number) => Promise<void>;
  launchctl: (args: string[]) => Promise<LaunchctlResult>;
  fs: ScheduleFs;
  /** The destination rule `sync` uses: a reason when refused, else null. */
  checkDestination: (dir: string) => Promise<string | null>;
}

export type ScheduleIO = SyncCliIO;

export type ParsedScheduleArgs =
  | { help: true }
  | { error: string }
  | { action: "list" }
  | { action: "remove"; courseId: number }
  | { action: "add"; courseId: number; destination: string; hour: number; minute: number; existing: string };

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function parseScheduleArgs(argv: string[]): ParsedScheduleArgs {
  const flags = courseFlags(argv, ["--at"], ["--list", "--remove"]);
  if (!(flags instanceof Map)) return flags;
  if (flags.has("--list") && flags.has("--remove")) return { error: "Use --list or --remove, not both." };

  if (flags.has("--list")) {
    return flags.size > 1 ? { error: "--list takes no other options." } : { action: "list" };
  }
  const courseId = wholeNumber(flags.get("--course"));
  if (!courseId) return { error: "--course must be a course id (a positive whole number)." };
  if (flags.has("--remove")) {
    return flags.size > 2 ? { error: "--remove takes only --course." } : { action: "remove", courseId };
  }
  const dest = flags.get("--dest");
  if (!dest?.trim()) return { error: "--dest is required: the directory to save the course into." };
  if (CONTROL.test(dest)) return { error: "--dest must not contain control characters." };
  const at = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(flags.get("--at") ?? "");
  if (!at) return { error: "--at must be a time of day as HH:MM, 24-hour (for example 08:00)." };
  const existing = existingMode(flags);
  if (typeof existing !== "string") return existing;
  return { action: "add", courseId, destination: path.resolve(dest), hour: Number(at[1]), minute: Number(at[2]), existing };
}

/** Escape a value for an XML text node or attribute. */
export function xmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

const xmlUnescape = (text: string): string =>
  text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

export const labelFor = (courseId: number): string => `${LABEL_PREFIX}${courseId}`;

/**
 * Settings a scheduled run needs to behave like the user's own runs. An
 * explicit allowlist of NON-secret names: anything else (tokens, cookies,
 * passwords, TOTP and HTTP secrets, and any name added later) is never written
 * into a plist, which is readable by the user's other processes.
 */
export const SCHEDULE_ENV_ALLOWLIST = [
  "D2L_BASE_URL", "D2L_SESSION_DIR", "D2L_USERNAME", "D2L_INCLUDE_COURSES", "D2L_EXCLUDE_COURSES",
  "D2L_DOWNLOAD_ROOTS", "D2L_NOTIFY", "D2L_HEADLESS", "D2L_REMEMBER_MFA", "D2L_PASSWORDLESS",
  "D2L_NO_UPDATE_CHECK", "D2L_CURRENT_ONLY", "D2L_ACTIVE_ONLY", "D2L_CAMPUS", "D2L_TOKEN_TTL",
] as const;

/** The allowlisted settings that are set (non-empty, one line), plus a minimal PATH that finds node. */
export function scheduleEnvironment(env: NodeJS.ProcessEnv, nodePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SCHEDULE_ENV_ALLOWLIST) {
    const value = env[name];
    if (typeof value === "string" && value.trim() !== "" && !CONTROL.test(value)) out[name] = value;
  }
  out.PATH = [path.dirname(nodePath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter((dir, i, all) => all.indexOf(dir) === i).join(":");
  return out;
}

const STABLE_NODE = ["/opt/homebrew/bin/node", "/usr/local/bin/node"];
const VERSIONED_NODE = /\/(Cellar|\.nvm|nvm|\.fnm|fnm|\.volta|\.asdf|nodenv|\.nodenv|mise)\//;

/**
 * The node to put in the plist. An install under a versioned directory
 * (Homebrew Cellar, nvm, fnm...) vanishes on upgrade, so a stable symlink
 * that resolves to the same binary is preferred; with none, the versioned
 * path is used and a warning says it may break.
 */
export async function chooseNodePath(
  execPath: string,
  realpath: (file: string) => Promise<string> = (f) => fs.realpath(f),
  candidates: string[] = STABLE_NODE,
): Promise<{ path: string; warning?: string }> {
  if (candidates.includes(execPath)) return { path: execPath };
  const target = await realpath(execPath).catch(() => execPath);
  for (const candidate of candidates) {
    if ((await realpath(candidate).catch(() => null)) === target) return { path: candidate };
  }
  if (!VERSIONED_NODE.test(execPath)) return { path: execPath };
  return {
    path: execPath,
    warning: `Warning: node is at a versioned path (${execPath}) that disappears when node is upgraded, and no stable link (${candidates.join(", ")}) points to it. The schedule will stop working after an upgrade; run schedule again then.`,
  };
}

export interface PlistInput {
  courseId: number;
  destination: string;
  existing: string;
  hour: number;
  minute: number;
  nodePath: string;
  scriptPath: string;
  logFile: string;
  /** Environment variables for the run (already filtered by scheduleEnvironment). */
  env?: Record<string, string>;
}

function envBlock(env: Record<string, string> | undefined): string {
  const names = Object.keys(env ?? {}).sort();
  if (!env || names.length === 0) return "";
  return `  <key>EnvironmentVariables</key>
  <dict>
${names.map((name) => `    <key>${xmlEscape(name)}</key>\n    <string>${xmlEscape(env[name])}</string>`).join("\n")}
  </dict>
`;
}

export function buildPlist(input: PlistInput): string {
  const args = [input.nodePath, input.scriptPath, "sync", "--course", String(input.courseId), "--dest", input.destination, "--existing", input.existing, "--notify"];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(labelFor(input.courseId))}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n")}
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${input.hour}</integer>
    <key>Minute</key>
    <integer>${input.minute}</integer>
  </dict>
${envBlock(input.env)}  <key>StandardOutPath</key>
  <string>${xmlEscape(input.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(input.logFile)}</string>
</dict>
</plist>
`;
}

export interface ListedSchedule { courseId: number; time: string; destination: string }

/** Read back one of our plists; null when it is not shaped like one. */
export function parsePlist(text: string, courseId: number): ListedSchedule | null {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  const hour = /<key>Hour<\/key>\s*<integer>(\d+)<\/integer>/.exec(text)?.[1];
  const minute = /<key>Minute<\/key>\s*<integer>(\d+)<\/integer>/.exec(text)?.[1];
  if (array === undefined || hour === undefined || minute === undefined) return null;
  const args = [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => xmlUnescape(m[1]));
  const dest = args[args.indexOf("--dest") + 1];
  if (args.indexOf("--dest") < 0 || dest === undefined || !dest.trim()) return null;
  return { courseId, time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`, destination: dest };
}

/** The plist's own Label, or null when it has none. */
export function plistLabel(text: string): string | null {
  const raw = /<key>Label<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(text)?.[1];
  return raw === undefined ? null : xmlUnescape(raw);
}

const OUR_PLIST = new RegExp(`^${LABEL_PREFIX.replace(/\./g, "\\.")}([1-9]\\d*)\\.plist$`);

/** Run `schedule` and return the process exit code. */
export async function runSchedule(argv: string[], io: ScheduleIO, deps: ScheduleDeps): Promise<number> {
  const args = parseScheduleArgs(argv);
  if ("help" in args) {
    io.stdout(SCHEDULE_USAGE);
    return 0;
  }
  if ("error" in args) {
    io.stderr(`${args.error}\n\n${SCHEDULE_USAGE}`);
    return 2;
  }
  if (deps.platform !== "darwin") {
    io.stderr("schedule is not supported yet on this system: it uses macOS launchd. Run sync from your own scheduler (cron, systemd timer or Task Scheduler) with --notify if you like.\n");
    return 2;
  }

  const domain = `gui/${deps.uid}`;
  const fail = (message: string, code = 1): number => {
    io.stderr(`${cleanLine(message)}\n`);
    return code;
  };
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  try {
    if (args.action === "list") {
      const names = (await deps.fs.readdir(deps.agentsDir).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
        throw error;
      })).sort();
      const rows: ListedSchedule[] = [];
      for (const name of names) {
        const match = OUR_PLIST.exec(name);
        if (!match) continue;
        const courseId = Number(match[1]);
        const text = await deps.fs.readFile(path.join(deps.agentsDir, name)).catch(() => "");
        if (text !== "" && plistLabel(text) !== labelFor(courseId)) {
          io.stderr(`${cleanLine(`Skipping ${name}: its Label is not ${labelFor(courseId)}, so it is not a schedule this tool made.`)}\n`);
          continue;
        }
        const parsed = parsePlist(text, courseId);
        rows.push(parsed ?? { courseId, time: "?", destination: "(unreadable)" });
      }
      if (rows.length === 0) io.stdout("No scheduled syncs.\n");
      for (const row of rows) io.stdout(`${cleanLine(`course ${row.courseId}  daily at ${row.time}  ${row.destination}`)}\n`);
      return 0;
    }

    const { courseId } = args;
    const label = labelFor(courseId);
    const file = path.join(deps.agentsDir, `${label}.plist`);
    const target = `${domain}/${label}`;
    const isOurs = async () => plistLabel(await deps.fs.readFile(file).catch(() => "")) === label;
    const tryLaunchctl = (...args: string[]) => deps.launchctl(args).catch(() => ({ code: 1 }));

    // Wait for the label to disappear before replacing or deleting the plist.
    const stopSchedule = async (): Promise<boolean> => {
      if (!(await isOurs())) {
        const action = args.action === "remove" ? "removing" : "replacing";
        fail(`Not ${action} ${file}: its Label is not ${label}, so it is not a schedule this tool made.`);
        return false;
      }
      if ((await tryLaunchctl("bootout", target)).code !== 0 && await isOurs()) await tryLaunchctl("unload", file);
      for (let i = 0; i < 10; i++) {
        if ((await tryLaunchctl("print", target)).code !== 0) return true;
        await sleep(100);
      }
      io.stderr(`${cleanLine(`launchd still has ${label} loaded, so nothing was changed.`)} Stop it yourself with: launchctl bootout ${target}\n`);
      return false;
    };

    if (args.action === "remove") {
      if (!(await deps.fs.exists(file))) return fail(`No schedule for course ${courseId}.`);
      if (!(await stopSchedule())) return 1;
      await deps.fs.rm(file);
      io.stdout(`Removed the schedule for course ${courseId}.\n`);
      return 0;
    }

    // Checked before anything is written: a refused destination leaves nothing behind.
    const refused = await deps.checkDestination(args.destination);
    if (refused) return fail(sensitiveDestinationMessage(args.destination, refused), 2);
    const logFile = path.join(deps.logDir, `sync-${courseId}.log`);
    await deps.fs.mkdir(deps.agentsDir, { recursive: true });
    await deps.fs.mkdir(deps.logDir, { recursive: true, mode: 0o700 });
    // mkdir leaves an existing directory's mode alone: the log holds file names, so tighten it.
    await deps.fs.chmod(deps.logDir, 0o700).catch(() => undefined);
    const node = await chooseNodePath(deps.nodePath, deps.realpath, deps.nodeCandidates);
    const replacing = await deps.fs.exists(file);
    if (replacing && !(await stopSchedule())) return 1;
    await deps.fs.writeFileAtomic(file, buildPlist({
      ...args, nodePath: node.path, scriptPath: deps.scriptPath, logFile, env: scheduleEnvironment(deps.env ?? {}, node.path),
    }), { mode: 0o600 });
    let loaded = await deps.launchctl(["bootstrap", domain, file]);
    if (loaded.code !== 0 && replacing) {
      // The old job can linger a moment after bootout; one retry rides it out.
      await sleep(500);
      loaded = await deps.launchctl(["bootstrap", domain, file]);
    }
    if (loaded.code !== 0) loaded = await deps.launchctl(["load", file]);
    if (loaded.code !== 0) {
      // No dead schedule: --list must not show one that never ran.
      await deps.fs.rm(file).catch(() => undefined);
      return fail(`The schedule was written to ${file} but launchctl could not load it, so it was removed again: ${loaded.stderr || `exit ${loaded.code}`}`);
    }
    if (node.warning) io.stderr(`${cleanLine(node.warning)}\n`);
    if (deps.scriptPath.includes(`${path.sep}_npx${path.sep}`)) {
      io.stderr("Warning: this copy runs from the npx cache, which can be cleaned. Install it globally (npm install -g brightspace-mcp-server) and run schedule again for a lasting schedule.\n");
    }
    io.stdout(`Scheduled course ${args.courseId} daily at ${String(args.hour).padStart(2, "0")}:${String(args.minute).padStart(2, "0")} into ${args.destination}. Log: ${logFile}\n`);
    return 0;
  } catch (error) {
    const action = args.action === "list" ? "Could not list scheduled syncs" : "Could not change the schedule";
    return fail(`${action}: ${error instanceof Error ? error.message : "unexpected error"}`);
  }
}

const realFs: ScheduleFs = {
  mkdir: (dir, options) => fs.mkdir(dir, options),
  chmod: (dir, mode) => fs.chmod(dir, mode),
  readdir: (dir) => fs.readdir(dir),
  readFile: (file) => fs.readFile(file, "utf8"),
  writeFileAtomic: (file, data, options) => writeFileAtomic(file, data, options),
  rm: (file) => fs.rm(file, { force: true }),
  exists: (file) => fs.access(file).then(() => true, () => false),
};

const runLaunchctl = (args: string[]): Promise<LaunchctlResult> =>
  new Promise((resolve) => {
    execFile("/bin/launchctl", args, { timeout: 15000, windowsHide: true }, (error, _stdout, stderr) => {
      const code = !error ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stderr: String(stderr ?? "").trim() });
    });
  });

/** Entry point for `brightspace-mcp-server schedule`. */
export async function main(): Promise<void> {
  const { resolveSessionLocation } = await import("../utils/config.js");
  const entry = process.argv[1] ? await fs.realpath(process.argv[1]).catch(() => path.resolve(process.argv[1])) : "";
  process.exitCode = await runSchedule(process.argv.slice(3), processIO, {
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    agentsDir: path.join(os.homedir(), "Library", "LaunchAgents"),
    logDir: path.join(resolveSessionLocation().sessionRoot, "logs"),
    env: process.env,
    nodePath: process.execPath,
    scriptPath: entry,
    launchctl: runLaunchctl,
    fs: realFs,
    checkDestination: (dir) => sensitiveDestination(dir),
  });
}
