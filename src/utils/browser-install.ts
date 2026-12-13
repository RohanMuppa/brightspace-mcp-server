/**
 * Brightspace MCP Server. Copyright (c) 2026 Rohan Muppa. MIT licensed.
 *
 * Browser downloads are disposable; installed dependency code is not.
 * Repair downloads through this installation's own Playwright CLI. Sign-in
 * repairs only a missing executable and retries once; it never runs npm.
 */

import type { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** Run the installation that reported the error, even from another project. */
export const BROWSER_REPAIR_COMMAND = `node "${fileURLToPath(new URL("../index.js", import.meta.url)).replaceAll("\\", "/")}" repair`;

export function dependencyRepairHint(): string {
  const root = fileURLToPath(new URL("../../", import.meta.url)).replaceAll("\\", "/");
  const reinstall = root.split("/").includes("node_modules")
    ? `npm install --prefix "${root}" --omit=dev`
    : `npm ci --prefix "${root}", then npm run build in that directory`;
  return "Playwright's package code is missing. Restore this installation's declared dependencies with " +
    `${reinstall}, then run: ${BROWSER_REPAIR_COMMAND}`;
}

export class BrowserInstallError extends Error {
  constructor(readonly dependencyMissing = false, detail?: string) {
    super(dependencyMissing ? dependencyRepairHint() : [detail, PLAYWRIGHT_INSTALL_HINT].filter(Boolean).join(" "));
    this.name = "BrowserInstallError";
  }
}

export function isMissingPlaywrightError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
    /playwright/.test(error instanceof Error ? error.message : "");
}

export const PLAYWRIGHT_INSTALL_HINT =
  "Chromium is missing or could not be restored. It may have been removed after installation, " +
  `or the install script may have been skipped. Run: ${BROWSER_REPAIR_COMMAND}`;

/** True when an error is Playwright reporting that no browser binary exists. */
export function isMissingBrowserError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!message) return false;
  return /Executable doesn't exist|Failed to launch.*because executable doesn't exist/i.test(
    message
  );
}

export interface ChromiumStatus {
  /**
   * The browser background sign-in uses (Playwright's headless shell),
   * found by really launching it. "unknown" means the launch failed for a
   * reason other than a missing browser, such as an agent's sandbox.
   */
  headless: "present" | "missing" | "unknown" | "dependency_missing";
  /** The full browser that "show me the sign-in page" opens. */
  visible: boolean;
  /** Why `headless` is "unknown". */
  detail?: string;
}

export interface ChromiumProbe {
  launchHeadless: () => Promise<void>;
  executablePath: () => Promise<string>;
  existsSync: (p: string) => boolean;
}

const defaultProbe: ChromiumProbe = {
  async launchHeadless() {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true, timeout: 30000 });
    await browser.close();
  },
  async executablePath() {
    const { chromium } = await import("playwright");
    return chromium.executablePath();
  },
  existsSync: fs.existsSync,
};

/** Whether both browsers sign-in can use are installed. Never opens a window. */
export async function chromiumStatus(overrides: Partial<ChromiumProbe> = {}): Promise<ChromiumStatus> {
  const probe = { ...defaultProbe, ...overrides };
  let headless: ChromiumStatus["headless"] = "present";
  let detail: string | undefined;
  try {
    await probe.launchHeadless();
  } catch (error) {
    if (isMissingPlaywrightError(error)) {
      headless = "dependency_missing";
    } else if (isMissingBrowserError(error)) {
      headless = "missing";
    } else {
      headless = "unknown";
      detail = (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 200);
    }
  }
  let visible = false;
  try {
    visible = probe.existsSync(await probe.executablePath());
  } catch {
    visible = false;
  }
  return { headless, visible, ...(detail ? { detail } : {}) };
}

/** True when sign-in has every browser it might need. */
export function chromiumReady(status: ChromiumStatus): boolean {
  return status.headless === "present" && status.visible;
}

/** One repair and one retry; unrelated launch failures never download anything.
 * Authentication already holds its process lock; Playwright's installer also
 * locks the shared browser cache across installations and accounts.
 */
export async function launchWithBrowserRecovery<T>(
  launch: () => Promise<T>,
  install: () => Promise<InstallResult> = installChromium,
  progress: () => void = () => console.error("Restoring Chromium for Brightspace sign-in..."),
): Promise<T> {
  try {
    return await launch();
  } catch (error) {
    if (isMissingPlaywrightError(error)) throw new BrowserInstallError(true);
    if (!isMissingBrowserError(error)) throw error;
  }
  progress();
  let installed: InstallResult;
  try { installed = await install(); } catch { throw new BrowserInstallError(); }
  if (!installed.ok) throw new BrowserInstallError(false, installed.message);
  try {
    return await launch();
  } catch (error) {
    if (isMissingPlaywrightError(error)) throw new BrowserInstallError(true);
    if (isMissingBrowserError(error)) throw new BrowserInstallError();
    throw error;
  }
}

type InstallResult = { ok: boolean; message?: string };

export interface InstallChromiumOptions {
  spawnImpl?: typeof spawn;
  execPath?: string;
  cliPath?: string;
  timeoutMs?: number;
}

// npm postinstall also runs in a source checkout before TypeScript is built.
export const { playwrightCliPath, installChromium }: {
  playwrightCliPath: () => string;
  installChromium: (options?: InstallChromiumOptions) => Promise<InstallResult>;
} = createRequire(import.meta.url)("../../scripts/install-browser.cjs");
