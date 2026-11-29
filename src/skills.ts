/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { fileURLToPath } from "node:url";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { log } from "./utils/logger.js";

/** The `skills/` folder shipped in the package, next to `build/`. */
export const BUNDLED_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));

/**
 * Read the skills that ship with the package into one catalog, once per
 * runtime. The catalog holds metadata only; each served file is read from the
 * folder on demand. Skills are a convenience for clients that load them, so a
 * folder that is missing or invalid is logged and the server runs without
 * skills rather than failing to start.
 */
export async function loadBundledSkills(root: string = BUNDLED_SKILLS_DIR): Promise<SkillCatalog | undefined> {
  try {
    const catalog = await loadSkills(root, {
      onWarning: (warning) => log("WARN", `Skill ${warning.path}: ${warning.message}`),
    });
    log("DEBUG", `Skills loaded: ${catalog.entries.map((skill) => skill.frontmatter.name).join(", ") || "none"}`);
    return catalog;
  } catch (error) {
    log("WARN", "Could not load the bundled skills; serving without them", error);
    return undefined;
  }
}
