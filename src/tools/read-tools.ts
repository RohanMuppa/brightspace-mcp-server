import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { log } from "../utils/logger.js";
import { sanitizeError } from "./tool-helpers.js";

/** Only for reads with ordinary argument logging and the standard error response. */
export function readTools(server: McpServer) {
  return {
    registerTool<S extends z.ZodObject>(
      name: string,
      config: { title: string; annotations: { readOnlyHint: true }; description: string; inputSchema: S },
      handle: (args: z.output<S>) => Promise<CallToolResult>,
    ) {
      const { title, annotations, description } = config;
      const inputSchema: z.ZodObject = config.inputSchema;
      server.registerTool(name, { title, annotations, description, inputSchema }, async (args: unknown) => {
        try {
          log("DEBUG", `${name} tool called`, { args });
          return await handle(config.inputSchema.parse(args));
        } catch (error) {
          return sanitizeError(error);
        }
      });
    },
  };
}

