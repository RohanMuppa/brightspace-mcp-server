import { beforeEach, describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { deleteStoredPassword, getStoredPassword, getStoredTotpUri, setStoredPassword, setStoredTotpUri } from "../../src/auth/credential-store.js";
import { accountSessionDirectory } from "../../src/utils/config.js";
import { buildConfigToSave } from "../../src/setup/config.js";
import { MemoryCredentialBackend } from "./secure-store-fixtures.js";

const SCHOOL = "https://purdue.brightspace.com";
const SERVICE = "brightspace-mcp-server";
const URI = "otpauth://totp/Purdue?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

/** The key format every release up to 4.0.0 wrote: the username hashed exactly as given. */
function legacyKey(prefix: "password" | "totp", username: string): string {
  const hash = createHash("sha256").update(JSON.stringify([SCHOOL, username])).digest("hex");
  return JSON.stringify([SERVICE, `${prefix}:${hash}`]);
}

let backend: MemoryCredentialBackend;
beforeEach(() => { backend = new MemoryCredentialBackend(); });

describe("Email usernames identify one account whatever their casing", () => {
  it.each([
    ["finds a password saved under a mixed-case email when asked with the lowercase form", "Student@Purdue.edu"],
    ["ignores whitespace around the username", "  student@purdue.edu \n"],
  ])("%s", async (_, username) => {
    await setStoredPassword(SCHOOL, username, "dummy-password", backend);
    expect(await getStoredPassword(SCHOOL, "student@purdue.edu", backend)).toBe("dummy-password");
  });

  it("finds an authenticator enrollment saved under a mixed-case email when asked with the lowercase form", async () => {
    await setStoredTotpUri(SCHOOL, "Student@purdue.edu", URI, backend);
    expect(await getStoredTotpUri(SCHOOL, "student@purdue.edu", backend)).toBe(URI);
  });

  it.each([
    ["keeps the case of a plain username, which a school may treat as case-sensitive", "Alice", SCHOOL, "alice"],
    ["keeps the same email at two schools apart", "student@purdue.edu", "https://other.example", "Student@purdue.edu"],
    ["keeps two different emails apart", "student@purdue.edu", SCHOOL, "Other@purdue.edu"],
  ])("%s", async (_, saved, school, lookup) => {
    await setStoredPassword(SCHOOL, saved, "dummy-password", backend);
    expect(await getStoredPassword(school, lookup, backend)).toBeNull();
  });
});

describe("Credentials saved by earlier releases stay usable", () => {
  it("still reads a password saved under the exact mixed-case username", async () => {
    backend.values.set(legacyKey("password", "Student@purdue.edu"), "dummy-password");
    expect(await getStoredPassword(SCHOOL, "Student@purdue.edu", backend)).toBe("dummy-password");
  });

  it("moves a legacy exact-case password to the shared key, so any casing finds it afterwards", async () => {
    backend.values.set(legacyKey("password", "Student@purdue.edu"), "dummy-password");
    await getStoredPassword(SCHOOL, "Student@purdue.edu", backend);
    expect([...backend.values.keys()]).toEqual([legacyKey("password", "student@purdue.edu")]);
  });

  it("still reads a password saved with surrounding whitespace in the username", async () => {
    backend.values.set(legacyKey("password", " Student@purdue.edu "), "dummy-password");
    expect(await getStoredPassword(SCHOOL, " Student@purdue.edu ", backend)).toBe("dummy-password");
  });

  it("still returns a legacy password when the store refuses the migration write", async () => {
    backend.values.set(legacyKey("password", "Student@purdue.edu"), "dummy-password");
    backend.setPassword = async () => { throw new Error("locked"); };
    expect(await getStoredPassword(SCHOOL, "Student@purdue.edu", backend)).toBe("dummy-password");
  });

  it("keeps the legacy password when the store refuses the migration write", async () => {
    backend.values.set(legacyKey("password", "Student@purdue.edu"), "dummy-password");
    backend.setPassword = async () => { throw new Error("locked"); };
    await getStoredPassword(SCHOOL, "Student@purdue.edu", backend);
    expect(backend.values.get(legacyKey("password", "Student@purdue.edu"))).toBe("dummy-password");
  });

  it("still reads an authenticator enrollment saved under the exact mixed-case username", async () => {
    backend.values.set(legacyKey("totp", "Student@purdue.edu"), URI);
    expect(await getStoredTotpUri(SCHOOL, "Student@purdue.edu", backend)).toBe(URI);
  });

  it("reads a Purdue-fork enrollment saved under the lowercased email when the username is mixed-case", async () => {
    backend.values.set(legacyKey("totp", "student@purdue.edu"), URI);
    expect(await getStoredTotpUri(SCHOOL, "Student@purdue.edu", backend)).toBe(URI);
  });

  it("deletes a legacy exact-case password along with the shared one", async () => {
    backend.values.set(legacyKey("password", "Student@purdue.edu"), "dummy-password");
    await deleteStoredPassword(SCHOOL, "Student@purdue.edu", backend);
    expect(backend.values.size).toBe(0);
  });
});

describe("Session directories follow the same account identity", () => {
  it("gives mixed-case and lowercase forms of an email the same session directory", () => {
    expect(accountSessionDirectory("/root", SCHOOL, " Student@Purdue.edu"))
      .toBe(accountSessionDirectory("/root", SCHOOL, "student@purdue.edu"));
  });

  it("keeps two plain usernames that differ only in case apart", () => {
    expect(accountSessionDirectory("/root", SCHOOL, "Alice"))
      .not.toBe(accountSessionDirectory("/root", SCHOOL, "alice"));
  });

  it("keeps using a session directory an earlier release created under the exact-case username", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "username-casing-"));
    try {
      const hash = createHash("sha256").update(JSON.stringify([SCHOOL, "Student@purdue.edu"])).digest("hex");
      const legacy = path.join(root, "accounts", hash);
      await fs.mkdir(legacy, { recursive: true });
      expect(accountSessionDirectory(root, SCHOOL, "Student@purdue.edu")).toBe(legacy);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Setup saves the canonical username", () => {
  it.each([
    ["saves an email trimmed and lowercased", null, " Student@Purdue.edu ", "student@purdue.edu"],
    ["saves a plain username trimmed with its case kept", null, " Alice ", "Alice"],
    ["keeps the saved spelling when the same email is typed again in another case",
      "Student@purdue.edu", "student@PURDUE.edu ", "Student@purdue.edu"],
    ["lowercases a newly typed email that replaces a different saved account",
      "Other@purdue.edu", "Student@purdue.edu", "student@purdue.edu"],
  ] as const)("%s", (_, saved, username, expected) => {
    const existing = saved && { baseUrl: SCHOOL, username: saved };
    const config = buildConfigToSave(existing, { baseUrl: SCHOOL, username, password: "x", headless: true });
    expect(config.username).toBe(expected);
  });
});

