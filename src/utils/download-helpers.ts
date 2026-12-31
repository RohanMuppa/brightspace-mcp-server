/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import fs from "node:fs/promises";
import { createWriteStream, constants as fsConstants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  validateDownloadPath,
  validateFileType,
  validateFileTypeOfFile,
  nameForType,
  MAX_FILE_SIZE,
} from "./file-validator.js";
import type { CallDiagnostic } from "./diagnostics.js";
import { currentUsage } from "./dev-activity.js";
import { DownloadError, diskWriteFailure } from "./download-errors.js";
import { log } from "./logger.js";
import { sensitiveDestination } from "./sensitive-paths.js";

/**
 * Every write to disk starts here, so the protected-destination rule is
 * enforced once for all tools (see sensitiveDestination).
 */
async function assertAllowedDestination(targetDir: string, belowCheckedDestination = false): Promise<void> {
  if (await sensitiveDestination(targetDir, { belowCheckedDestination })) {
    throw new DownloadError("forbiddenDestination", "Destination folder is not allowed");
  }
}

/**
 * Resolve filename conflicts by appending (1), (2), etc.
 *
 * @param dir - Target directory
 * @param filename - Original filename
 * @returns First available filename (may be original or with suffix)
 */
export async function resolveFilenameConflict(
  dir: string,
  filename: string
): Promise<string> {
  const fullPath = path.join(dir, filename);

  try {
    await fs.access(fullPath);
    // File exists, need to resolve conflict
  } catch {
    // File doesn't exist, use original name
    return filename;
  }

  // Parse filename into name and extension
  const ext = path.extname(filename);
  const basename = path.basename(filename, ext);

  // Try filename(1), filename(2), etc.
  for (let i = 1; i <= 100; i++) {
    const candidate = `${basename}(${i})${ext}`;
    const candidatePath = path.join(dir, candidate);

    try {
      await fs.access(candidatePath);
      // File exists, try next
    } catch {
      // File doesn't exist, use this name
      return candidate;
    }
  }

  throw new Error("Could not resolve filename conflict after 100 attempts");
}

/**
 * Securely download file with validation, conflict resolution, and size limits.
 *
 * @param options - Download configuration
 * @returns Download result with path, size, and detected MIME type
 * @throws Error if validation fails or file system operation fails
 */
export async function secureDownload(options: {
  targetDir: string;
  filename: string;
  data: Buffer;
  allowedTypes?: string[];
  /** `filename` is already decoded (a Content-Disposition filename*= name), so it is sanitized but not decoded again. */
  nameDecoded?: boolean;
}): Promise<{ path: string; size: number; mime: string }> {
  const { targetDir, filename, data, allowedTypes, nameDecoded } = options;

  log("DEBUG", `secureDownload: starting download of ${filename} to ${targetDir}`);
  await assertAllowedDestination(targetDir);

  // Validate target directory exists and is a directory
  try {
    const stats = await fs.stat(targetDir);
    if (!stats.isDirectory()) {
      throw new Error(`Target path is not a directory: ${targetDir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Target directory does not exist: ${targetDir}`);
    }
    throw error;
  }

  // Validate file size
  const size = data.byteLength;
  if (size > MAX_FILE_SIZE) {
    throw new Error(
      `File size (${size} bytes) exceeds maximum allowed (${MAX_FILE_SIZE} bytes)`
    );
  }
  log("DEBUG", `secureDownload: file size ${size} bytes (within limit)`);

  // Validate download path (prevent path traversal) and keep the name it
  // sanitized. validateDownloadPath used to be called for its throw alone while
  // the write below still used the raw filename, so a Brightspace-supplied
  // "../../name.pdf" resolved cleanly through validation and was then written
  // two directories above targetDir. Everything past this point — type
  // detection included — uses the name the file actually gets on disk.
  const validatedPath = validateDownloadPath(targetDir, filename, !nameDecoded);
  const safeFilename = path.basename(validatedPath);
  log("DEBUG", `secureDownload: path validated as ${validatedPath}`);

  // Validate file type via magic bytes
  // The filename decides which legacy Office format a CFB container is.
  const { mime } = await validateFileType(data, allowedTypes, safeFilename);
  log("DEBUG", `secureDownload: file type validated as ${mime}`);

  // Two calls can pick the same free name at the same moment. The slower one takes the next name.
  let finalPath: string;
  for (let attempt = 0; ; attempt++) {
    finalPath = path.join(targetDir, await resolveFilenameConflict(targetDir, safeFilename));
    try {
      await fs.writeFile(finalPath, data, { flag: "wx" });
      break;
    } catch (error) {
      const { code, syscall } = error as NodeJS.ErrnoException;
      if (code === "EEXIST" && attempt < 100) continue;
      // Any error but one from opening the file comes after this call made it. A full disk leaves part of a file.
      if (syscall !== "open") await fs.rm(finalPath, { force: true }).catch(() => {});
      throw diskWriteFailure(error) ?? error;
    }
  }
  currentUsage()?.file?.(size);
  log("INFO", `Downloaded file to ${finalPath} (${size} bytes, ${mime})`);

  return {
    path: finalPath,
    size,
    mime,
  };
}

/** A planned name, checked to be exactly one safe path component and nothing else. */
function verbatimComponent(targetDir: string, name: string): string {
  const unsafe =
    name === "" || name === "." || name === ".." || /[/\\\u0000]/.test(name) || path.basename(name) !== name || Buffer.byteLength(name) > 255;
  const rel = path.relative(path.resolve(targetDir), path.resolve(targetDir, name));
  if (unsafe || rel !== name) throw new DownloadError("badFilename", "Invalid filename");
  return name;
}

/**
 * secureDownload for a response body that is streamed to disk rather than
 * held in memory, so a file's size is bounded by `maxBytes` instead of by
 * MAX_FILE_SIZE. The body is written to a hidden temporary file in targetDir,
 * type-checked there, and only then published under its final name. Removing
 * the temporary file must not change the result of that download.
 *
 * With `expectedBytes` (the response's Content-Length, see expectedLength), a
 * body that ends short of it fails and leaves nothing behind: a dropped
 * connection must not publish a truncated file that a later sync would take
 * for the whole one.
 *
 * @throws DownloadError("tooLarge") once the body passes maxBytes
 * @throws DownloadError("incomplete") when fewer than expectedBytes arrive
 */
export async function secureStreamDownload(options: {
  targetDir: string;
  filename: string;
  /** Brightspace's own name for the file, when `filename` is the caller's. */
  originalFilename?: string;
  body: ReadableStream<Uint8Array>;
  diagnostic?: CallDiagnostic;
  maxBytes: number;
  /** Bytes the server said it would send; fewer arriving is a failed download. */
  expectedBytes?: number;
  /**
   * Replace a file already at `filename` (rename over it) instead of picking
   * "name(1).ext". Only that exact name is ever overwritten: when the saved
   * name differs (an extension corrected from the file's real type) the file
   * is written exclusively, so an unrelated file beside it is never replaced.
   */
  replaceExisting?: boolean;
  /**
   * Asked immediately before an existing file would be overwritten, with its
   * path. Returning false writes the new file exclusively instead (beside the
   * old one, never over it): the file changed after the caller decided to
   * replace it.
   */
  replaceGuard?: (existingPath: string) => Promise<boolean>;
  /** Abort the download; nothing is left behind. */
  signal?: AbortSignal;
  /**
   * `filename` is already a final single path component (the course sync
   * planned it): use it exactly as given instead of decoding and sanitizing it
   * again, which could turn "%2e%2ezshrc" into something else. A name that is
   * not one safe component is refused.
   */
  verbatimName?: boolean;
  /** `filename` is already decoded (a Content-Disposition filename*= name), so it is sanitized but not decoded again. */
  nameDecoded?: boolean;
  /**
   * `targetDir` is below the real path of a destination the caller already passed through sensitiveDestination as
   * typed (the course sync). A mapped drive's real path is \\host\share, so the network rule is not applied again.
   */
  belowCheckedDestination?: boolean;
}): Promise<{ path: string; size: number; mime: string }> {
  const { targetDir, filename, originalFilename, body, maxBytes, expectedBytes, replaceExisting, replaceGuard, signal, verbatimName, nameDecoded, belowCheckedDestination } = options;

  // Take hold of the body before the first wait. fetch cancels a body nobody has started reading
  // once its Response is garbage collected, and a cancelled body reads as a clean, empty end: a
  // collection during the checks below would save an empty file with no error (or "File is empty").
  // Locking the stream is what protects it.
  const file = options.diagnostic;
  file?.step("destination");
  const source = Readable.fromWeb(body as WebReadableStream<Uint8Array>);
  // A connection cut during those checks errors the stream before pipeline() is listening; the
  // pipeline below still receives that error from the stream, so this only stops it being unhandled.
  source.on("error", () => {});
  let safeFilename: string;
  try {
    await assertAllowedDestination(targetDir, belowCheckedDestination === true);
    safeFilename = verbatimName ? verbatimComponent(targetDir, filename) : path.basename(validateDownloadPath(targetDir, filename, !nameDecoded));
  } catch (error) {
    source.destroy();
    throw error;
  }
  const partialPath = path.join(targetDir, `.download-${randomUUID()}.part`);

  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) {
        callback(new DownloadError("tooLarge", `File exceeds ${maxBytes} bytes`));
      } else {
        callback(null, chunk);
      }
    },
  });

  const incomplete = (cause?: unknown) =>
    Object.assign(new DownloadError("incomplete", `Download incomplete: ${size} of ${expectedBytes} bytes arrived`), { cause });

  try {
    try {
      file?.step("stream");
      await pipeline(
        source,
        limit,
        createWriteStream(partialPath, { flags: "wx" }),
        ...(signal ? [{ signal }] : [])
      );
    } catch (error) {
      file?.measure(size, "lowerBound");
      // A full or locked disk stops the body short too, but the connection is fine.
      const disk = diskWriteFailure(error);
      if (disk) throw disk;
      // fetch reports a connection cut mid-body as a bare "terminated".
      if (expectedBytes !== undefined && size < expectedBytes && !(error instanceof DownloadError)) {
        throw incomplete(error);
      }
      throw error;
    }
    if (expectedBytes !== undefined && size < expectedBytes) {
      file?.measure(size, "lowerBound");
      throw incomplete();
    }
    file?.measure(size, "actual");
    file?.step("validateFile");
    const type = await validateFileTypeOfFile(partialPath, undefined, safeFilename, originalFilename);
    const { mime } = type;
    const finalName = nameForType(safeFilename, type);
    let finalPath: string;
    file?.step("publish");
    const replaceTarget = path.join(targetDir, finalName);
    if (replaceExisting && finalName === safeFilename && (!replaceGuard || (await replaceGuard(replaceTarget)))) {
      finalPath = replaceTarget;
      await fs.rename(partialPath, finalPath);
    } else {
      finalPath = await publishExclusively(partialPath, targetDir, finalName);
    }
    log("INFO", `Downloaded file to ${finalPath} (${size} bytes, ${mime})`);
    currentUsage()?.file?.(size);
    return { path: finalPath, size, mime };
  } catch (error) {
    throw diskWriteFailure(error) ?? error;
  } finally {
    // Another program may still hold the temp file. Report what happened to
    // the download itself, not a second error that would hide that result.
    await fs.rm(partialPath, { force: true }).catch(() => {
      log("WARN", "Could not remove a temporary download file.");
    });
  }
}

/**
 * The byte count a response promises, or undefined when it promises none we
 * can hold it to: no Content-Length, or a Content-Encoding, where fetch hands
 * back the decoded body and the header counts the encoded one.
 */
export function expectedLength(response: Response): number | undefined {
  const encoding = (response.headers.get("Content-Encoding") ?? "").trim().toLowerCase();
  if (encoding && encoding !== "identity") return undefined;
  const header = response.headers.get("Content-Length");
  if (header === null || !/^\d+$/.test(header.trim())) return undefined;
  return Number(header);
}

/**
 * Give a finished temporary file its final name without ever replacing an
 * existing file. resolveFilenameConflict only reports a name that was free a
 * moment ago, and rename() overwrites, so two concurrent downloads of the same
 * name could both pick it and the later rename silently replaced the earlier
 * file. link() and COPYFILE_EXCL fail with EEXIST instead, and we try the next
 * free name. The caller removes the temporary file.
 */
async function publishExclusively(
  partialPath: string,
  targetDir: string,
  filename: string
): Promise<string> {
  for (let attempt = 0; attempt <= 100; attempt++) {
    const finalPath = path.join(targetDir, await resolveFilenameConflict(targetDir, filename));
    try {
      try {
        await fs.link(partialPath, finalPath);
      } catch (error) {
        // Some filesystems (FAT/exFAT drives, certain network shares) have no
        // hard links; copy instead, still refusing to overwrite.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS") throw error;
        await fs.copyFile(partialPath, finalPath, fsConstants.COPYFILE_EXCL);
      }
      return finalPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not resolve filename conflict after 100 attempts");
}

/**
 * Read a response body up to `maxBytes`, returning a buffer by default or its
 * byte count when the caller does not consume the file contents.
 *
 * response.arrayBuffer() buffers whatever the server sends, so a missing or
 * understated Content-Length let an arbitrarily large body be allocated before
 * any size check ran. This counts the bytes actually received and cancels the
 * stream as soon as they pass the cap.
 *
 * @throws DownloadError("tooLarge") once the body passes maxBytes
 */
export function readBodyCapped(response: Response, maxBytes: number, file?: CallDiagnostic): Promise<Buffer>;
export function readBodyCapped(response: Response, maxBytes: number, file: CallDiagnostic | undefined, countOnly: true): Promise<number>;
export async function readBodyCapped(response: Response, maxBytes: number, file?: CallDiagnostic, countOnly = false): Promise<Buffer | number> {
  file?.step("stream");
  if (!response.body) {
    file?.measure(0, "actual");
    return countOnly ? 0 : Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] | undefined = countOnly ? undefined : [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read().catch(error => {
      if (size > 0) file?.measure(size, "lowerBound");
      throw error;
    });
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      file?.measure(size, "lowerBound");
      await reader.cancel().catch(() => {});
      throw new DownloadError("tooLarge", `File exceeds ${maxBytes} bytes`);
    }
    chunks?.push(value);
  }
  file?.measure(size, "actual");
  return chunks ? Buffer.concat(chunks, size) : size;
}
