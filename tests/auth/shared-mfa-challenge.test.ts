import "./browser-challenge-fixture.js";
import { browserConfig, fakeBrowser, mocks } from "./browser-fixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BrowserAuth } from "../../src/auth/browser-auth.js";
import { acquireProcessLock } from "../../src/auth/auth-lock.js";

/**
 * Issue #199: several server processes can share one session store, and only
 * one of them can hold the sign-in lock. A sign-in that loses the race used to
 * answer "already in progress" with nothing the user could act on, while the
 * number to enter sat in another process's tool response. The lock owner now
 * publishes its challenge, and a contender hands it back with the error.
 */

let directory: string;

function newAuth(): BrowserAuth {
  return new BrowserAuth(browserConfig(directory), { onMfaChallenge: () => {} });
}

/** The owner waits for approval after reporting its progress. Null means a challenge without a number. */
async function ownerAtChallenge(number: string | null | undefined) {
  const auth = newAuth();
  let approve!: () => void;
  let challenged!: () => void;
  const approved = new Promise<void>((resolve) => { approve = resolve; });
  const atChallenge = new Promise<void>((resolve) => { challenged = resolve; });
  vi.spyOn(auth as any, "navigateAndLogin").mockImplementation(async () => {
    if (number === undefined) mocks.automatic?.();
    else mocks.announce?.(number);
    challenged();
    await approved;
    return true;
  });
  vi.spyOn(auth as any, "harvestSessionMaterial").mockResolvedValue({ cookieHeader: "d2lSessionVal=aaa", csrfToken: "xsrf-1" });
  const finished = auth.authenticate({ automatic: true });
  await atChallenge;
  return { approve, finished };
}

beforeEach(async () => {
  vi.resetAllMocks();
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "brightspace-shared-challenge-test-"));
  mocks.launch.mockResolvedValue(fakeBrowser().browser);
  mocks.load.mockResolvedValue(undefined);
  mocks.mint.mockResolvedValue({ ok: true, accessToken: "minted-jwt" });
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

describe("a sign-in that finds another sign-in holding the lock", () => {
  it("is told the number the lock owner is showing", async () => {
    const owner = await ownerAtChallenge("90");

    await vi.waitFor(() => expect(newAuth().authenticate({ automatic: true }))
      .rejects.toMatchObject({ code: "AUTH_IN_PROGRESS", challenge: { numberMatch: "90" } }));

    owner.approve();
    await owner.finished;
  });

  it("is told a challenge is pending when the owner's shows no number", async () => {
    const owner = await ownerAtChallenge(null);

    await vi.waitFor(async () => {
      const error = await newAuth().authenticate({ automatic: true }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "AUTH_IN_PROGRESS" });
      expect((error as { challenge?: unknown }).challenge).toEqual({});
    });

    owner.approve();
    await owner.finished;
  });

  it("is told the owner is answering its own code, so it asks nobody to approve anything", async () => {
    // An automatic verification-code sign-in has nothing on anyone's phone to
    // approve. Published through the same lock-directory file as a number
    // match, so a contender relays "still signing in" instead.
    const owner = await ownerAtChallenge(undefined);

    await vi.waitFor(() => expect(newAuth().authenticate({ automatic: true }))
      .rejects.toMatchObject({ code: "AUTH_IN_PROGRESS", challenge: { kind: "automatic" } }));

    owner.approve();
    await owner.finished;
  });

  it("is told no challenge while the owner has not reached MFA", async () => {
    const release = await acquireProcessLock(path.join(directory, ".auth.lock"));

    await expect(newAuth().authenticate({ automatic: true }))
      .rejects.toMatchObject({ code: "AUTH_IN_PROGRESS", challenge: undefined });

    await release();
  });
});

it("leaves no lock behind once a sign-in that published a challenge finishes", async () => {
  const owner = await ownerAtChallenge("90");
  await vi.waitFor(() => expect(newAuth().authenticate({ automatic: true }))
    .rejects.toMatchObject({ challenge: { numberMatch: "90" } }));

  owner.approve();
  await owner.finished;

  await expect(fs.access(path.join(directory, ".auth.lock"))).rejects.toMatchObject({ code: "ENOENT" });
});

