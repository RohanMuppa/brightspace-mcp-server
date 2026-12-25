/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT. See LICENSE file for details.
 *
 * Reset and restore move a person's sign-in and app settings, so they run
 * only for a person at a real terminal, and never under a running server or
 * sign-in.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { inspectLockOwner } from "../auth/auth-lock.js";
import { readRuntimeAddress } from "../runtime-address.js";
import type { FreshUserDeps } from "./context.js";

const nonEmpty = (value: string) => value !== "";
const truthy = (value: string) => value !== "" && value !== "0" && value.toLowerCase() !== "false";

/**
 * Variables an AI agent's shell sets. Some are also set in a person's IDE
 * terminal (CLAUDECODE in an IDE extension's terminal), which is why the
 * refusal points to a plain terminal window. Variables a normal IDE terminal
 * sets on its own (CURSOR_TRACE_ID, CLAUDE_CODE_SSE_PORT, TERM_PROGRAM,
 * REPL_ID, COPILOT_MODEL) are deliberately absent. AGENT is a generic name
 * other software sets too, so "0" and "false" do not count.
 */
export const AGENT_ENV_VARS: { name: string; present(value: string): boolean }[] = [
  ...[
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CODEX_THREAD_ID",
    "CODEX_CI",
    "CODEX_SANDBOX",
    "CODEX_SANDBOX_NETWORK_DISABLED",
    "CURSOR_AGENT",
    "GEMINI_CLI",
    "CLINE_ACTIVE",
    "AUGMENT_AGENT",
    "OPENCODE",
    "AMP_CURRENT_THREAD_ID",
    "GOOSE_TERMINAL",
    "COPILOT_AGENT_SESSION_ID",
    "ANTIGRAVITY_AGENT",
  ].map((name) => ({ name, present: (_value: string) => true })),
  { name: "AI_AGENT", present: nonEmpty },
  { name: "AGENT", present: truthy },
];

/** Why this shell is not a person at a terminal, or null when it is. Checked in this order. */
export function notAHuman(deps: Pick<FreshUserDeps, "env" | "isTTY">, command: string): string | null {
  const ci = deps.env.CI;
  if (ci !== undefined && truthy(ci)) return `${command} does not run in CI (CI is set). It moves your sign-in and app settings, so run it yourself in a terminal.`;
  const agent = AGENT_ENV_VARS.find(({ name, present }) => deps.env[name] !== undefined && present(deps.env[name]!));
  if (agent) {
    return `${command} does not run from an AI agent's shell (${agent.name} is set). Run it yourself from a plain terminal window, not one inside an AI app or IDE.`;
  }
  if (!deps.isTTY.stdin || !deps.isTTY.stdout) return `${command} needs a person at a terminal (stdin or stdout is not a terminal). Run it yourself in a terminal window.`;
  return null;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function subdirs(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

/** What is using a session folder right now: a running shared server or a sign-in in progress. Null when nothing is. */
export async function liveSessionUse(root: string): Promise<string | null> {
  for (const dir of [root, ...subdirs(path.join(root, "accounts"))]) {
    const owner = await inspectLockOwner(path.join(dir, ".auth.lock"));
    if (owner && !owner.gone) return "a sign-in is in progress";
    for (const runtime of subdirs(path.join(dir, "shared-runtime"))) {
      const address = await readRuntimeAddress(runtime);
      if (address && isAlive(address.pid)) return `the shared server is running (pid ${address.pid})`;
    }
  }
  return null;
}
