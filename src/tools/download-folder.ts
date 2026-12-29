import * as fs from "node:fs/promises";
import path from "node:path";
import { isNetworkOrDevicePath, sensitiveDestination, sensitiveDestinationMessage } from "../utils/sensitive-paths.js";
import { errorResponse } from "./tool-helpers.js";
import { diagnostic } from "../utils/dev-activity.js";

/**
 * The reason a folder cannot take the file, or null when it can. `diagnose` also names the refusal in
 * the call's anonymous diagnostic, for the tools whose diagnostics distinguish destination problems.
 */
export async function folderProblem(dir: string, tool: "download" | "submission" | "calendar", mustExist = true, diagnose = false) {
  if (!path.isAbsolute(dir)) {
    const example = tool === "calendar" ? "Documents" : "Downloads";
    const message = tool === "submission"
      ? "downloadPath must be an absolute path (e.g., /Users/username/Downloads or C:\\Users\\username\\Downloads)"
      : `Download path must be an absolute path (e.g., /Users/username/${example} on Mac or C:\\Users\\username\\${example} on Windows)`;
    return errorResponse(message, "invalidInput");
  }
  // A network path is judged before it is opened: statting \\host\share makes Windows sign in to that host.
  if (isNetworkOrDevicePath(dir)) {
    const networkReason = await sensitiveDestination(dir);
    if (networkReason) {
      if (diagnose) diagnostic()?.fail("forbiddenDestination");
      return errorResponse(sensitiveDestinationMessage(dir, networkReason), "destination");
    }
  }
  if (mustExist) {
    try {
      if (!(await fs.stat(dir)).isDirectory()) {
        if (diagnose) diagnostic()?.fail("notDirectory");
        const field = tool === "submission" ? "downloadPath" : "Download path";
        return errorResponse(`${field} is not a directory: ${dir}`, "destination");
      }
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        if (diagnose) diagnostic()?.fail("missingDirectory");
        return errorResponse(`Download directory does not exist: ${dir}. Create it, then retry, or choose an existing directory.`, "destination");
      }
      if (error?.code === "EACCES" || error?.code === "EPERM") {
        if (diagnose) diagnostic()?.fail("diskPermission");
        return errorResponse("Could not access the download directory. Choose an existing directory you have permission to access.", "destination");
      }
      if (error?.code === "ENOTDIR") {
        if (diagnose) diagnostic()?.fail("notDirectory");
        return errorResponse("Part of the download path is not a directory. Choose an existing directory.", "destination");
      }
      throw error;
    }
  }
  const protectedReason = await sensitiveDestination(dir);
  if (!protectedReason) return null;
  if (diagnose) diagnostic()?.fail("forbiddenDestination");
  return errorResponse(sensitiveDestinationMessage(dir, protectedReason), "destination");
}
