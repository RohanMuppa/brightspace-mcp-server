import fs from "node:fs/promises";
import path from "node:path";
import { syncCourse, type SyncOptions } from "../../src/sync/course-sync.js";
import { vi } from "vitest";
import { MANIFEST_NAME } from "../../src/sync/manifest.js";
import { ApiError } from "../../src/api/errors.js";
import { fakeBrightspace, useDestination, type Fake, type Step } from "./harness.js";

const LE = "/d2l/api/le/1.99/42";

/** Routes of course 42 as the fake Brightspace serves them. */
export const route = (suffix: string): string => `${LE}${suffix}`;

export const folder = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  Id: id,
  Name: name,
  IsHidden: false,
  GroupTypeId: null,
  DueDate: "2026-10-02T23:59:00Z",
  Assessment: { ScoreDenominator: 20, Rubrics: [] },
  Attachments: [],
  ...extra,
});

export const submission = (id: number, files: Array<{ FileId: number; FileName: string; Size?: number }>, by = "A. Student", date = "2026-10-02T21:10:00Z") => ({
  Id: id,
  SubmittedBy: { Identifier: "5", DisplayName: by },
  SubmissionDate: date,
  Comment: null,
  Files: files.map((f) => ({ Size: 10, ...f })),
});

export const news = (id: number, title: string, attachments: Array<{ FileId: number; FileName: string; Size?: number }> | null, extra: Record<string, unknown> = {}) => ({
  Id: id,
  Title: title,
  Body: null,
  IsPublished: true,
  StartDate: "2026-10-01T12:00:00Z",
  CreatedDate: "2026-09-30T12:00:00Z",
  Attachments: attachments === null ? null : attachments.map((a) => ({ Size: 10, ...a })),
  ...extra,
});

export const status = (code: number) => new ApiError(code, "/x", "refused");

export interface Extras {
  /** Answers of `client.get` by route (a value, or an Error to throw). */
  routes: Record<string, unknown>;
  /** What `client.getRaw` serves by route, besides content topics. */
  files: Record<string, Step | Step[]>;
  /** Milliseconds each content file takes, so a deadline can pass between two files. */
  contentDelayMs?: number;
}

/**
 * The content fake plus assignment and announcement routes. The route table is
 * live: a test can change `extras.routes` or `extras.files` between two runs.
 */
export async function fakeCourse(toc: unknown, topics: Record<number, Step | Step[]>, extras: Extras): Promise<Fake & { rawRequests: string[] }> {
  const routes = extras.routes;
  const base = await fakeBrightspace(toc, topics, {});
  const contentGet = base.client.get;
  base.client.lp = (p: string) => `/d2l/api/lp/1.99${p}`;
  // Like the real client, a request made after the signal aborted throws before anything is sent.
  const aborted = (options?: unknown) => (options as { signal?: AbortSignal } | undefined)?.signal?.throwIfAborted();
  base.client.get = vi.fn(async (p: string, options?: unknown) => {
    aborted(options);
    if (p in routes) {
      const hit = routes[p];
      if (hit instanceof Error) throw hit;
      if (typeof hit === "function") return hit(options);
      return hit;
    }
    return contentGet(p, options);
  });
  const contentRaw = base.client.getRaw;
  const rawRequests: string[] = [];
  const counts = new Map<string, number>();
  base.client.getRaw = vi.fn(async (p: string, options?: unknown) => {
    aborted(options);
    if (/\/content\/topics\/\d+\/file/.test(p)) {
      if (extras.contentDelayMs) await new Promise((resolve) => setTimeout(resolve, extras.contentDelayMs));
      return contentRaw(p, options);
    }
    rawRequests.push(p);
    const plan = extras.files[p];
    const steps = Array.isArray(plan) ? plan : [plan];
    const n = counts.get(p) ?? 0;
    counts.set(p, n + 1);
    const step = steps[Math.min(n, steps.length - 1)];
    if (!step) throw new ApiError(404, p, "not found");
    if ("error" in step) throw step.error;
    if ("status" in step) throw new ApiError(step.status, p, "refused");
    if ("short" in step) throw new Error("short bodies are not supported here");
    return new Response(new Uint8Array(step.body), {
      headers: { "Content-Type": "application/pdf", "Content-Length": String(step.body.length) },
    });
  });
  return Object.assign(base, { rawRequests });
}

export const FOLDERS = route("/dropbox/folders/");
export const NEWS = route("/news/");
export const WHOAMI = "/d2l/api/lp/1.99/users/whoami";
export const subsRoute = (id: number) => route(`/dropbox/folders/${id}/submissions/mysubmissions/`);
export const fbRoute = (id: number) => route(`/dropbox/folders/${id}/feedback/myFeedback/`);
export const subFile = (folder: number, sub: number, file: number) => route(`/dropbox/folders/${folder}/submissions/${sub}/files/${file}`);
export const mdPath = "Assignments/Essay 2/feedback.md";

/** An old timestamp makes a no-rewrite assertion independent of the filesystem clock's resolution. */
export async function markManifestTime(root: string): Promise<() => Promise<boolean>> {
  const file = path.join(root, MANIFEST_NAME);
  const prior = new Date("2020-01-01T00:00:00Z");
  await fs.utimes(file, prior, prior);
  return async () => (await fs.stat(file)).mtimeMs === prior.getTime();
}

interface Setup extends Partial<Extras> {
  toc?: unknown;
  topics?: Record<number, Step | Step[]>;
}

export function cancelAfterDownload(): Partial<SyncOptions> {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    onProgress: (event) => { if (event.type === "downloaded") controller.abort(); },
  };
}

/** Start a fresh course or sync the same one again after editing the live route tables. */
export function useCourse(defaults: Partial<SyncOptions>) {
  const disk = useDestination();
  const extras: Extras = { routes: {}, files: {} };
  let fake: Awaited<ReturnType<typeof fakeCourse>>;

  async function start(setup: Setup) {
    extras.routes = { ...setup.routes };
    extras.files = { ...setup.files };
    extras.contentDelayMs = setup.contentDelayMs;
    fake = await fakeCourse(setup.toc ?? { Modules: [], Topics: [] }, setup.topics ?? {}, extras);
  }
  const sync = (options: Partial<SyncOptions> = {}) => syncCourse(fake.client, {
    courseId: 42, destination: disk.root, sleep: async () => {}, retryDelaysMs: [], ...defaults, ...options,
  });
  async function run(setup: Setup, options?: Partial<SyncOptions>) {
    await start(setup);
    return sync(options);
  }
  const read = (rel: string) => fs.readFile(path.join(disk.root, ...rel.split("/")), "utf8");
  const getPaths = (): string[] => fake.client.get.mock.calls.map((c: unknown[]) => String(c[0]));
  return { disk, extras, start, sync, run, read, getPaths, get fake() { return fake; } };
}
