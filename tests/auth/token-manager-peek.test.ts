/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TokenManager } from "../../src/auth/token-manager.js";
import { SessionStore } from "../../src/auth/session-store.js";
import type { TokenData } from "../../src/types/index.js";
import { MemoryCredentialBackend } from "./secure-store-fixtures.js";

const BASE_URL = "https://purdue.brightspace.com";

const savedToken = (extra: Partial<TokenData> = {}): TokenData => ({
  accessToken: "saved-token-12345678",
  tenantOrigin: BASE_URL,
  capturedAt: Date.now(),
  expiresAt: Date.now() + 3_600_000,
  source: "browser",
  cookieHeader: "d2lSessionVal=abc",
  csrfToken: "xsrf",
  uniqueName: "alice@purdue.edu",
  ...extra,
});

/** Every method a test must be able to prove was not called. */
function stubStore(saved: TokenData | null) {
  return {
    load: vi.fn(async () => saved),
    peek: vi.fn(async () => saved),
    save: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    saveIfCurrent: vi.fn(async () => true),
    clearIfCurrent: vi.fn(async () => true),
    fingerprint: vi.fn(async () => "fp-1" as string | null | undefined),
  };
}

const noWrites = (store: ReturnType<typeof stubStore>) => {
  expect(store.save).not.toHaveBeenCalled();
  expect(store.clear).not.toHaveBeenCalled();
  expect(store.saveIfCurrent).not.toHaveBeenCalled();
  expect(store.clearIfCurrent).not.toHaveBeenCalled();
};

describe("TokenManager.peekToken", () => {
  it("returns a valid saved token and lets the first getToken use it without another read", async () => {
    const store = stubStore(savedToken());
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store });

    const peeked = await manager.peekToken();
    const first = await manager.getToken();

    expect(peeked?.accessToken).toBe("saved-token-12345678");
    expect(first).toBe(peeked);
    expect(store.peek).toHaveBeenCalledTimes(1);
    expect(store.load).not.toHaveBeenCalled();
    noWrites(store);
  });

  it("answers null and leaves a stale token alone: it never mints, writes or deletes", async () => {
    const mint = vi.fn(async () => ({ ok: true as const, accessToken: "minted-token-12345678" }));
    const store = stubStore(savedToken({ expiresAt: Date.now() + 60_000 }));
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store, mint });

    expect(await manager.peekToken()).toBeNull();

    expect(mint).not.toHaveBeenCalled();
    noWrites(store);
  });

  it("answers null for a token saved for another school", async () => {
    const store = stubStore(savedToken({ tenantOrigin: "https://other.brightspace.com" }));
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store });

    expect(await manager.peekToken()).toBeNull();
    noWrites(store);
  });

  it("answers null when nothing is saved", async () => {
    const store = stubStore(null);
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store });

    expect(await manager.peekToken()).toBeNull();
    noWrites(store);
  });

  it("answers null instead of throwing when the saved session cannot be read", async () => {
    const store = stubStore(savedToken());
    store.peek.mockRejectedValue(new Error("credential store locked"));
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store });

    await expect(manager.peekToken()).resolves.toBeNull();
    noWrites(store);
  });

  it("answers null for a store that cannot peek, and never falls back to load", async () => {
    const store = stubStore(savedToken());
    const { peek: _peek, ...withoutPeek } = store;
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: withoutPeek });

    expect(await manager.peekToken()).toBeNull();
    expect(store.load).not.toHaveBeenCalled();
  });

  it("answers null for D2L_ACCESS_TOKEN and D2L_SESSION_COOKIE, which have no saved session", async () => {
    for (const env of [{ envAccessToken: "pasted-token-12345678" }, { envSessionCookie: "d2lSessionVal=a; d2lSecureSessionVal=b" }]) {
      const store = stubStore(savedToken());
      const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store, mintEnvCookie: true, ...env });

      expect(await manager.peekToken()).toBeNull();
      expect(store.peek).not.toHaveBeenCalled();
    }
  });

  it("a getToken that starts during the peek joins it: the credential store is read once", async () => {
    const store = stubStore(savedToken());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    store.peek.mockImplementation(async () => {
      await gate;
      return savedToken();
    });
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store });

    const peeking = manager.peekToken();
    const getting = manager.getToken();
    release();

    expect((await getting)?.accessToken).toBe("saved-token-12345678");
    expect(await peeking).not.toBeNull();
    expect(store.peek).toHaveBeenCalledTimes(1);
    expect(store.load).not.toHaveBeenCalled();
  });

  it("still lets getToken mint from a stale session afterwards, as it always did", async () => {
    const mint = vi.fn(async () => ({ ok: true as const, accessToken: "minted-token-12345678" }));
    const store = stubStore(savedToken({ expiresAt: Date.now() + 60_000 }));
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: store, mint });

    expect(await manager.peekToken()).toBeNull();
    const token = await manager.getToken();

    expect(mint).toHaveBeenCalledTimes(1);
    expect(token?.accessToken).toBe("minted-token-12345678");
  });
});

describe("TokenManager.peekToken on a real saved session", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "token-manager-peek-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reads the encrypted file another process saved, leaving the file as it was", async () => {
    const backend = new MemoryCredentialBackend();
    await new SessionStore(dir, { backend }).save(savedToken());
    const before = await fs.readFile(path.join(dir, "session.json"));
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: new SessionStore(dir, { backend }) });

    const peeked = await manager.peekToken();

    expect(peeked?.accessToken).toBe("saved-token-12345678");
    expect(await fs.readFile(path.join(dir, "session.json"))).toEqual(before);
  });

  it("finds no session when none was saved, and creates nothing", async () => {
    const manager = new TokenManager({ baseUrl: BASE_URL, sessionStore: new SessionStore(dir, { backend: new MemoryCredentialBackend() }) });

    expect(await manager.peekToken()).toBeNull();
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
