/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { GetVideoTranscriptSchema } from "./schemas.js";
import { toolResponse, errorResponse, sanitizeError } from "./tool-helpers.js";
import { cuesToText, paginateText } from "../utils/transcript/captions.js";
import {
  detectVideoPlatform,
  extractKalturaIds,
  extractYouTubeVideoId,
  type VideoPlatform,
} from "../utils/transcript/platform.js";
import { readLtiLaunchPage, toBrightspacePath } from "../utils/transcript/lti.js";
import { getKalturaTranscript } from "../utils/transcript/kaltura.js";
import { getYouTubeTranscript } from "../utils/transcript/youtube.js";
import {
  NoTranscriptError,
  TranscriptFetchError,
  type TranscriptFailureReason,
} from "../utils/transcript/errors.js";
import type { FetchLike, TranscriptResult } from "../utils/transcript/types.js";
import { log } from "../utils/logger.js";
import type { ErrorKind } from "../utils/error-kind.js";
import { stripD2lSessionParams } from "../utils/session-params.js";

interface ContentTopic {
  Id: number;
  Title: string;
  Url?: string | null;
}

const UNSUPPORTED_PLATFORM_LABEL: Partial<Record<VideoPlatform, string>> = {
  panopto: "Panopto",
  yuja: "YuJa",
  echo360: "Echo360",
  vimeo: "Vimeo",
};

async function resolveVideoUrl(
  apiClient: D2LApiClient,
  courseId: number,
  topicId: number
): Promise<{ url: string } | { error: string }> {
  const topic = await apiClient.get<ContentTopic>(
    apiClient.le(courseId, `/content/topics/${topicId}`),
    { ttl: DEFAULT_CACHE_TTLS.courseContent }
  );
  if (!topic.Url) {
    return {
      error:
        `Content topic "${topic.Title}" (id ${topicId}) has no URL Brightspace can resolve to a video. ` +
        "This is common for audio or embedded objects with no direct link. Open it in Brightspace directly.",
    };
  }
  return { url: topic.Url };
}

/** The quickLink itself, plus one Brightspace page it frames (the tool launch). */
const MAX_LTI_PAGES = 2;

/** Request a Brightspace LTI link as the user and read its launch for the video it opens. */
async function followLtiLaunch(apiClient: D2LApiClient, path: string): Promise<string | null> {
  let next = path;
  for (let page = 0; page < MAX_LTI_PAGES; page++) {
    const html = await apiClient.getPage(next);
    if (html === null) return null;
    const finding = readLtiLaunchPage(html, apiClient.origin);
    if (!finding) return null;
    if ("videoUrl" in finding) return finding.videoUrl;
    next = finding.nextPath;
  }
  return null;
}

/**
 * What a person can do about each failure. A sign-in or bot check is never
 * worked around here: the way past it is the user's own browser, and the
 * result says plainly that nothing was read.
 */
/** The dev activity log's category for a transcript the platform would not serve. */
function transcriptErrorKind(reason: TranscriptFailureReason): ErrorKind {
  switch (reason) {
    case "sign_in_required":
    case "access_blocked":
      return "providerBlocked";
    case "unavailable":
      return "notFound";
    case "fetch_failed":
      return "transport";
  }
}

function transcriptRecovery(reason: TranscriptFailureReason, videoUrl: string): string {
  switch (reason) {
    case "sign_in_required":
    case "access_blocked":
      return (
        `Open ${videoUrl} in your own browser and complete any sign-in or "not a bot" check it shows. ` +
        'Then choose "Show transcript" (on YouTube, below the video description) and paste the text into ' +
        "this conversation. This server does not get past those checks, and no transcript was read from this video."
      );
    case "unavailable":
      return `Open ${videoUrl} in your browser to see whether the video was removed or made private.`;
    case "fetch_failed":
      return `Try again in a moment. If it keeps failing, open ${videoUrl} in your browser.`;
  }
}

type FetchOutcome =
  | { result: TranscriptResult }
  | { unsupported: string }
  | { noTranscript: string }
  | { failed: string; reason: TranscriptFailureReason };

async function fetchTranscript(
  platform: VideoPlatform,
  videoUrl: string,
  fetchImpl: FetchLike
): Promise<FetchOutcome> {
  switch (platform) {
    case "kaltura": {
      const ids = extractKalturaIds(videoUrl);
      if (!ids) {
        return {
          failed: `Could not find a Kaltura entry ID and partner ID in this URL: ${stripD2lSessionParams(videoUrl)}`,
          reason: "fetch_failed",
        };
      }
      try {
        return { result: await getKalturaTranscript(ids.partnerId, ids.entryId, fetchImpl) };
      } catch (error) {
        if (error instanceof NoTranscriptError) return { noTranscript: error.message };
        if (error instanceof TranscriptFetchError) {
          return {
            failed:
              `${error.message} This can happen when the video needs an authenticated Kaltura ` +
              "session rather than an anonymous one. Open it in Brightspace directly.",
            reason: error.reason,
          };
        }
        throw error;
      }
    }
    case "youtube": {
      const videoId = extractYouTubeVideoId(videoUrl);
      if (!videoId) {
        return {
          failed: `Could not find a YouTube video ID in this URL: ${stripD2lSessionParams(videoUrl)}`,
          reason: "fetch_failed",
        };
      }
      try {
        return { result: await getYouTubeTranscript(videoId, fetchImpl) };
      } catch (error) {
        if (error instanceof NoTranscriptError) return { noTranscript: error.message };
        if (error instanceof TranscriptFetchError) return { failed: error.message, reason: error.reason };
        throw error;
      }
    }
    case "panopto":
    case "yuja":
    case "echo360":
    case "vimeo":
      return {
        unsupported:
          `Video transcripts from ${UNSUPPORTED_PLATFORM_LABEL[platform]} are not supported yet. ` +
          "Open the video in Brightspace directly.",
      };
    default:
      return {
        unsupported:
          `Could not identify a supported video platform for this URL: ${stripD2lSessionParams(videoUrl)}. ` +
          "Open the video in Brightspace directly.",
      };
  }
}

/**
 * Register get_video_transcript tool
 */
export function registerGetVideoTranscript(
  server: McpServer,
  apiClient: D2LApiClient,
  fetchImpl: FetchLike = fetch
): void {
  server.registerTool(
    "get_video_transcript",
    {
      title: "Get Video Transcript",
      annotations: { readOnlyHint: true },
      description:
        "Read the transcript of a video embedded in course content, such as a recorded lecture or explainer clip. " +
        "Call it with courseId and topicId from get_course_content (typeFilter: 'video' or 'other'), or with videoUrl " +
        "directly if you already have the link. Returns transcript text with timestamps, plus title and duration when " +
        "available. Currently supports Kaltura (e.g. BoilerCast, including its Brightspace LTI links) and YouTube; other platforms return a clear message " +
        "naming what isn't supported yet. A failure returns its message plus a JSON block with reason (e.g. sign_in_required " +
        "for a YouTube bot check) and recovery steps for the user; never present a failed call as a read transcript. Each call returns at most maxChars characters (up to 100000); to read a whole " +
        "transcript, call again with offset set to the returned nextOffset until truncated is false. Read only — this " +
        "never marks the video as watched.",
      inputSchema: GetVideoTranscriptSchema,
    },
    async (args: any) => {
      try {
        log("DEBUG", "get_video_transcript tool called", { args });
        const { courseId, topicId, videoUrl, offset, maxChars } = GetVideoTranscriptSchema.parse(args);
        diagnostic()?.begin(videoUrl ? "direct" : "topic", "resolve");

        let resolvedUrl: string;
        if (videoUrl) {
          resolvedUrl = videoUrl;
        } else if (courseId !== undefined && topicId !== undefined) {
          const resolved = await resolveVideoUrl(apiClient, courseId, topicId);
          if ("error" in resolved) {
            diagnostic()?.fallback("resolve", "notFound");
            return toolResponse({ courseId, topicId, hasTranscript: false, message: resolved.error });
          }
          resolvedUrl = resolved.url;
        } else {
          return errorResponse(
            "Provide either videoUrl, or both courseId and topicId to look up the video from course content.", "invalidInput"
          );
        }

        // A relative /d2l/ link, or an absolute one on this Brightspace's own
        // origin, is requested as the user; any other origin never sees the session.
        const brightspacePath = toBrightspacePath(resolvedUrl, apiClient.origin);
        if (brightspacePath !== null) {
          diagnostic()?.step("launch");
          const launchedUrl = await followLtiLaunch(apiClient, brightspacePath);
          if (!launchedUrl) {
            // resolvedUrl (with any session params) was only for the
            // authenticated getPage above; public output gets the clean form.
            diagnostic()?.fallback("launch", "unavailable");
            const publicUrl = stripD2lSessionParams(resolvedUrl);
            return toolResponse({
              courseId,
              topicId,
              videoUrl: publicUrl,
              platform: "unknown",
              hasTranscript: false,
              message:
                `This is a Brightspace LTI link (${publicUrl}), and its launch did not reveal which video it opens. ` +
                "Some tools only hand over the video after a browser sign-in to the tool itself, which this server " +
                "can't do. The video platform itself may still be supported. Open it in Brightspace directly.",
            });
          }
          resolvedUrl = launchedUrl;
        }

        const platform = detectVideoPlatform(resolvedUrl);
        diagnostic()?.step(platform === "youtube" || platform === "kaltura" ? platform : "provider");
        const outcome = await fetchTranscript(platform, resolvedUrl, fetchImpl);
        const publicUrl = stripD2lSessionParams(resolvedUrl);

        if ("unsupported" in outcome) {
          diagnostic()?.fallback("provider", "unsupported");
          return toolResponse({
            courseId,
            topicId,
            videoUrl: publicUrl,
            platform,
            hasTranscript: false,
            message: outcome.unsupported,
          });
        }
        if ("noTranscript" in outcome) {
          diagnostic()?.fallback(platform === "youtube" ? "youtube" : "kaltura", "noCaptions");
          return toolResponse({
            courseId,
            topicId,
            videoUrl: publicUrl,
            platform,
            hasTranscript: false,
            reason: "no_captions",
            message: outcome.noTranscript,
          });
        }
        if ("failed" in outcome) {
          diagnostic()?.fail(outcome.reason);
          // The message stays the first block, as it always was; the second
          // carries the same failure in a shape a caller can branch on.
          const failure = errorResponse(outcome.failed, transcriptErrorKind(outcome.reason));
          failure.content.push({
            type: "text",
            text: JSON.stringify({
              courseId,
              topicId,
              videoUrl: publicUrl,
              platform,
              hasTranscript: false,
              reason: outcome.reason,
              recovery: transcriptRecovery(outcome.reason, publicUrl),
            }),
          });
          return failure;
        }

        const { result } = outcome;
        const fullText = cuesToText(result.cues);
        const { window, truncated, nextOffset, totalChars } = paginateText(fullText, offset, maxChars);
        if (truncated) diagnostic()?.step("pagination");

        log(
          "INFO",
          `get_video_transcript: ${platform} transcript for ${publicUrl} (${result.cues.length} cues, ${totalChars} chars)`
        );

        return toolResponse({
          courseId,
          topicId,
          videoUrl: publicUrl,
          platform,
          hasTranscript: true,
          title: result.title,
          durationSeconds: result.durationSeconds,
          language: result.language,
          captionFormat: result.format,
          cueCount: result.cues.length,
          transcript: window,
          truncated,
          nextOffset,
          totalChars,
        });
      } catch (error) {
        return sanitizeError(error);
      }
    }
  );
}
