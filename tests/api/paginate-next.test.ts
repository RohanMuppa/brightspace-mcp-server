import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/utils/logger.js", () => ({ log: vi.fn() }));

import { log } from "../../src/utils/logger.js";
import type { D2LApiClient } from "../../src/api/client.js";
import { fetchAllObjects } from "../../src/api/paginate.js";

/**
 * D2L returns Next in three shapes across tenants: an absolute URL, a bare
 * bookmark, and a server-relative path. The third was previously appended as
 * if it were a bookmark, which asks for a page that does not exist.
 */

const first = "/d2l/api/lp/1.0/1/classlist/paged/";

async function follow(next: string, isSecond: (path: string) => boolean = () => false) {
  const requested: string[] = [];
  const get = vi.fn(async (path: string) => {
    requested.push(path);
    return isSecond(path) ? { Objects: ["b"], Next: null } : { Objects: ["a"], Next: next };
  });
  const all = await fetchAllObjects<string>({ get } as unknown as D2LApiClient, first);
  return { all, requested };
}

describe("fetchAllObjects Next shapes", () => {
  it("follows a server-relative Next as a path, not a bookmark", async () => {
    const second = first + "?page=2";
    const { all, requested } = await follow(second, path => path === second);
    expect(all).toEqual(["a", "b"]);
    expect(requested[1]).toBe(second);
    expect(requested[1]).not.toContain("bookmark=");
  });

  it("still treats a bare token as a bookmark", async () => {
    const { all, requested } = await follow("tok2", path => path.includes("bookmark=tok2"));
    expect(all).toEqual(["a", "b"]);
    expect(requested[1]).toContain("bookmark=tok2");
  });

  it.each([
    ["a server-relative", "/d2l/lp/home"],
    ["an absolute", "https://tenant.example/d2l/lp/home?bookmark=tok2"],
  ])("does not follow %s Next outside /d2l/api/", async (_, next) => {
    const { all, requested } = await follow(next);
    expect(all).toEqual(["a"]);
    expect(requested).toEqual([first]);
  });

  it("never logs the query string of a rejected server-relative Next link", async () => {
    await follow("/d2l/lp/home?d2lSessionVal=SECRET123");

    expect(vi.mocked(log)).toHaveBeenCalled();
    for (const call of vi.mocked(log).mock.calls) {
      const serialized = JSON.stringify(call);
      expect(serialized).not.toContain("d2lSessionVal");
      expect(serialized).not.toContain("?");
    }
  });

  it("keeps fetched pages when an absolute Next cannot be parsed", async () => {
    for (const next of [
      "https://",
      "https://[bad/d2l/api/lp/1.0/1/classlist/paged/?d2lSessionVal=SECRET123",
      "https://bad host/d2l/api/lp/1.0/1/classlist/paged/?d2lSessionVal=SECRET123",
    ]) {
      vi.mocked(log).mockClear();
      const { all, requested } = await follow(next);
      expect(all).toEqual(["a"]);
      expect(requested).toEqual([first]);
      expect(vi.mocked(log)).toHaveBeenCalled();
      for (const call of vi.mocked(log).mock.calls) {
        expect(JSON.stringify(call)).not.toContain("d2lSessionVal");
      }
    }
  });

  it("still follows a normal /d2l/api/... Next", async () => {
    const second = first + "?bookmark=tok2";
    const { all, requested } = await follow("https://tenant.example" + second, path => path === second);
    expect(all).toEqual(["a", "b"]);
    expect(requested[1]).toBe(second);
  });

  const options = { ttl: 4_321 };

  async function traceNext(next: string) {
    const requested: unknown[][] = [];
    const incomplete = vi.fn();
    vi.mocked(log).mockClear();
    const get = vi.fn(async (path: string, receivedOptions: unknown) => {
      requested.push([path, receivedOptions]);
      return requested.length === 1
        ? { Objects: ["first"], Next: next }
        : { Objects: ["second"], Next: null };
    });
    const rows = await fetchAllObjects<string>({ get } as unknown as D2LApiClient, first, options, incomplete);
    return { rows, requested, incomplete: incomplete.mock.calls.length, diagnostics: vi.mocked(log).mock.calls };
  }

  const continued = (second: string) => ({
    rows: ["first", "second"], requested: [[first, options], [second, options]],
    incomplete: 0, diagnostics: [],
  });
  const stopped = (nextPath: string) => ({
    rows: ["first"], requested: [[first, options]], incomplete: 1,
    diagnostics: [["INFO", "Pagination stopped: Next link left the D2L API", { firstPath: first, nextPath }]],
  });

  it("keeps fetched rows when a relative Next dot segment resolves outside the API", async () => {
    const next = "/d2l/api/../outside-placeholder/?opaque=placeholder";
    expect(JSON.stringify(await traceNext(next))).toBe(JSON.stringify(stopped("/d2l/outside-placeholder/")));
  });

  it("also stops an encoded relative dot segment outside the API", async () => {
    const next = "/d2l/api/%2e%2e/outside-placeholder/?opaque=placeholder";
    expect(JSON.stringify(await traceNext(next))).toBe(JSON.stringify(stopped("/d2l/outside-placeholder/")));
  });

  it("keeps the original relative path when normalization remains inside the API", async () => {
    const next = "/d2l/api/synthetic/../next-placeholder/?raw=a%2fb&text=a+b";
    expect(await traceNext(next)).toEqual(continued(next));
  });

  it("preserves normalized absolute API pagination paths and their query", async () => {
    const next = "https://pagination.invalid/d2l/api/synthetic/../next-placeholder/?raw=a%2fb&text=a+b";
    expect(await traceNext(next)).toEqual(continued("/d2l/api/next-placeholder/?raw=a%2fb&text=a+b"));
  });

  it("preserves raw bookmark handling and TTL", async () => {
    expect(await traceNext("next/part+value")).toEqual(continued(first + "?bookmark=next%2Fpart%2Bvalue"));
  });

  it("retains previously rejected paths and the safe incomplete diagnostic", async () => {
    const outside = "/d2l/outside-placeholder/";
    expect(await traceNext(outside + "?opaque=placeholder")).toEqual(stopped(outside));
    expect(await traceNext("https://pagination.invalid/d2l/api/../outside-placeholder/?opaque=placeholder"))
      .toEqual(stopped(outside));
  });
});
