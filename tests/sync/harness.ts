import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, onTestFinished, vi } from "vitest";
import { ApiError, RateLimitError } from "../../src/api/errors.js";

/** A small valid PDF whose bytes differ per `tag`, so file sizes can differ. */
export const pdf = (tag = "", pad = 64): Buffer =>
  Buffer.concat([Buffer.from(`%PDF-1.4\n${tag}\n`), Buffer.alloc(pad)]);

export const ok = (tag = "x", pad = 64): Step => ({ body: pdf(tag, pad) });
export const url = (name: string) => `/content/enforced/42-Course/${encodeURIComponent(name)}`;

export const fileTopic = (id: number, url: string | null, extra: Record<string, unknown> = {}) => ({
  TopicId: id,
  Title: `Topic ${id}`,
  TypeIdentifier: "File",
  TopicType: 1,
  Url: url,
  IsBroken: false,
  ...extra,
});

export const module_ = (id: number, title: string, topics: unknown[] = [], modules: unknown[] = []) => ({
  ModuleId: id,
  Title: title,
  Topics: topics,
  Modules: modules,
});

/** What the fake Brightspace does when a topic's file is requested, in order; the last entry repeats. */
export type Step =
  | { body: Buffer; disposition?: string; noLength?: boolean }
  | { status: number; retryAfter?: number }
  | { short: true; body: Buffer }
  | { error: Error };

export interface Fake {
  client: any;
  requests: Map<number, number>;
  tocReads: () => number;
  close: () => Promise<void>;
}

/**
 * A stand-in for the API client over a local HTTP server. The real client
 * insists on https, so this reproduces what it hands a tool: a Response for a
 * served file and an ApiError / RateLimitError for a refusal.
 */
export async function fakeBrightspace(toc: unknown, topics: Record<number, Step | Step[]>, extra: Record<string, unknown> = {}): Promise<Fake> {
  const requests = new Map<number, number>();
  let tocReads = 0;
  const server = http.createServer((req, res) => {
    const body = (shortBodies.get(req.url ?? "") ?? Buffer.alloc(0));
    res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": String(body.length * 2) });
    res.write(body, () => res.socket?.destroy());
  });
  const shortBodies = new Map<string, Buffer>();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  // A test can start more than one fake, including when a previous run failed.
  onTestFinished(() => server.listening ? close() : undefined);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const client = {
    origin: "https://school.brightspace.test",
    le: (id: number, p: string) => `/d2l/api/le/1.99/${id}${p}`,
    get: vi.fn(async (p: string) => {
      if (p.endsWith("/content/toc")) {
        tocReads++;
        return toc;
      }
      const override = extra[p];
      if (override instanceof Error) throw override;
      if (override !== undefined) return override;
      throw new ApiError(404, p, "not found");
    }),
    getRaw: vi.fn(async (p: string) => {
      const id = Number(/topics\/(\d+)\/file/.exec(p)?.[1]);
      const n = requests.get(id) ?? 0;
      requests.set(id, n + 1);
      const plan = topics[id];
      const steps = Array.isArray(plan) ? plan : [plan];
      const step = steps[Math.min(n, steps.length - 1)];
      if (!step) throw new ApiError(404, p, "File not found");
      if ("error" in step) throw step.error;
      if ("status" in step) {
        if (step.status === 429) throw new RateLimitError(p, step.retryAfter);
        throw new ApiError(step.status, p, "refused");
      }
      if ("short" in step) {
        const route = `/short/${id}/${n}`;
        shortBodies.set(route, step.body);
        return fetch(`${base}${route}`);
      }
      return new Response(new Uint8Array(step.body), {
        headers: {
          "Content-Type": "application/pdf",
          ...(step.noLength ? {} : { "Content-Length": String(step.body.length) }),
          ...(step.disposition ? { "Content-Disposition": step.disposition } : {}),
        },
      });
    }),
  };
  return {
    client,
    requests,
    tocReads: () => tocReads,
    close,
  };
}

export async function tempRoot(prefix = "course-sync-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Holds the first exclusive create of `lock` between its two steps: the file exists, and nothing is in
 * it yet. `created` resolves then. `retried` resolves once another process has looked at the empty file
 * and tried to create its own again. `finish` lets the owner write its content.
 */
export function holdLockWrite(lock: string) {
  const real = fs.writeFile.bind(fs) as (...args: unknown[]) => Promise<void>;
  const created = Promise.withResolvers<void>();
  const retried = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let creates = 0;
  const spy = vi.spyOn(fs, "writeFile").mockImplementation((async (file: unknown, body: string, options: { mode?: number }) => {
    if (String(file) !== lock) return real(file, body, options);
    creates++;
    if (creates === 1) {
      const handle = await fs.open(lock, "wx", options.mode);
      try {
        created.resolve();
        await finish.promise;
        await handle.writeFile(body);
      } finally {
        await handle.close();
      }
      return;
    }
    const again = creates >= 3;
    try {
      await real(file, body, options);
    } finally {
      if (again) retried.resolve();
    }
  }) as never);
  onTestFinished(() => spy.mockRestore());
  return { created: created.promise, retried: retried.promise, finish: finish.resolve };
}

/**
 * Fails the first call of `method` on each path that `of` picks, the way Windows does for a file another process
 * has just removed or still has open. `meanwhile` is what that other process does before the next try.
 */
export function refuseFirst(method: "readFile" | "writeFile" | "rm", of: (file: string) => boolean, meanwhile?: () => Promise<unknown>): Set<string> {
  const refused = new Set<string>();
  const real = fs[method].bind(fs) as (...args: unknown[]) => Promise<unknown>;
  const spy = vi.spyOn(fs, method).mockImplementation((async (file: unknown, ...rest: unknown[]) => {
    if (of(String(file)) && !refused.has(String(file))) {
      refused.add(String(file));
      await meanwhile?.();
      const syscall = method === "rm" ? "unlink" : "open";
      throw Object.assign(new Error(`EPERM: operation not permitted, ${syscall} '${file}'`), { code: "EPERM", syscall });
    }
    return real(file, ...rest);
  }) as never);
  onTestFinished(() => spy.mockRestore());
  return refused;
}

/**
 * Makes the disk full for `path`: the file is created, and only `fits` characters of its text go in. Some network
 * drives say so only when the file is closed (`syscall`). `meanwhile` is what another process does before the error.
 */
export function fillDisk(path: string, { fits = 0, syscall = "write", meanwhile }: { fits?: number; syscall?: string; meanwhile?: () => Promise<unknown> } = {}): void {
  const real = fs.writeFile.bind(fs) as (...args: unknown[]) => Promise<void>;
  const spy = vi.spyOn(fs, "writeFile").mockImplementation((async (file: unknown, body: string, options: unknown) => {
    if (String(file) !== path) return real(file, body, options);
    await real(file, body.slice(0, fits), options);
    await meanwhile?.();
    throw Object.assign(new Error(`ENOSPC: no space left on device, ${syscall}`), { code: "ENOSPC", syscall });
  }) as never);
  onTestFinished(() => spy.mockRestore());
}

/** A private parent makes any write escaping the destination visible. */
export function useDestination() {
  const disk = { parent: "", root: "" };
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    disk.parent = await tempRoot();
    disk.root = path.join(disk.parent, "dest");
    await fs.mkdir(disk.root);
    return () => { vi.restoreAllMocks(); };
  });
  return disk;
}

/** Every file under `dir`, relative, with forward slashes, sorted. */
export async function listTree(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, prefix: string) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      // The sync's own bookkeeping, covered by its own tests.
      if (!prefix && (entry.name === ".brightspace-sync.json" || entry.name === ".brightspace-sync.lock")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push(`${rel}/`);
        await walk(path.join(current, entry.name), rel);
      } else out.push(rel);
    }
  }
  await walk(dir, "");
  return out.sort();
}

export function expectContains(actual: string | string[], ...values: string[]) {
  for (const value of values) expect(actual).toContain(value);
}

export function registerTool(fake: Fake, register: (server: never, client: never, options?: never) => void, options?: unknown) {
  let config: any;
  let handler: any;
  register({ registerTool: (_name: string, c: unknown, f: any) => { config = c; handler = f; } } as never, fake.client as never, options as never);
  return { config, call: handler };
}

export const weekOne = () => ({ Modules: [module_(1, "Week 1", [
  fileTopic(10, "/content/enforced/42-C/A.pdf"), fileTopic(11, "/content/enforced/42-C/B.pdf"),
])] });

