/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

// Adapted from @el2060's fork (el2060/brightspace-mcp-server, MIT) —
// permission handling rewritten to this project's ApiError/sanitizeError
// conventions and courseId naming.
//
// This is deliberately a separate, simpler tool from get_assignment_rubric:
// that one is student-facing (criteria groups + the caller's own graded
// outcome, resolved against the live /dropbox/folders/{id} + myFeedback
// routes). This one is the instructor/TA-side raw rubric table — every
// rubric attached to a folder, with no per-student outcome — matching the
// shape get_dropbox_folders already surfaces rubric names from.

import { diagnostic } from "../utils/dev-activity.js";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { readFolders, type D2LRubricFull, type D2LRubricCriterion, type D2LRubricCriteriaGroup } from "./dropbox.js";
import type { D2LApiClient } from "../api/index.js";
import { GetRubricsForObjectSchema } from "./schemas.js";
import { toolResponse, toolResponseWithNotice } from "./tool-helpers.js";
import { feedbackText, type FeedbackText } from "../utils/feedback.js";
import { log } from "../utils/logger.js";

// Two rubric shapes are read, as in get-assignment-rubric.ts:
//  - The documented one (Valence Rubric.Rubric): `CriteriaGroups`, each
//    owning a shared `Levels` column list, with one `Cells` entry per level
//    on each criterion (`Id`, and `LevelId`/`Points`/`Description` per cell).
//  - A flattened one: `Criteria` directly on the rubric, each criterion
//    listing its own `Levels` with name, points and description.
// **Why:** only the flattened shape was read, so a tenant sending the
// documented one got every rubric back with `criteria: []` (#458).

interface OutputLevel {
  levelId: number | null;
  name: string | null;
  points: number | null;
  description: string | null;
}

interface OutputCriterion {
  criterionId: number | null;
  name: string;
  group?: string;
  levels: OutputLevel[];
}

/** A level's id, whichever field the tenant put it in. */
function levelIdOf(level: { Id?: number; LevelId?: number }): number | null {
  const id = level.LevelId ?? level.Id;
  return typeof id === "number" ? id : null;
}

type Describe = (value?: FeedbackText | null) => string | null;

const MAX_RUBRIC_HTML_CACHE_ENTRIES = 64;
const MAX_RUBRIC_HTML_CACHE_KEY_LENGTH = 4096;

/** One criterion's levels, joining Cells to the group's Levels or reading them flat. */
function levelsOf(group: D2LRubricCriteriaGroup, criterion: D2LRubricCriterion, describe: Describe): OutputLevel[] {
  if (criterion.Cells?.length) {
    const groupLevels = group.Levels ?? [];
    const byId = new Map(groupLevels.map((l) => [levelIdOf(l), l]));
    return criterion.Cells.map((cell, i) => {
      // A cell names its level by LevelId; without one, cells follow the
      // group's level columns in order.
      const level = cell.LevelId !== undefined ? byId.get(cell.LevelId) : groupLevels[i];
      return {
        levelId: cell.LevelId ?? (level ? levelIdOf(level) : null),
        name: level?.Name ?? null,
        points: cell.Points ?? level?.Points ?? null,
        description: describe(cell.Description),
      };
    });
  }
  return (criterion.Levels ?? []).map((l) => ({
    levelId: levelIdOf(l),
    name: l.Name,
    points: l.Points ?? null,
    description: describe(l.Description),
  }));
}

/** Every criterion of a rubric, across both shapes; null when it carries neither. */
function criteriaOf(rubric: D2LRubricFull, describe: Describe): OutputCriterion[] | null {
  const groups: D2LRubricCriteriaGroup[] | null = rubric.CriteriaGroups?.length
    ? rubric.CriteriaGroups
    : rubric.Criteria?.length
      ? [{ Criteria: rubric.Criteria }]
      : null;
  if (!groups) return null;
  return groups.flatMap((group) =>
    (group.Criteria ?? []).map((c) => {
      const id = c.Id ?? c.CriterionId;
      return {
        criterionId: typeof id === "number" ? id : null,
        name: c.Name,
        ...(group.Name ? { group: group.Name } : {}),
        levels: levelsOf(group, c, describe),
      };
    })
  );
}

export function registerGetRubricsForObject(server: McpServer, apiClient: D2LApiClient): void {
  readTools(server).registerTool("get_rubrics_for_object", {
    title: "Get Rubrics for Dropbox Folder",
    annotations: { readOnlyHint: true },
    inputSchema: GetRubricsForObjectSchema,
    description:
      "Retrieve the full rubric table (criteria, levels, and point values) attached to a dropbox " +
      "folder, for an instructor or TA. Use get_dropbox_folders first to find folderId. Like " +
      "get_dropbox_folders, this reads the folder listing's embedded rubric data, so it is not " +
      "gated to instructor/TA accounts the way get_dropbox_submissions and get_dropbox_feedback are.",
  },
  async ({ courseId, folderId }) => {
    diagnostic()?.begin("folderRubric", "folder");
    const listing = await readFolders(apiClient, courseId, {
      courseId, folderId, folderName: null, rubrics: [], note: `Course ${courseId} was not found.`,
    }, "folder");
    if (listing.error) return listing.error;

    const folder = listing.folders.find((f) => f.Id === folderId);
    if (!folder) {
      diagnostic()?.fallback("folder", "notFound");
      return toolResponse({
        courseId,
        folderId,
        folderName: null,
        rubrics: [],
        note: `Dropbox folder ${folderId} not found in course ${courseId}.`,
      });
    }

    const rubrics = folder.Assessment?.Rubrics;
    if (!rubrics || rubrics.length === 0) {
      return toolResponse({
        courseId,
        folderId,
        folderName: folder.Name,
        rubrics: [],
        note: "No rubrics are attached to this dropbox folder.",
      });
    }

    diagnostic()?.step("criteria");
    // Reuse Markdown for repeated level descriptions only within this call.
    // The plain fallback still belongs to each individual level.
    const renderedHtml = new Map<string, string>();
    const describe: Describe = (value) => {
      const html = value?.Html;
      const cache = html && html.length <= MAX_RUBRIC_HTML_CACHE_KEY_LENGTH &&
        (renderedHtml.size < MAX_RUBRIC_HTML_CACHE_ENTRIES || renderedHtml.has(html))
        ? renderedHtml : undefined;
      return feedbackText(value, cache);
    };
    const formattedRubrics = rubrics.map((r) => {
      const criteria = criteriaOf(r, describe);
      return {
        rubricId: r.RubricId,
        name: r.Name,
        criteria: criteria ?? [],
        ...(criteria === null ? { criteriaUnavailable: true } : {}),
      };
    });

    log(
      "INFO",
      `get_rubrics_for_object: ${formattedRubrics.length} rubric(s) for folder ${folderId}`
    );

    const response = {
      courseId,
      folderId,
      folderName: folder.Name,
      maxScore: folder.Assessment?.ScoreDenominator ?? null,
      rubrics: formattedRubrics,
    };
    const unread = formattedRubrics.filter((r) => r.criteriaUnavailable);
    if (unread.length) diagnostic()?.partial("criteria");
    if (unread.length > 0) {
      return toolResponseWithNotice(
        response,
        `The folder listing named ${unread.length} rubric(s) (${unread.map((r) => `"${r.name}"`).join(", ")}) ` +
          "without their criteria, so they have criteria [] and criteriaUnavailable true. Do not tell " +
          "the user these rubrics have no criteria: call get_assignment_rubric for this folder, or " +
          "open the assignment in Brightspace."
      );
    }
    return toolResponse(response);
  });
}
