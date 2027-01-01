import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { SessionStore } from "../../src/auth/session-store.js";
import { NativeCredentialStoreError } from "../../src/auth/credential-store.js";
import { SessionStoreError } from "../../src/utils/errors.js";
import { MemoryCredentialBackend, testToken, writeLegacySession } from "./secure-store-fixtures.js";

describe("SessionStore", () => {
  let dir: string;
  let backend: MemoryCredentialBackend;
  let store: SessionStore;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "secure-session-test-"));
    backend = new MemoryCredentialBackend();
    store = new SessionStore(dir, { backend });
  });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it("persists tokens only as authenticated ciphertext and survives a new store instance", async () => {
    await store.save(testToken);
    expect(await new SessionStore(dir, { backend }).load()).toEqual(testToken);
    const contents = await fs.readFile(path.join(dir, "session.json"), "utf8");
    expect(JSON.parse(contents).version).toBe(2);
    expect(contents).not.toContain(testToken.accessToken);
    expect(contents).not.toContain(testToken.cookieHeader);
    expect(contents).not.toContain(testToken.csrfToken);
    if (process.platform !== "win32") expect((await fs.stat(path.join(dir, "session.json"))).mode & 0o777).toBe(0o600);
    await expect(fs.access(path.join(dir, "salt"))).rejects.toThrow();
  });

  it("returns null only for an absent session", async () => {
    expect(await store.load()).toBeNull();
    expect(backend.writes).toBe(0);
  });

  it("round-trips the optional uniqueName/displayName identity fields", async () => {
    const withIdentity = { ...testToken, uniqueName: "jdoe", displayName: "Jane Doe" };
    await store.save(withIdentity);
    expect(await new SessionStore(dir, { backend }).load()).toEqual(withIdentity);
  });

  it("loads an existing session file saved before uniqueName/displayName existed", async () => {
    // testToken carries neither field, exactly like a session.json written by
    // an older version of this server before identity was ever persisted.
    await store.save(testToken);
    const loaded = await new SessionStore(dir, { backend }).load();
    expect(loaded).toEqual(testToken);
    expect(loaded).not.toHaveProperty("uniqueName");
    expect(loaded).not.toHaveProperty("displayName");
  });

  it("preserves malformed files and reports the failure", async () => {
    const file = path.join(dir, "session.json");
    await fs.writeFile(file, "not-json");
    await expect(store.load()).rejects.toThrow("Existing session data was preserved");
    await expect(store.save(testToken)).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe("not-json");
  });

  it("detects ciphertext tampering without removing the saved session", async () => {
    await store.save(testToken);
    const file = path.join(dir, "session.json");
    const record = JSON.parse(await fs.readFile(file, "utf8"));
    record.encrypted.authTag = "0".repeat(32);
    const tampered = JSON.stringify(record);
    await fs.writeFile(file, tampered);
    await expect(store.load()).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe(tampered);
  });

  it("reports a missing key without generating another key or erasing state", async () => {
    await store.save(testToken);
    const file = path.join(dir, "session.json");
    const saved = await fs.readFile(file, "utf8");
    backend.values.clear();
    await expect(store.load()).rejects.toBeInstanceOf(NativeCredentialStoreError);
    await expect(store.save(testToken)).rejects.toBeInstanceOf(NativeCredentialStoreError);
    expect(backend.writes).toBe(1);
    expect(await fs.readFile(file, "utf8")).toBe(saved);
  });

  it("propagates an unavailable native credential store", async () => {
    await store.save(testToken);
    backend.getPassword = async () => { throw new NativeCredentialStoreError(); };
    await expect(store.load()).rejects.toBeInstanceOf(NativeCredentialStoreError);
  });

  it.each(["username", "hostname"])("migrates legacy %s key derivation only after encrypted save succeeds", async (mode) => {
    await writeLegacySession(dir, os.userInfo().username + (mode === "hostname" ? os.hostname() : ""));
    expect(await store.load()).toEqual(testToken);
    expect(JSON.parse(await fs.readFile(path.join(dir, "session.json"), "utf8")).version).toBe(2);
    expect(await new SessionStore(dir, { backend }).load()).toEqual(testToken);
  });

  it("refuses a version 1 session planted after native key storage is in use", async () => {
    await store.save(testToken);
    // Anything able to write the session directory can forge a version 1
    // record: its key is scrypt over the local account name and a salt it
    // writes itself. Only the native key proves the credential store was
    // reachable, so a version 1 file appearing afterwards is a downgrade.
    const planted = await writeLegacySession(dir);
    await expect(store.load()).rejects.toThrow("not trusted");
    await expect(store.saveIfCurrent({ ...testToken, accessToken: "forged" }, testToken)).rejects.toThrow("not trusted");
    expect(await fs.readFile(path.join(dir, "session.json"), "utf8")).toBe(planted);
    expect(backend.writes).toBe(1);
  });

  it("still upgrades a version 1 session in a directory that has no key yet", async () => {
    // A key belonging to another account directory must not be mistaken for
    // this one's completed upgrade.
    await new SessionStore(path.join(dir, "other-account"), { backend }).save(testToken);
    await writeLegacySession(dir);
    expect(await store.load()).toEqual(testToken);
    expect(JSON.parse(await fs.readFile(path.join(dir, "session.json"), "utf8")).version).toBe(2);
  });

  it("preserves legacy ciphertext when native key storage fails", async () => {
    const saved = await writeLegacySession(dir);
    backend.setPassword = async () => { throw new NativeCredentialStoreError(); };
    await expect(store.load()).rejects.toBeInstanceOf(NativeCredentialStoreError);
    expect(await fs.readFile(path.join(dir, "session.json"), "utf8")).toBe(saved);
  });

  it("preserves legacy ciphertext when atomic writing fails", async () => {
    const saved = await writeLegacySession(dir);
    const failing = new SessionStore(dir, { backend, write: async () => { throw new Error("disk full"); } });
    await expect(failing.load()).rejects.toThrow();
    expect(await fs.readFile(path.join(dir, "session.json"), "utf8")).toBe(saved);
  });

  it("peek() reads a legacy session without upgrading it on disk", async () => {
    const planted = await writeLegacySession(dir);
    expect(await store.peek()).toEqual(testToken);
    expect(await fs.readFile(path.join(dir, "session.json"), "utf8")).toBe(planted);
    expect(backend.writes).toBe(0);
  });

  it("peek() matches load() for an already-upgraded session", async () => {
    await store.save(testToken);
    expect(await store.peek()).toEqual(await store.load());
  });

  it("peek() returns null only for an absent session", async () => {
    expect(await store.peek()).toBeNull();
    expect(backend.writes).toBe(0);
  });

  it("deletes a cleared session without running Trash, whose Windows helper opens a console", async () => {
    const trash = vi.fn();
    const own = new SessionStore(dir, { backend, trash });
    await own.save(testToken);
    await own.clear();
    expect(await own.load()).toBeNull();
    await own.save(testToken);
    expect(await own.clearIfCurrent(testToken)).toBe(true);
    expect(trash).not.toHaveBeenCalled();
    await expect(fs.access(path.join(dir, "session.json"))).rejects.toThrow();
  });

  it("never clears unreadable data", async () => {
    await fs.writeFile(path.join(dir, "session.json"), "{broken");
    await expect(store.clear()).rejects.toThrow();
    expect(await fs.readFile(path.join(dir, "session.json"), "utf8")).toBe("{broken");
  });

  it("keeps a new login when an older mint tries to save or clear", async () => {
    await store.save(testToken);
    const newer = { ...testToken, capturedAt: 200, accessToken: "newer-login" };
    await store.save(newer);
    expect(await store.saveIfCurrent({ ...testToken, accessToken: "stale-mint" }, testToken)).toBe(false);
    expect(await store.clearIfCurrent(testToken)).toBe(false);
    expect(await store.load()).toEqual(newer);
    expect(await store.saveIfCurrent({ ...newer, accessToken: "fresh-mint" }, newer)).toBe(true);
  });

  it("serializes simultaneous compare-and-save updates", async () => {
    await store.save(testToken);
    const other = new SessionStore(dir, { backend });
    const result = await Promise.all([
      store.saveIfCurrent({ ...testToken, accessToken: "mint-a" }, testToken),
      other.saveIfCurrent({ ...testToken, accessToken: "mint-b" }, testToken),
    ]);
    expect(result.filter(Boolean)).toHaveLength(1);
    expect(["mint-a", "mint-b"]).toContain((await store.load())?.accessToken);
  });

  it("rejects non-object session roots without replacing them or reading their key", async () => {
    const file = path.join(dir, "session.json");
    // Model an existing synthetic installation with a key already saved.
    await store.save(testToken);
    expect(backend.writes).toBe(1);
    const get = vi.spyOn(backend, "getPassword");
    const set = vi.spyOn(backend, "setPassword");
    const remove = vi.spyOn(backend, "deletePassword");
    const actions: Array<() => Promise<unknown>> = [
      () => store.load(),
      () => store.peek(),
      () => store.save(testToken),
      () => store.saveIfCurrent(testToken, null),
      () => store.clear(),
      () => store.clearIfCurrent(testToken),
    ];
    const roots = ["null", "false", "0", '""', "[]", "true", "7", '"fixture"'];
    const results: string[] = [];
    for (const raw of roots) {
      for (const action of actions) {
        await fs.writeFile(file, raw);
        get.mockClear();
        set.mockClear();
        remove.mockClear();
        let outcome = "A"; // accepted
        try {
          await action();
        } catch (error) {
          expect(error).toBeInstanceOf(SessionStoreError);
          expect((error as SessionStoreError).message).toContain("Existing session data was preserved.");
          const cause = (error as SessionStoreError).cause;
          outcome = cause instanceof TypeError && cause.message === "Saved session must contain a JSON object." ? "R" : "O";
        }
        const kept = await fs.readFile(file, "utf8") === raw;
        const noKey = get.mock.calls.length === 0 && set.mock.calls.length === 0 && remove.mock.calls.length === 0;
        // R = root rejected, O = other rejection; K/C = kept/changed bytes; N/T = no/touched key backend.
        results.push(`${outcome}${kept ? "K" : "C"}${noKey ? "N" : "T"}`);
      }
    }
    expect(results.join("|")).toBe(Array(roots.length * actions.length).fill("RKN").join("|"));
  });

  it("keeps absence, malformed object handling and explicit removal on their existing paths", async () => {
    const file = path.join(dir, "session.json");
    const get = vi.spyOn(backend, "getPassword");
    const set = vi.spyOn(backend, "setPassword");
    const remove = vi.spyOn(backend, "deletePassword");
    expect(await store.load()).toBeNull();
    expect(await store.peek()).toBeNull();
    await store.clear();
    expect(await store.clearIfCurrent(testToken)).toBe(false);
    expect(await store.remove()).toBe(false);

    for (const [raw, message] of [
      ["{}", "Unsupported saved session version."],
      ['{"version":3}', "Unsupported saved session version."],
      ['{"version":2,"kind":"browser-state"}', "Unsupported encrypted authentication state format."],
    ]) {
      await fs.writeFile(file, raw);
      await expect(store.load()).rejects.toMatchObject({ cause: { message } });
      await expect(store.save(testToken)).rejects.toMatchObject({ cause: { message } });
      expect(await fs.readFile(file, "utf8")).toBe(raw);
    }
    await fs.writeFile(file, "{");
    await expect(store.load()).rejects.toMatchObject({ cause: expect.any(SyntaxError) });
    expect(await fs.readFile(file, "utf8")).toBe("{");

    // An explicit sign-out must still be able to remove damaged state.
    await fs.writeFile(file, "null");
    expect(await store.remove()).toBe(true);
    await expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await store.remove()).toBe(false);
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    expect(await store.saveIfCurrent(testToken, null)).toBe(true);
    expect(await store.load()).toEqual(testToken);
  });
});
