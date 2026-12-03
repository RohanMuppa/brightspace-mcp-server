import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { acquireProcessLock } from "../../src/auth/auth-lock.js";
import { authLockPath } from "../../src/auth/mfa-challenge.js";
import { getStoredPassword, getStoredTotpUri, setStoredPassword, setStoredTotpUri } from "../../src/auth/credential-store.js";
import { SessionStore } from "../../src/auth/session-store.js";
import type { EverywhereDeps } from "../../src/auth/sign-out-everywhere.js";
import { registerSignOut } from "../../src/tools/sign-out.js";
import type { AppConfig, TokenData } from "../../src/types/index.js";
import { MemoryCredentialBackend } from "../auth/secure-store-fixtures.js";

/**
 * sign_out's scope argument, against a fake Brightspace and a fake credential
 * store that holds a saved password, an authenticator key, and the key the
 * saved session is encrypted with. No scope may change that store. Nothing
 * here touches a real school, keychain or session.
 */

const BASE_URL = "https://school.example";
const USERNAME = "jdoe@example.edu";
const PASSWORD = "fake-password";
const TOTP = "otpauth://totp/fake?secret=FAKE";
const MICROSOFT_URL = "https://mysignins.microsoft.com/security-info";
const OTHER_FILES = ["storage-state.encrypted.json", "microsoft-session.json"];
const COOKIES = "d2lSessionVal=fake-session; d2lSecureSessionVal=fake-secure";
const savedToken: TokenData = {
  accessToken: "fake-bearer",
  tenantOrigin: BASE_URL,
  capturedAt: 1,
  expiresAt: 2,
  source: "browser",
  cookieHeader: COOKIES,
  csrfToken: "fake-xsrf",
};

let dir: string;
let backend: MemoryCredentialBackend;
let requests: Array<{ url: string; cookie: string | undefined }>;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "sign-out-scope-test-"));
  backend = new MemoryCredentialBackend();
  requests = [];
  await setStoredPassword(BASE_URL, USERNAME, PASSWORD, backend);
  await setStoredTotpUri(BASE_URL, USERNAME, TOTP, backend);
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const config: () => AppConfig = () => ({
  baseUrl: BASE_URL,
  sessionDir: dir,
  tokenTtl: 3600,
  headless: true,
  username: USERNAME,
  courseFilter: { activeOnly: true },
});

/** A real encrypted session.json (its key goes into the fake store) plus the browser state files. */
async function seed(token: TokenData = savedToken): Promise<void> {
  await new SessionStore(dir, { backend }).save(token);
  for (const name of OTHER_FILES) await fs.writeFile(path.join(dir, name), `${name} contents`);
}

const exists = (file: string) => fs.access(path.join(dir, file)).then(() => true, () => false);

/** A Brightspace that ends the session at /d2l/logout and then answers /d2l/home as signed out. */
function brightspace(options: { logoutFails?: boolean; stillSignedIn?: boolean } = {}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, cookie: (init?.headers as Record<string, string> | undefined)?.cookie });
    if (url.endsWith("/d2l/logout")) {
      if (options.logoutFails) throw new Error("connect ECONNREFUSED");
      return new Response(null, { status: 302, headers: { location: "/d2l/login" } });
    }
    if (options.stillSignedIn) {
      return new Response("<script>localStorage.setItem('XSRF.Token','abcdefghijklmnopqrstuv')</script>", { status: 200 });
    }
    return new Response(null, { status: 302, headers: { location: "/d2l/login?sessionExpired=1" } });
  }) as typeof fetch;
}

function deps(overrides: Partial<EverywhereDeps> = {}): EverywhereDeps {
  return {
    readSession: (sessionDir) => new SessionStore(sessionDir, { backend }).peek(),
    fetchImpl: brightspace(),
    ...overrides,
  };
}

async function signOut(args: Record<string, unknown> | undefined, everywhere: EverywhereDeps) {
  const server = new McpServer({ name: "sign-out-scope-test", version: "1" });
  registerSignOut(server, config(), { clearCache() {} }, { forgetSession() {} }, undefined, undefined, async () => false, everywhere);
  const client = new Client({ name: "sign-out-scope-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: "sign_out", ...(args ? { arguments: args } : {}) });
    return {
      result,
      text: (result.content as Array<{ type: string; text: string }>)[0].text,
      isError: result.isError === true,
      fields: result.structuredContent as Record<string, unknown> | undefined,
    };
  } finally {
    await client.close();
    await server.close();
  }
}

/** Every entry in the fake store, and how many writes it has seen. */
const storeState = () => ({ values: new Map(backend.values), writes: backend.writes });

async function expectStoreUnchanged(before: ReturnType<typeof storeState>): Promise<void> {
  expect(storeState()).toEqual(before);
  expect(await getStoredPassword(BASE_URL, USERNAME, backend)).toBe(PASSWORD);
  expect(await getStoredTotpUri(BASE_URL, USERNAME, backend)).toBe(TOTP);
}

describe("sign_out without a scope or with this_computer", () => {
  it("gives the same answer as before scopes existed and changes nothing in the credential store", async () => {
    await seed();
    const before = storeState();
    const unscoped = await signOut(undefined, deps());

    expect(unscoped.isError).toBe(false);
    expect(unscoped.text).toMatch(/^Signed out of Brightspace on this computer\.\nRemoved: session\.json, storage-state\.encrypted\.json, microsoft-session\.json\n/);
    expect(unscoped.text).toMatch(/It does not sign you out of Microsoft or Brightspace on other devices\.$/);
    expect(unscoped.fields).toBeUndefined();

    await seed();
    const scoped = await signOut({ scope: "this_computer" }, deps());
    expect(scoped.result).toEqual(unscoped.result);

    expect(requests).toEqual([]);
    await expectStoreUnchanged(before);
  });

  it("this_computer says already signed out in the same words when nothing is saved", async () => {
    const unscoped = await signOut(undefined, deps());
    const scoped = await signOut({ scope: "this_computer" }, deps());
    expect(scoped.result).toEqual(unscoped.result);
    expect(scoped.text).toBe("You're already signed out of Brightspace on this computer; there was no saved session to remove.");
  });
});

describe("sign_out scope everywhere", () => {
  it("ends the saved session on Brightspace, signs out locally, keeps the password and authenticator key, and gives the Microsoft page", async () => {
    await seed();
    const before = storeState();
    const { text, isError, fields } = await signOut({ scope: "everywhere" }, deps());

    expect(isError).toBe(false);
    expect(requests).toEqual([
      { url: `${BASE_URL}/d2l/logout`, cookie: COOKIES },
      { url: `${BASE_URL}/d2l/home`, cookie: COOKIES },
    ]);
    for (const name of ["session.json", ...OTHER_FILES]) expect(await exists(name)).toBe(false);
    await expectStoreUnchanged(before);
    expect(fields).toEqual({
      scope: "everywhere",
      removedFiles: ["session.json", ...OTHER_FILES],
      brightspaceServerSignOut: "ended",
      microsoftSignOutUrl: MICROSOFT_URL,
    });
    expect(text).toContain("Signed out of Brightspace on this computer.");
    expect(text).toContain("Kept (if you set them up): your saved password, your settings, and your authenticator key.");
    expect(text).toContain("Ended this Brightspace session on your school's Brightspace server");
    expect(text).toContain(`open ${MICROSOFT_URL} and choose "Sign out everywhere"`);
    expect(text).toContain("If your school uses its own sign-in page instead");
    expect(text).not.toContain("This only clears this computer.");
  });

  it("still signs out locally when Brightspace can't be reached, and says it could not confirm", async () => {
    await seed();
    const before = storeState();
    const { text, isError, fields } = await signOut({ scope: "everywhere" }, deps({ fetchImpl: brightspace({ logoutFails: true }) }));

    expect(isError).toBe(false);
    for (const name of ["session.json", ...OTHER_FILES]) expect(await exists(name)).toBe(false);
    await expectStoreUnchanged(before);
    expect(fields).toMatchObject({
      brightspaceServerSignOut: "not_confirmed",
      brightspaceServerSignOutDetail: "the sign-out request to Brightspace failed (connect ECONNREFUSED)",
      microsoftSignOutUrl: MICROSOFT_URL,
    });
    expect(text).toContain("Could not confirm that Brightspace ended this session on your school's server");
    expect(text).not.toContain("Ended this Brightspace session");
  });

  it("does not call a session ended when Brightspace still accepts it afterwards", async () => {
    await seed();
    const { fields } = await signOut({ scope: "everywhere" }, deps({ fetchImpl: brightspace({ stillSignedIn: true }) }));
    expect(fields).toMatchObject({
      brightspaceServerSignOut: "not_confirmed",
      brightspaceServerSignOutDetail: "Brightspace still accepted the session after the sign-out request",
    });
  });

  it("still signs out locally when the saved session can't be read", async () => {
    await seed();
    const { fields } = await signOut({ scope: "everywhere" }, deps({ readSession: async () => { throw new Error("bad key"); } }));
    for (const name of ["session.json", ...OTHER_FILES]) expect(await exists(name)).toBe(false);
    expect(fields).toMatchObject({ brightspaceServerSignOut: "not_confirmed" });
    expect(requests).toEqual([]);
  });

  it("never sends the cookies to an address other than the configured school", async () => {
    await seed({ ...savedToken, tenantOrigin: "https://other.example" });
    const { fields } = await signOut({ scope: "everywhere" }, deps());
    expect(requests).toEqual([]);
    expect(fields).toMatchObject({ brightspaceServerSignOut: "not_confirmed" });
  });

  it("reports no_session and makes no request when nothing is saved", async () => {
    const before = storeState();
    const { text, fields } = await signOut({ scope: "everywhere" }, deps());
    expect(requests).toEqual([]);
    expect(fields).toMatchObject({ removedFiles: [], brightspaceServerSignOut: "no_session" });
    expect(text).toContain("There was no saved session to remove.");
    await expectStoreUnchanged(before);
  });

  it("changes nothing anywhere when a sign-in it can't cancel holds the lock", async () => {
    await seed();
    const before = storeState();
    const release = await acquireProcessLock(authLockPath(dir));
    try {
      const { text } = await signOut({ scope: "everywhere" }, deps());
      expect(text).toMatch(/^Not signed out: a sign-in that sign_out can't cancel is in progress/);
    } finally {
      await release();
    }
    expect(requests).toEqual([]);
    for (const name of ["session.json", ...OTHER_FILES]) expect(await exists(name)).toBe(true);
    await expectStoreUnchanged(before);
  });
});
