/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { writeFileAtomicSync } from "./atomic-write.js";

/** JSON schema for ~/.brightspace-mcp/config.json */
export interface ConfigStoreData {
  baseUrl?: string;
  username?: string;
  /** Read only for migration from v1. Never written by saveConfigStore. */
  password?: string;
  /**
   * An authenticator enrollment on its way to the native credential store.
   * Setup input only: like `password`, saveConfigStore refuses to write it,
   * so the seed can never reach config.json.
   */
  totpUri?: string;
  campus?: string;
  sessionDir?: string;
  tokenTtl?: number;
  headless?: boolean;
  /**
   * Tick Microsoft's "Don't ask again" box so later sign-ins can skip the
   * second factor. Asked by setup, off by default; D2L_REMEMBER_MFA overrides.
   */
  rememberMfa?: boolean;
  /**
   * Sign in with Microsoft Entra's passwordless phone approval, so no
   * password is saved. Off by default and no longer asked by setup, which
   * clears it; D2L_PASSWORDLESS overrides.
   */
  passwordless?: boolean;
  includeCourses?: number[];
  excludeCourses?: number[];
  activeOnly?: boolean;
  /**
   * Only include courses whose Access.StartDate ≤ now ≤ Access.EndDate,
   * matching Brightspace's "Current Courses" widget. Overridable via
   * D2L_CURRENT_ONLY.
   */
  currentOnly?: boolean;
  /**
   * Not read for reporting any more. Setup still saves 2 for older versions:
   * 8.1.3 reads 1 as enabled, and 8.2.0 to 8.3.5 report on a new installation
   * only with 2 and stop asking an existing one.
   */
  telemetryNotice?: number;
  telemetryInstallation?: "new" | "existing";
  /** An explicit answer only. Absent means the default, which is on. */
  telemetryConsent?: boolean;
  telemetrySetupPending?: boolean;
  telemetryExtras?: import("./telemetry-settings.js").ReportChoices;
}

/**
 * What a config.json that exists but cannot be read counts as. It may hold a
 * saved no to usage reports, so reporting stays off instead of taking the
 * default that applies when there is no file.
 */
export const UNREADABLE_CONFIG: Readonly<ConfigStoreData> = { telemetryConsent: false };

const CONFIG_DIR = path.join(os.homedir(), ".brightspace-mcp");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

export function configStoreExists(): boolean {
  return fs.existsSync(CONFIG_FILE);
}

export function loadConfigStore(): ConfigStoreData {
  const raw = fs.readFileSync(CONFIG_FILE, "utf-8");
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("Configuration must contain a JSON object.");
  }
  return parsed as ConfigStoreData;
}

export function saveConfigStore(config: ConfigStoreData): void {
  if (config.password !== undefined || config.totpUri !== undefined) {
    throw new Error("Secrets must be saved in the native credential store before saving configuration.");
  }
  const isWindows = process.platform === "win32";
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, ...(isWindows ? {} : { mode: 0o700 }) });
  }
  writeFileAtomicSync(
    CONFIG_FILE,
    JSON.stringify(config, null, 2) + "\n",
    isWindows ? {} : { mode: 0o600 }
  );
}

export function getConfigStorePath(): string {
  return CONFIG_FILE;
}
