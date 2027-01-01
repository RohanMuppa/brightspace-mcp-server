/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 *
 * Typed download failures.
 *
 * A download that failed validation used to throw a plain Error, which
 * sanitizeError has no branch for, so every one of them reached the user as
 * "An unexpected error occurred. Please try again." That is the least useful
 * sentence available, and it hid a real bug for as long as the tool has
 * existed: no legacy Office file could ever be downloaded.
 *
 * The guidance keyed off `kind` follows the same contract as the auth table:
 * the text is chosen from a closed set this package controls, never built from
 * a caught message. That matters here more than on the auth path, because a
 * download error message can embed a MIME type and a filename that both
 * originate from remote HTTP headers or remote file bytes.
 */

/** Closed set of ways a download can fail before the bytes reach disk. */
export type DownloadFailureKind =
  | "unsupportedType"
  | "undetectableType"
  | "badFilename"
  | "pathTraversal"
  | "tooLarge"
  | "incomplete"
  | "forbiddenDestination"
  | "empty"
  | "diskFull"
  | "diskPermission"
  | "readOnly"
  | "fileBusy";

export class DownloadError extends Error {
  constructor(
    public readonly kind: DownloadFailureKind,
    message: string,
    /**
     * One short fact worth showing the user, currently only a detected MIME
     * type. Rendered only after isSafeDetail approves it, so a crafted
     * Content-Disposition header or file body cannot put prose in a response.
     */
    public readonly detail?: string
  ) {
    super(message);
    this.name = "DownloadError";
  }
}

/**
 * True only for something shaped like a bare MIME type.
 *
 * This is the narrowest shape that still answers "what actually went wrong",
 * and it admits no spaces, so no free text, path, or response body can pass.
 */
export function isSafeDetail(value: string): boolean {
  return value.length <= 64 && /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(value);
}

const DISK_FAILURE_KINDS: Partial<Record<string, DownloadFailureKind>> = {
  ENOSPC: "diskFull", EDQUOT: "diskFull",
  EACCES: "diskPermission", EPERM: "diskPermission",
  EROFS: "readOnly",
  EBUSY: "fileBusy",
};

/**
 * The download failure for an error from writing to the student's disk, or
 * undefined for anything else.
 *
 * Only the error's own code counts. A connection that dropped reaches here as
 * a bare TypeError with the network code on its `cause`, and `connect`
 * failures carry the same EACCES/EPERM codes, so neither is taken for a full
 * or locked folder. The kind is the name the diagnostics already use for the
 * reason (see failureReason), so a failed write is reported as what it was.
 */
export function diskWriteFailure(error: unknown): DownloadError | undefined {
  if (error instanceof DownloadError) return undefined;
  const { code, syscall } = (error ?? {}) as { code?: unknown; syscall?: unknown };
  const kind = typeof code === "string" && Object.hasOwn(DISK_FAILURE_KINDS, code) ? DISK_FAILURE_KINDS[code] : undefined;
  if (!kind || syscall === "connect") return undefined;
  const message = error instanceof Error ? error.message : String(error);
  return Object.assign(new DownloadError(kind, `Could not write the file: ${message}`), { cause: error });
}
