import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import {
  APPROVAL_SCHEMA,
  MIN_PROMPT_MS,
  PROMPT_BUDGET_MS,
  approvalMessage,
  parseElicitationHeader,
  signInWithApprovalPrompt,
  supportsFormElicitation,
  type ApprovalPrompt,
  type JoinSignIn,
} from "../../src/tools/mfa-prompt.js";

/**
 * The runner and the prompt are fakes; no browser, no client, no real
 * waiting. What matters: the call that first carries a number is never held
 * on a prompt, and every way a retry's prompt can end other than an approval
 * leaves the caller with the number, as a retry with no prompt gets it.
 */

const pending = (numberMatch: string | undefined = "57", duplicate = false) =>
  new AuthProcessError("mfaPending", `Open Microsoft Authenticator or Duo Mobile and enter ${numberMatch} within 5 minutes, then try again.`, numberMatch, duplicate);

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Lets promise callbacks run; timers are fake, so this never waits in real time. */
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

/** A prompt whose `ask` the test controls; `startedAt` is now unless given. */
const promptOf = (ask: ApprovalPrompt["ask"], startedAt = Date.now()): ApprovalPrompt => ({ startedAt, ask });

describe("signInWithApprovalPrompt", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A join the test settles by hand; records the deadline and signal it was given. */
  function fakeJoin() {
    const waiting = deferred<boolean>();
    const calls: Array<{ first: AuthProcessError; deadline: number; signal: AbortSignal }> = [];
    const join: JoinSignIn = (first, { deadline, signal }) => { calls.push({ first, deadline, signal }); return waiting.promise; };
    return { join, waiting, calls };
  }

  /** A sign-in a retry must never run: it joins the one already running. */
  const neverRun = () => vi.fn<() => Promise<boolean>>().mockRejectedValue(new Error("ran a second sign-in"));

  /** The retry of a call that was told `first`. */
  const retry = (prompt: ApprovalPrompt, join: JoinSignIn, first = pending("57"), run = neverRun()) =>
    signInWithApprovalPrompt(run, prompt, join, () => first);

  describe("the call that first carries the number", () => {
    it("answers with the number at once and never prompts, though the client could show one", async () => {
      // T3 Code, 2026-11-30: a call held on the prompt kept its parallel batch,
      // and the number, out of the chat for about 50 seconds.
      const first = pending("57");
      const ask = vi.fn<ApprovalPrompt["ask"]>();
      const { join, calls } = fakeJoin();
      await expect(signInWithApprovalPrompt(vi.fn().mockRejectedValue(first), promptOf(ask), join, () => undefined)).rejects.toBe(first);
      expect(ask).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    });

    it("never prompts when the sign-in succeeds", async () => {
      const ask = vi.fn<ApprovalPrompt["ask"]>();
      await expect(signInWithApprovalPrompt(async () => true, promptOf(ask), fakeJoin().join, () => undefined)).resolves.toBe(true);
      expect(ask).not.toHaveBeenCalled();
    });

    it("runs the sign-in as before when the client has no prompt, there is nothing to join, or nothing was told", async () => {
      const first = pending();
      const run = vi.fn().mockRejectedValue(first);
      await expect(signInWithApprovalPrompt(run, undefined, fakeJoin().join, () => first)).rejects.toBe(first);
      await expect(signInWithApprovalPrompt(run, promptOf(async () => true), undefined, () => first)).rejects.toBe(first);
      await expect(signInWithApprovalPrompt(run, promptOf(async () => true), fakeJoin().join)).rejects.toBe(first);
      expect(run).toHaveBeenCalledTimes(3);
    });
  });

  describe("a retry, made after the number was told", () => {
    it("prompts at once with the number and joins the sign-in already running instead of starting one", async () => {
      const first = pending("57");
      const { join, waiting, calls } = fakeJoin();
      const run = neverRun();
      const ask = vi.fn<ApprovalPrompt["ask"]>().mockResolvedValue(true);

      const result = retry(promptOf(ask), join, first, run);
      await settle();
      expect(ask).toHaveBeenCalledWith("57", expect.any(AbortSignal));
      expect(run).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0].first).toBe(first);

      waiting.resolve(true);
      await expect(result).resolves.toBe(true);
    });

    it("succeeds without the prompt being touched when the user approves on the phone first, and withdraws the prompt", async () => {
      const { join, waiting } = fakeJoin();
      let signal: AbortSignal | undefined;
      const ask: ApprovalPrompt["ask"] = (_n, s) => { signal = s; return new Promise<boolean>(() => {}); };

      const result = retry(promptOf(ask), join);
      await settle();
      expect(signal?.aborted).toBe(false);
      waiting.resolve(true);
      await expect(result).resolves.toBe(true);
      expect(signal?.aborted).toBe(true);
    });

    it("after an accept, answers the sign-in's own number-to-enter error if it is still not approved", async () => {
      const again = pending("57");
      const join: JoinSignIn = () => Promise.reject(again);
      await expect(retry(promptOf(async () => true), join)).rejects.toBe(again);
    });

    it("after an accept, passes on a different failure from the sign-in", async () => {
      const failure = new AuthProcessError("failed", "wrong password");
      const join: JoinSignIn = () => Promise.reject(failure);
      await expect(retry(promptOf(async () => true), join)).rejects.toBe(failure);
    });

    it.each([
      ["declined or cancelled", async () => false],
      ["failed with an error", async () => { throw new Error("client does not support it"); }],
      ["threw synchronously", () => { throw new Error("sync"); }],
    ])("answers with the number when the prompt is %s, and stops the joined wait", async (_name, ask) => {
      const first = pending("57");
      const { join, waiting, calls } = fakeJoin();

      await expect(retry(promptOf(ask as ApprovalPrompt["ask"]), join, first)).rejects.toBe(first);
      expect(calls[0].signal.aborted).toBe(true);
      // The abandoned wait ending later must not surface anywhere.
      waiting.reject(new Error("late"));
      await settle();
    });

    it("answers with the number at the deadline when the client never answers the prompt, and stops the joined wait", async () => {
      const first = pending("57");
      const { join, calls } = fakeJoin();
      let signal: AbortSignal | undefined;
      const ask: ApprovalPrompt["ask"] = (_n, s) => { signal = s; return new Promise<boolean>(() => {}); };

      let outcome: unknown = "pending";
      const result = retry(promptOf(ask), join, first).catch((error) => { outcome = error; });
      await vi.advanceTimersByTimeAsync(PROMPT_BUDGET_MS - 1);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(outcome).toBe(first);
      expect(signal?.aborted).toBe(true);
      expect(calls[0].signal.aborted).toBe(true);
    });

    it("answers with the number at the deadline after an accept when the sign-in never finishes", async () => {
      const first = pending("57");
      let outcome: unknown = "pending";
      const result = retry(promptOf(async () => true), fakeJoin().join, first).catch((error) => { outcome = error; });
      await vi.advanceTimersByTimeAsync(PROMPT_BUDGET_MS);
      await result;
      expect(outcome).toBe(first);
    });
  });

  describe("one budget for the whole call, counted from when the call began", () => {
    it("never holds a call past the budget, however long the call took to reach the sign-in", async () => {
      const { join, calls } = fakeJoin();
      const callStart = Date.now();
      vi.setSystemTime(callStart + 30_000);

      let outcome: unknown = "pending";
      const result = retry(promptOf(() => new Promise<boolean>(() => {}), callStart), join).catch((error) => { outcome = error; });
      await settle();
      expect(calls[0].deadline).toBe(callStart + PROMPT_BUDGET_MS);

      await vi.advanceTimersByTimeAsync(PROMPT_BUDGET_MS - 30_000 - 1);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(outcome).toMatchObject({ kind: "mfaPending", numberMatch: "57" });
      expect(Date.now() - callStart).toBe(PROMPT_BUDGET_MS);
    });

    it("skips the prompt and waits as a plain retry when less than MIN_PROMPT_MS is left", async () => {
      const ask = vi.fn<ApprovalPrompt["ask"]>();
      const { join, calls } = fakeJoin();
      const callStart = Date.now();
      vi.setSystemTime(callStart + PROMPT_BUDGET_MS - MIN_PROMPT_MS + 1);
      const run = vi.fn().mockResolvedValue(true);

      await expect(retry(promptOf(ask, callStart), join, pending("57"), run)).resolves.toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
      expect(ask).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    });

    it("still prompts with exactly MIN_PROMPT_MS left", async () => {
      const callStart = Date.now();
      vi.setSystemTime(callStart + PROMPT_BUDGET_MS - MIN_PROMPT_MS);
      const ask = vi.fn<ApprovalPrompt["ask"]>().mockResolvedValue(false);
      await retry(promptOf(ask, callStart), fakeJoin().join).catch(() => {});
      expect(ask).toHaveBeenCalled();
    });
  });
});

describe("the approval prompt's content", () => {
  it("asks for nothing: the form has no fields", () => {
    expect(APPROVAL_SCHEMA).toEqual({ type: "object", properties: {} });
  });

  it.each(["57", undefined])("never asks for a credential in its text (number %s)", (number) => {
    const text = approvalMessage(number);
    expect(text).not.toMatch(/password|passcode|secret|token|code|key|totp/i);
  });

  it("names the number to enter, or tells the user to approve on the phone", () => {
    expect(approvalMessage("57")).toBe("Open Microsoft Authenticator or Duo Mobile and enter 57, then accept this prompt to continue.");
    expect(approvalMessage(undefined)).toBe("Approve the sign-in request on your phone (Microsoft Authenticator or Duo), then accept this prompt to continue.");
  });
});

describe("supportsFormElicitation", () => {
  it.each([
    ["no capabilities", undefined, false],
    ["no elicitation", {}, false],
    ["an empty elicitation (form mode)", { elicitation: {} }, true],
    ["form", { elicitation: { form: {} } }, true],
    ["form and url", { elicitation: { form: {}, url: {} } }, true],
    ["url only", { elicitation: { url: {} } }, false],
  ])("%s", (_name, capabilities, expected) => {
    expect(supportsFormElicitation(capabilities as never)).toBe(expected);
  });
});

describe("parseElicitationHeader", () => {
  it.each([
    ['{"form":{}}', { elicitation: { form: {} } }],
    ['{"url":{}}', { elicitation: { url: {} } }],
    ['{"form":{},"url":{}}', { elicitation: { form: {}, url: {} } }],
    ["{}", { elicitation: {} }],
    ['{"form":{"anything":"dropped"},"extra":1}', { elicitation: { form: {} } }],
  ])("reads %s", (header, expected) => {
    expect(parseElicitationHeader(header)).toEqual(expected);
  });

  it.each([undefined, "", "not json", "null", "[]", '"x"', ["a", "b"], "{".repeat(300)])("ignores %j", (header) => {
    expect(parseElicitationHeader(header as never)).toBeUndefined();
  });
});
