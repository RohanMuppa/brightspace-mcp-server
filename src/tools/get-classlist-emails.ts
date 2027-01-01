/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import type { D2LApiClient } from "../api/index.js";
import { CLASSLIST_CACHED_NOTE, fetchClasslistUsers } from "./get-roster.js";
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
    let incomplete = false;
    const users = await fetchClasslistUsers(apiClient, courseId, undefined, () => { incomplete = true; });

    // Keep visible strings as sent. A malformed email field is not evidence of hiding.
    const emails: Array<{ name: string; email: string; role: string }> = [];
    let hidden = 0;
    let unreadableEmails = 0;
    for (const user of users) {
      const email = user.Email;
      if (typeof email === "string" && email) {
        emails.push({ name: user.DisplayName, email, role: user.ClasslistRoleDisplayName });
      } else if (email === null || email === undefined || email === "") {
        hidden++;
      } else {
        unreadableEmails++;
      }
    }

    log("INFO", `get_classlist_emails: ${emails.length} emails from ${users.length} users in course ${courseId}`);

    // The list itself stays a bare array, so what is missing from it is said in a block of its own.
    const notices: string[] = [];
    if (incomplete) {
      diagnostic()?.partial("classlist", "unreadable");
      notices.push(
        "Brightspace did not provide the complete class list, so people may be missing. " +
        `Do not report this as everyone in the course. ${CLASSLIST_CACHED_NOTE}`
      );
    }
    // People whose email Brightspace hides are left out of the list. Say
    // so, or a partial list reads as the whole class and an all-hidden
    // course reads as an empty one.
    if (hidden > 0) {
      diagnostic()?.partial("emailAvailability", "filtered");
      const who = hidden === 1 ? "person" : "people";
      const has = hidden === 1 ? "has" : "have";
      notices.push(
        `${hidden} of ${users.length} ${who} in this course ${has} no email visible to you ` +
        `(Brightspace hides it), so they are not listed.`
      );
    }
    if (unreadableEmails > 0) {
      diagnostic()?.partial("emailAvailability", "unreadable");
      notices.push(
        `Brightspace returned an unreadable email field for ${unreadableEmails} of ${users.length} ${users.length === 1 ? "person" : "people"} in this course. ` +
        "Their email addresses are unknown, so they are not listed."
      );
    }
    return notices.length > 0 ? toolResponseWithNotice(emails, notices.join(" ")) : toolResponse(emails);
  });
}
