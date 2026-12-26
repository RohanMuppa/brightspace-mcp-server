/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import type { D2LApiClient } from "../api/index.js";
import { fetchClasslistUsers } from "./get-roster.js";
import { GetClasslistEmailsSchema } from "./schemas.js";
import { toolResponse, toolResponseWithNotice } from "./tool-helpers.js";
import { log } from "../utils/logger.js";

export function registerGetClasslistEmails(server: McpServer, apiClient: D2LApiClient): void {
  readTools(server).registerTool("get_classlist_emails", {
    title: "Get Classlist Emails",
    annotations: { readOnlyHint: true },
    inputSchema: GetClasslistEmailsSchema,
    description:
      "Fetch all email addresses for everyone in a course — instructors, TAs, and students. " +
      "Use this when the user wants a list of emails for a class, needs to email the whole class, " +
      "or wants contact info for everyone enrolled.",
  },
  async ({ courseId }) => {
    diagnostic()?.begin("classlist", "classlist");
    const users = await fetchClasslistUsers(apiClient, courseId);

    // Extract emails, filtering out nulls (privacy-hidden)
    const emails = users
      .filter((user) => user.Email)
      .map((user) => ({
        name: user.DisplayName,
        email: user.Email,
        role: user.ClasslistRoleDisplayName,
      }));

    log("INFO", `get_classlist_emails: ${emails.length} emails from ${users.length} users in course ${courseId}`);

    // People whose email Brightspace hides are left out of the list. Say
    // so, or a partial list reads as the whole class and an all-hidden
    // course reads as an empty one.
    const hidden = users.length - emails.length;
    if (hidden > 0) {
      diagnostic()?.partial("emailAvailability", "filtered");
      const who = hidden === 1 ? "person" : "people";
      const has = hidden === 1 ? "has" : "have";
      return toolResponseWithNotice(
        emails,
        `${hidden} of ${users.length} ${who} in this course ${has} no email visible to you ` +
        `(Brightspace hides it), so they are not listed.`
      );
    }
    return toolResponse(emails);
  });
}

