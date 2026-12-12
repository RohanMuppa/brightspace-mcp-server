import * as fs from "node:fs/promises";
import path from "node:path";
import { sensitiveDestination, sensitiveDestinationMessage } from "../utils/sensitive-paths.js";
import { errorResponse } from "./tool-helpers.js";

/** The reason a folder cannot take the file, or null when it can. */
export async function folderProblem(dir: string, tool: "download" | "submission" | "calendar", mustExist = true) {
  if (!path.isAbsolute(dir)) {
    const example = tool === "calendar" ? "Documents" : "Downloads";
    const message = tool === "submission"
      ? "downloadPath must be an absolute path (e.g., /Users/username/Downloads or C:\\Users\\username\\Downloads)"
      : `Download path must be an absolute path (e.g., /Users/username/${example} on Mac or C:\\Users\\username\\${example} on Windows)`;
    return errorResponse(message, "invalidInput");
  }
  if (mustExist) {
    try {
      if (!(await fs.stat(dir)).isDirectory()) {
        const field = tool === "submission" ? "downloadPath" : "Download path";
        return errorResponse(`${field} is not a directory: ${dir}`, "destination");
      }
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        return errorResponse(`Download directory does not exist: ${dir}. Create it, then retry, or choose an existing directory.`, "destination");
      }
      throw error;
    }
  }
  const protectedReason = await sensitiveDestination(dir);
  return protectedReason ? errorResponse(sensitiveDestinationMessage(dir, protectedReason), "destination") : null;
}
