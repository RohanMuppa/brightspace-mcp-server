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
});

