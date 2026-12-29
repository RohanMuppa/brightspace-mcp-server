/**
 * Purdue Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { diagnostic } from "../utils/dev-activity.js";
import { readTools } from "./read-tools.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { D2LApiClient, DEFAULT_CACHE_TTLS } from "../api/index.js";
import { GetCourseContentSchema } from "./schemas.js";
import { toolResponse, isAuthUnavailable, FIND_NEW_FILES_GUIDANCE } from "./tool-helpers.js";
import { convertHtmlToMarkdown } from "../utils/html-converter.js";
import { matchesModifiedSince } from "../utils/modified-since.js";
import { log } from "../utils/logger.js";
import { extractCourseFilePaths, parseCoursePath } from "../utils/course-files.js";
import { contentAvailability, type ContentAvailability } from "./content-availability.js";

// D2L Content API response type
export interface ContentObject {
  Id: number;
  Title: string;
  ShortTitle: string | null;
  Type: number; // 0 = Module, 1 = Topic
  Description: { Text: string; Html: string } | null;
  ModuleStartDate: string | null;
  ModuleEndDate: string | null;
  ModuleDueDate: string | null;
  IsHidden: boolean;
  IsLocked: boolean;
  LastModifiedDate: string | null;
  // Module-specific
  Structure?: ContentObject[];
  // Topic-specific
  TopicType?: number; // 1=File, 2=Link/URL, 3=ExternalLink, etc.
  Url?: string;
  IsBroken?: boolean;
  TypeIdentifier?: string;
  StartDateTime?: string | null;
  EndDateTime?: string | null;
  StartDate?: string | null;
  EndDate?: string | null;
  DueDate?: string | null;
}

// Search gets only a vetted basename. This metadata is never serialized in either tool.
const contentSearchFileNames = new WeakMap<object, string>();

export function contentSearchFileName(topic: object): string | undefined {
  return contentSearchFileNames.get(topic);
}

function searchFileName(item: ContentObject, courseId: number, origin?: string): string | undefined {
  const type = typeof item.TypeIdentifier === "string" ? item.TypeIdentifier.toLowerCase() : "";
  if (item.IsBroken === true || type === "contentservice" || type === "link" ||
      item.TopicType === 2 || item.TopicType === 3 ||
      (type !== "file" && item.TopicType !== 1) || typeof item.Url !== "string") return;

  // A literal '#' belongs to uploaded names; only the query is stripped.
  const path = item.Url.trim().split("?", 1)[0];
  if (!path || typeof parseCoursePath(path.replaceAll("#", "%23"), courseId, origin) !== "string") return;
  const segment = path.split(/[/\\]/u).at(-1);
  if (!segment) return;
  const hasEscape = /%[a-f\d]{2}/i;
  try {
    const name = (hasEscape.test(segment) ? decodeURIComponent(segment) : segment).normalize("NFC").trim();
    if (name && !/^\.+$/u.test(name) && !/[/\\:\u0000-\u001f\u007f]/u.test(name) && !hasEscape.test(name)) return name;
  } catch {
    // A malformed encoded name must not become a search match.
  }
}

// Progress tracking
interface ContentProgress {
  UserId: number;
  ContentObjectId: number;
  IsRead: boolean;
  DateCompleted: string | null;
}

type ProgressMap = Map<number, ContentProgress> | null;
type PendingProgress = { result: Promise<ProgressMap>; failure?: unknown };

// Topic type mapping
const TOPIC_TYPE_MAP: Record<number, string> = {
  1: 'file',
  2: 'link',
  3: 'link',  // External link
};

/**
 * Check if a content item matches the specified type filter.
 */
function matchesTypeFilter(item: ContentObject, filter: string): boolean {
  switch (filter) {
    case 'file':
      return item.TopicType === 1;
    case 'link':
      return item.TopicType === 2 || item.TopicType === 3;
    case 'html':
      return !!(item.Description?.Html) && item.TopicType !== 1;
    case 'video':
      return (item.TopicType === 2 || item.TopicType === 3) &&
        /youtube|vimeo|kaltura|video/i.test(item.Url ?? '');
    default:
      return true;
  }
}

/**
 * Fetch the root content modules for a course. Shared with search_course so
 * both tools walk the exact same tree (and share its cache entry) instead of
 * each hand-rolling the `/content/root/` call.
 */
export async function fetchRootContent(
  apiClient: D2LApiClient,
  courseId: number
): Promise<ContentObject[]> {
  return apiClient.get<ContentObject[]>(
    apiClient.le(courseId, '/content/root/'),
    { ttl: DEFAULT_CACHE_TTLS.courseContent }
  );
}

/** Why a module's children are missing from the tree. */
export interface ChildrenUnavailable {
  status: number | null;
  reason: string;
}

/**
 * Fetch a single module's structure, or say why it couldn't be read (locked
 * module, transient error, an answer that is not a list) so the caller can
 * fall back to whatever structure the parent listing already embedded. A
 * pending or expired sign-in is rethrown: it fails every module the same way,
 * and must fail the call so the user is told to sign in, not shown a course
 * whose every module looks empty.
 */
export async function fetchModuleStructure(
  apiClient: D2LApiClient,
  courseId: number,
  moduleId: number
): Promise<ContentObject[] | ChildrenUnavailable> {
  let structure: unknown;
  try {
    structure = await apiClient.get<ContentObject[]>(
      apiClient.le(courseId, `/content/modules/${moduleId}/structure/`),
      { ttl: DEFAULT_CACHE_TTLS.courseContent }
    );
  } catch (error) {
    if (isAuthUnavailable(error)) throw error;
    log('DEBUG', `Failed to fetch children for module ${moduleId}: falling back to the embedded structure`, error);
    const status = typeof (error as any)?.status === 'number' ? (error as any).status : null;
    return {
      status,
      reason: status === 403
        ? "Brightspace refused this account's request for this module's contents. It may hold items; open the module in a browser to see what this account can read."
        : `Couldn't read this module's contents${status !== null ? ` (Brightspace answered ${status})` : ''}. It may hold items; try again.`,
    };
  }
  if (Array.isArray(structure)) return structure;
  log('DEBUG', `Module ${moduleId} structure was not a list: falling back to the embedded structure`);
  return {
    status: null,
    reason: "Brightspace answered with something other than a list of this module's contents. It may hold items; try again.",
  };
}

/**
 * How deep the tree builder will descend when the caller names no maxDepth.
 * A module structure that lists itself is a cycle, and without a ceiling the
 * recursion would never come back.
 */
const MAX_CONTENT_DEPTH = 12;

/**
 * Availability fields are additive, matching the isHidden/isLocked convention
 * above: an available item carries none of them (absence = available), and a
 * restricted one omits startDate/endDate when there is no actual bound
 * rather than emitting a null.
 */
function availabilityFields(availability: ContentAvailability): Record<string, unknown> {
  if (availability.isAvailable) return {};
  const { isAvailable, availabilityStatus, availabilityMessage, startDate, endDate } = availability;
  return {
    isAvailable,
    availabilityStatus,
    availabilityMessage,
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
  };
}

/**
 * The student's completion record for a course, keyed by content object.
 * If progress could not be read, completion is unknown rather than false.
 * A pending sign-in is rethrown.
 */
async function readProgress(
  apiClient: D2LApiClient,
  courseId: number
): Promise<ProgressMap> {
  try {
    const progressArray = await apiClient.get<ContentProgress[]>(
      apiClient.le(courseId, '/content/userprogress/'),
      { ttl: DEFAULT_CACHE_TTLS.courseContent }
    );
    if (!Array.isArray(progressArray)) return null;
    const progressMap = new Map<number, ContentProgress>();
    for (const p of progressArray) {
      progressMap.set(p.ContentObjectId, p);
    }
    return progressMap;
  } catch (error) {
    if (isAuthUnavailable(error)) throw error;
    log('DEBUG', `Failed to fetch progress for course ${courseId}`, error);
    return null;
  }
}

/**
 * Recursively build the content tree with progress tracking.
 */
export async function buildContentTree(
  apiClient: D2LApiClient,
  courseId: number,
  modules: ContentObject[],
  progress: ProgressMap | PendingProgress,
  typeFilter: string,
  maxDepth?: number,
  currentDepth: number = 0,
  parentAvailability?: ContentAvailability,
  now = new Date(),
  includeHtml: boolean = false,
): Promise<any[]> {
  if (progress && "failure" in progress) throw progress.failure;
  const depthLimit = Math.min(maxDepth ?? MAX_CONTENT_DEPTH, MAX_CONTENT_DEPTH);

  // Sibling modules are independent reads, so they are fetched together and
  // joined in listing order. A strictly serial walk paid one round trip per
  // module (about 25 for a typical course): 1.8 s and 2.5 s for two real
  // courses, 2026-12-07.
  const walk = Promise.all(modules.map(async (item): Promise<any | null> => {
    const availability = contentAvailability(item, now, parentAvailability);
    if (item.Type === 0) {
      // Module: fetch children recursively (unless the depth limit is reached)
      let processedChildren: any[] = [];
      let childrenUnavailable: ChildrenUnavailable | undefined;

      // An empty embedded Structure can still have topics on the module route (#542).
      const truncated = currentDepth >= depthLimit;
      if (!truncated) {
        // The parent listing already embeds this module's immediate children
        // in Structure. The dedicated endpoint is still asked first because it
        // is the authoritative copy, but a module whose structure call fails —
        // or answers with something that is not an array — must fall back to
        // what the parent already handed us. Falling through to an empty list
        // made a locked or erroring module look like an empty one, and under a
        // typeFilter it dropped the module from the tree with no trace.
        // When neither copy is readable, the module's children are reported
        // as null with a reason, never as [], so it can't pass for an empty
        // module, and the module is kept under any typeFilter because nothing
        // says it holds no matching items.
        const structure = await fetchModuleStructure(apiClient, courseId, item.Id);
        let children: ContentObject[] | null = null;
        if (Array.isArray(structure)) {
          children = structure;
        } else if (Array.isArray(item.Structure) && item.Structure.length > 0) {
          children = item.Structure;
        } else {
          childrenUnavailable = structure;
        }

        if (children) {
          processedChildren = await buildContentTree(
            apiClient, courseId, children, progress, typeFilter, maxDepth, currentDepth + 1, availability, now, includeHtml
          );
        }
      } else if (currentDepth >= MAX_CONTENT_DEPTH) {
        log('DEBUG', `Content depth ceiling of ${MAX_CONTENT_DEPTH} reached at module ${item.Id}: not descending further`);
      }

      if (typeFilter === 'all' || processedChildren.length > 0 || childrenUnavailable || truncated) {
        const courseFiles = item.Description?.Html ? extractCourseFilePaths(item.Description.Html, courseId, apiClient.origin) : [];
        const descriptionConverted = item.Description?.Html?.trim()
          ? convertHtmlToMarkdown(item.Description.Html)
          : null;
        return {
          type: 'module',
          id: item.Id,
          title: item.Title,
          description: descriptionConverted
            ? descriptionConverted.markdown
            : item.Description?.Text ?? null,
          ...(includeHtml && descriptionConverted?.html ? { descriptionHtml: descriptionConverted.html } : {}),
          ...(courseFiles.length > 0 ? { courseFiles } : {}),
          ...(item.ModuleDueDate ? { dueDate: item.ModuleDueDate } : {}),
          ...(item.IsHidden ? { isHidden: item.IsHidden } : {}),
          ...(item.IsLocked ? { isLocked: item.IsLocked } : {}),
          ...availabilityFields(availability),
          lastModified: item.LastModifiedDate ?? null,
          ...(childrenUnavailable ? { childrenUnavailable } : {}),
          ...(truncated ? { truncated: true } : {}),
          children: childrenUnavailable ? null : processedChildren,
        };
      }
      return null;
    } else if (item.Type === 1) {
      // Topic — process based on TopicType
      const topicType = TOPIC_TYPE_MAP[item.TopicType ?? 0] ?? 'other';

      // Apply type filter
      if (typeFilter !== 'all' && !matchesTypeFilter(item, typeFilter)) {
        return null;
      }

      // A null map means progress couldn't be read: completion is unknown,
      // not false, so a failed read can't pass for "nothing completed".
      const progressMap = progress && "result" in progress ? await progress.result : progress;
      const topicProgress = progressMap?.get(item.Id);

      const topic: any = {
        type: 'topic',
        topicType,
        id: item.Id,
        title: item.Title,
        ...(item.IsHidden ? { isHidden: item.IsHidden } : {}),
        ...(item.IsLocked ? { isLocked: item.IsLocked } : {}),
        ...availabilityFields(availability),
        ...(item.DueDate ? { dueDate: item.DueDate } : {}),
        lastModified: item.LastModifiedDate ?? null,
        isCompleted: progressMap === null ? null : topicProgress?.IsRead ?? false,
        ...(topicProgress?.DateCompleted ? { completedDate: topicProgress.DateCompleted } : {}),
      };

      // Add type-specific content
      const filename = searchFileName(item, courseId, apiClient.origin);
      if (filename) contentSearchFileNames.set(topic, filename);
      if (item.TopicType === 1) {
        // File topic — include description
        topic.description = item.Description?.Text ?? null;
        topic.topicId = item.Id; // Useful for download_file tool
      } else if (item.TopicType === 2 || item.TopicType === 3) {
        // Link topic — include URL
        topic.url = item.Url ?? null;
      }

      // An embedded video (D2L's ContentService type) has no file behind it.
      // Said outright so it is not taken for a file that is missing.
      if (typeof item.TypeIdentifier === 'string' && item.TypeIdentifier.toLowerCase() === 'contentservice') {
        topic.embeddedMedia = true;
        topic.note = 'Embedded media: download_file cannot fetch it. Open it in Brightspace, or use get_video_transcript for its transcript.';
      }

      // HTML content — include body converted to markdown (and cleaned HTML when requested)
      if (item.Description?.Html) {
        const converted = convertHtmlToMarkdown(item.Description.Html);
        topic.content = converted.markdown;
        if (includeHtml && converted.html) {
          topic.contentHtml = converted.html;
        }
      }

      return topic;
    }
    return null;
  }));

  // The sibling reads above are already queued, so the nested ones go behind them.
  if (currentDepth === 0) prefetchNestedStructures(apiClient, courseId, modules, depthLimit);
  const built = await walk;

  const tree = built.filter((node) => node !== null);

  return tree;
}

/**
 * Start the reads of modules below the first level now, without waiting for
 * their parents' structure to come back.
 *
 * Each listing embeds its modules' immediate children, and the walk reads
 * `/structure/` for every module it finds. The embedded copy already names the
 * child modules, so their reads are sent alongside the parents' instead of
 * after them: a course three levels deep took the root, then one parent
 * round, then one child round, and now takes the first two (about 100 ms
 * saved on a real course, 2026-12-07). They go through get(), so the walk
 * later joins each one in flight or reads it from the cache, and the tree is
 * still built from the authoritative copy of every structure. A module the
 * parent's own read no longer lists only costs one wasted read. Failures are
 * dropped here; the walk makes its own read and reports its own error.
 */
function prefetchNestedStructures(
  apiClient: D2LApiClient,
  courseId: number,
  roots: ContentObject[],
  depthLimit: number,
): void {
  let level = roots;
  for (let depth = 0; depth < depthLimit - 1 && level.length > 0; depth++) {
    const next: ContentObject[] = [];
    for (const item of level) {
      if (item.Type === 0 && Array.isArray(item.Structure)) next.push(...item.Structure);
    }
    for (const child of next) {
      if (child.Type !== 0) continue;
      fetchModuleStructure(apiClient, courseId, child.Id).catch(() => {});
    }
    level = next;
  }
}

/**
 * Filter a content tree to items modified at or after cutoff.
 *
 * A module is kept when its own timestamp matches OR any descendant matched
 * (even with zero matching children after recursion) — a matched topic with
 * no surrounding module would be a result with no context, which is the
 * failure mode #34 called out.
 */
function filterTreeByModifiedSince(tree: any[], cutoff: Date): any[] {
  const result: any[] = [];
  for (const item of tree) {
    if (item.type === 'topic') {
      if (matchesModifiedSince(item.lastModified, cutoff)) {
        result.push(item);
      }
    } else if (item.type === 'module') {
      if (item.childrenUnavailable || item.truncated) {
        result.push(item);
        continue;
      }
      const allChildren: any[] = item.children ?? [];
      const filteredChildren = filterTreeByModifiedSince(allChildren, cutoff);
      const moduleMatches = matchesModifiedSince(item.lastModified, cutoff);
      if (moduleMatches || filteredChildren.length > 0) {
        // Say what this module lost. lastModified is when the instructor last
        // edited an item, not when it became visible, so a file uploaded early
        // and released later falls on the wrong side of the cutoff (HW12,
        // course 1632232, 2026-11-19). Topics are named; dropped child modules
        // are only counted, which keeps the response bounded.
        const keptTopicIds = new Set(filteredChildren.filter(c => c.type === 'topic').map(c => c.id));
        const hiddenTopics = allChildren
          .filter(c => c.type === 'topic' && !keptTopicIds.has(c.id))
          .map(c => ({ id: c.id, title: c.title, type: c.topicType, lastModified: c.lastModified ?? null }));
        const keptModuleIds = new Set(filteredChildren.filter(c => c.type === 'module').map(c => c.id));
        const hiddenModules = allChildren.filter(c => c.type === 'module' && !keptModuleIds.has(c.id)).length;
        result.push({
          ...item,
          children: filteredChildren,
          ...(hiddenTopics.length > 0 ? { hiddenByFilter: hiddenTopics } : {}),
          ...(hiddenModules > 0 ? { hiddenModulesByFilter: hiddenModules } : {}),
        });
      }
    }
  }
  return result;
}

/**
 * Find modules whose title contains the search term, at any depth. A match is
 * returned with its full subtree and a `path` ("Homeworks > HW12"); the walk
 * does not descend into a match, so a matching descendant is never listed a
 * second time. Modules that matched nothing are walked through to find the
 * nested ones.
 */
function findModulesByTitle(tree: any[], searchTerm: string, parents: string[] = []): any[] {
  const found: any[] = [];
  for (const item of tree) {
    if (item.type !== 'module') continue;
    const path = [...parents, item.title].join(' > ');
    if (String(item.title).toLowerCase().includes(searchTerm)) {
      found.push({ ...item, path });
    } else if (item.children) {
      found.push(...findModulesByTitle(item.children, searchTerm, [...parents, item.title]));
    }
  }
  return found;
}

export function summarizeContentTree(tree: any[], counts = { topicCount: 0, moduleCount: 0, unreadable: 0, truncated: false }) {
  for (const item of tree) {
    if (item.type === 'topic') {
      counts.topicCount++;
    } else if (item.type === 'module') {
      counts.moduleCount++;
      if (item.childrenUnavailable) counts.unreadable++;
      if (item.truncated) counts.truncated = true;
      if (item.children?.length) summarizeContentTree(item.children, counts);
    }
  }
  return counts;
}

/**
 * Register get_course_content tool
 */
export function registerGetCourseContent(server: McpServer, apiClient: D2LApiClient): void {
  readTools(server).registerTool("get_course_content", {
      title: "Get Course Content",
      annotations: { readOnlyHint: true },
      description:
        "Fetch the content tree for a course showing modules, topics, files, and links. Use this when the user asks about course materials, lecture slides, uploaded files, content structure, or what's in a course module. Use moduleTitle to return only matching module subtrees at any depth (e.g. 'Labs', 'Staff', 'HW12'); the server still reads the course tree up to the depth limit before selecting matches. Do not use modifiedSince to decide whether a file exists: it filters on when the instructor last edited an item, so early-uploaded files are missed (see its description). Use maxDepth for a shorter outline. A module marked truncated was not expanded. Retry without maxDepth before reporting it empty. A module or topic that isn't currently available carries isAvailable/availabilityStatus/availabilityMessage (and startDate/endDate when known) explaining why; absence of these fields means it's available now. " + FIND_NEW_FILES_GUIDANCE,
      inputSchema: GetCourseContentSchema,
    },
    async ({ courseId, typeFilter = 'all', moduleTitle, maxDepth, modifiedSince, includeHtml = false }) => {
        diagnostic()?.begin(moduleTitle ? "moduleSearch" : "tree", "modules");

        const progress: PendingProgress = { result: readProgress(apiClient, courseId) };
        progress.result.catch(error => { progress.failure = error; });
        const treeRead = fetchRootContent(apiClient, courseId).then(roots =>
          buildContentTree(apiClient, courseId, roots, progress, typeFilter, maxDepth, 0, undefined, undefined, includeHtml)
        );
        let [contentTree, progressMap] = await Promise.all([treeRead, progress.result]);

        // moduleTitle matches at any depth, so it needs the tree below the
        // root modules. It reads the tree just built (the same fetches, and
        // cache entries, a call without moduleTitle makes): no extra calls.
        let titleNotice: string | undefined;
        const beforeTitle = moduleTitle ? summarizeContentTree(contentTree) : undefined;
        if (moduleTitle) {
          contentTree = findModulesByTitle(contentTree, moduleTitle.toLowerCase());
          if (contentTree.length === 0) {
            titleNotice =
              (beforeTitle?.truncated
                ? `Only the first ${maxDepth ?? MAX_CONTENT_DEPTH} level(s) were checked for "${moduleTitle}" and no module title matched. `
                : `No module title matched at any level of the tree for "${moduleTitle}". `) +
              `Do not report ` +
              "the module as empty or missing: it is not empty just because no title matched, and its title may be worded differently" +
              (typeFilter !== 'all' ? `, or its items may not be of type "${typeFilter}"` : "") +
              ". Try search_course to find the item by keyword.";
          }
        }

        // Apply modifiedSince filter, if requested, after the tree is built:
        // a module's own timestamp may not change when a child topic does, so
        // filtering has to see the whole tree to know which modules to keep.
        const beforeDate = modifiedSince ? summarizeContentTree(contentTree) : undefined;
        if (modifiedSince) {
          contentTree = filterTreeByModifiedSince(contentTree, new Date(modifiedSince));
        }

        const summary = summarizeContentTree(contentTree);
        const { topicCount, moduleCount, unreadable } = summary;
        const filteredOut = beforeDate ? beforeDate.topicCount - topicCount : 0;
        const unreadableOutsideMatches = beforeTitle ? beforeTitle.unreadable - unreadable : 0;
        const truncated = beforeTitle?.truncated ?? summary.truncated;

        const notices: string[] = [];
        if (unreadable || unreadableOutsideMatches) diagnostic()?.partial("modules");
        if (progressMap === null) diagnostic()?.partial("progress");
        if (truncated) diagnostic()?.partial("depth", "truncated");
        if (titleNotice) notices.push(titleNotice);
        if (truncated) {
          notices.push(
            (maxDepth !== undefined ? `maxDepth ${maxDepth}` : `The depth limit of ${MAX_CONTENT_DEPTH}`) +
            " limited this outline. Modules marked truncated may contain more items even when children is []. " +
            "The counts are partial. topicCount and moduleCount cover only the items returned. " +
            (moduleTitle ? "A deeper module may also match the title. " : "") +
            (maxDepth !== undefined ? "Retry without maxDepth to see deeper content." : "Check deeper modules in Brightspace.")
          );
        }
        if (unreadableOutsideMatches > 0) {
          notices.push(
            `${unreadableOutsideMatches} module(s) couldn't be read while looking for the title, so a match may be inside ` +
            "one of them. Try again."
          );
        }
        if (unreadable > 0) {
          notices.push(
            `The contents of ${unreadable} module(s) couldn't be read; they have children null and a ` +
            "childrenUnavailable reason. topicCount leaves out whatever they hold. Do not report " +
            "those modules as empty."
          );
        }
        if (modifiedSince && filteredOut > 0) {
          notices.push(
            `modifiedSince hid ${filteredOut} topic(s). Kept modules list the direct topics they lost in hiddenByFilter ` +
            "and count dropped sub-modules in hiddenModulesByFilter; modules with nothing newer are left out entirely, " +
            "with the topics inside them listed nowhere. lastModified is when " +
            "the instructor last edited an item, not when it became visible to the student, so a file uploaded " +
            "early and released later is missed. Never conclude a file is absent from this filtered result: call " +
            "without modifiedSince or use search_course."
          );
        }

        log("INFO", `get_course_content: Retrieved ${moduleCount} modules and ${topicCount} topics for course ${courseId} (filter: ${typeFilter})${unreadable > 0 ? `, ${unreadable} module(s) unreadable` : ""}`);

        return toolResponse({
          courseId,
          typeFilter,
          contentTree,
          topicCount,
          moduleCount,
          ...(truncated ? { truncated: true } : {}),
          ...(modifiedSince ? { modifiedSince, returned: topicCount, filteredOut } : {}),
          ...(progressMap === null
            ? {
                progressUnavailable:
                  "Couldn't read this user's completion progress, so every topic has isCompleted null. " +
                  "Do not report topics as not completed; try again later.",
              }
            : {}),
          ...(notices.length > 0 ? { notice: notices.join(" ") } : {}),
        });
    }
  );
}
