import { vi } from "vitest";
import type { ApiVersions } from "../../src/api/types.js";
import type { VersionCache } from "../../src/api/version-cache.js";

// The runtime saves the API versions it discovers in the background and does
// not wait for the write. A test that tears down its session folder right after
// a tool call can delete the folder while that write lands in it, which fails
// the delete with ENOTEMPTY (the 6.0.9 publish run on macOS, Node 24). So no
// test touches the disk for this by default: every runtime gets a cache that
// lives in memory. A test of the real file cache opts back in with
// vi.unmock("../../src/api/version-cache.js") and waits for the write itself,
// through the client's versionCacheSettled().
vi.mock("../../src/api/version-cache.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/api/version-cache.js")>();
  return {
    ...real,
    fileVersionCache(): VersionCache {
      let saved: ApiVersions | undefined;
      return {
        async load() {
          return saved;
        },
        async save(versions) {
          saved = versions;
        },
        async clear() {
          saved = undefined;
        },
      };
    },
  };
});
