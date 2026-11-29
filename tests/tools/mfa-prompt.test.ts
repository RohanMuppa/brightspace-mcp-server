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
 * waiting. What matters: every way the prompt can end other than an approval
 * leaves the caller with exactly the answer it had before prompts existed.
 */

const pending = (numberMatch: string | undefined = "57", duplicate = false) =>
  new AuthProcessError("mfaPending", `Open Microsoft Authenticator and enter ${numberMatch} within 5 minutes, then try again.`, numberMatch, duplicate);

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

  it("never prompts when the sign-in succeeds the first time", async () => {
    const ask = vi.fn<ApprovalPrompt["ask"]>();
    await expect(signInWithApprovalPrompt(async () => true, promptOf(ask), fakeJoin().join)).resolves.toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it("answers the first error untouched when the client has no prompt or there is nothing to join", async () => {
    const first = pending();
    const run = vi.fn().mockRejectedValue(first);
    await expect(signInWithApprovalPrompt(run, undefined, fakeJoin().join)).rejects.toBe(first);
    await expect(signInWithApprovalPrompt(run, promptOf(async () => true), undefined)).rejects.toBe(first);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a different kind of failure", new AuthProcessError("timeout", "timed out")],
    ["a short answer to a sibling call", pending("57", true)],
    ["an error that is not an AuthProcessError", new Error("boom")],
  ])("does not prompt for %s", async (_name, error) => {
    const ask = vi.fn<ApprovalPrompt["ask"]>();
    const { join, calls } = fakeJoin();
    await expect(signInWithApprovalPrompt(vi.fn().mockRejectedValue(error), promptOf(ask), join)).rejects.toBe(error);
    expect(ask).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("runs the sign-in once, then prompts with the number and joins that sign-in instead of running it again", async () => {
    const first = pending("57");
    const { join, waiting, calls } = fakeJoin();
    const run = vi.fn().mockRejectedValue(first);
    const ask = vi.fn<ApprovalPrompt["ask"]>().mockResolvedValue(true);

    const result = signInWithApprovalPrompt(run, promptOf(ask), join);
    await settle();
    expect(ask).toHaveBeenCalledWith("57", expect.any(AbortSignal));
    expect(run).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].first).toBe(first);

    waiting.resolve(true);
    await expect(result).resolves.toBe(true);
  });

  it("succeeds without the prompt being touched when the user approves on the phone first, and withdraws the prompt", async () => {
    const { join, waiting } = fakeJoin();
    let signal: AbortSignal | undefined;
    const ask: ApprovalPrompt["ask"] = (_n, s) => { signal = s; return new Promise<boolean>(() => {}); };

    const result = signInWithApprovalPrompt(vi.fn().mockRejectedValue(pending()), promptOf(ask), join);
    await settle();
    expect(signal?.aborted).toBe(false);
    waiting.resolve(true);
    await expect(result).resolves.toBe(true);
    expect(signal?.aborted).toBe(true);
  });

  it("after an accept, answers the sign-in's own number-to-enter error if it is still not approved", async () => {
    const again = pending("57");
    const join: JoinSignIn = () => Promise.reject(again);
    await expect(signInWithApprovalPrompt(vi.fn().mockRejectedValue(pending("57")), promptOf(async () => true), join)).rejects.toBe(again);
  });

  it("after an accept, passes on a different failure from the sign-in", async () => {
    const failure = new AuthProcessError("failed", "wrong password");
    const join: JoinSignIn = () => Promise.reject(failure);
    await expect(signInWithApprovalPrompt(vi.fn().mockRejectedValue(pending()), promptOf(async () => true), join)).rejects.toBe(failure);
  });

  it.each([
    ["declined or cancelled", async () => false],
    ["failed with an error", async () => { throw new Error("client does not support it"); }],
    ["threw synchronously", () => { throw new Error("sync"); }],
  ])("falls back to the first answer, the one with the number, when the prompt is %s, and stops the joined wait", async (_name, ask) => {
    const first = pending("57");
    const { join, waiting, calls } = fakeJoin();

    await expect(signInWithApprovalPrompt(vi.fn().mockRejectedValue(first), promptOf(ask as ApprovalPrompt["ask"]), join)).rejects.toBe(first);
    expect(calls[0].signal.aborted).toBe(true);
    // The abandoned wait ending later must not surface anywhere.
    waiting.reject(new Error("late"));
    await settle();
  });

  it("falls back to the first answer at the deadline when the client never answers the prompt, and stops the joined wait", async () => {
    const first = pending("57");
    const { join, calls } = fakeJoin();
    let signal: AbortSignal | undefined;
    const ask: ApprovalPrompt["ask"] = (_n, s) => { signal = s; return new Promise<boolean>(() => {}); };

    let outcome: unknown = "pending";
    const result = signInWithApprovalPrompt(vi.fn().mockRejectedValue(first), promptOf(ask), join).catch((error) => { outcome = error; });
    await vi.advanceTimersByTimeAsync(PROMPT_BUDGET_MS - 1);
    expect(outcome).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(outcome).toBe(first);
    expect(signal?.aborted).toBe(true);
    expect(calls[0].signal.aborted).toBe(true);
  });

  it("falls back at the deadline after an accept when the sign-in never finishes", async () => {
    const first = pending("57");
    let outcome: unknown = "pending";
    const result = signInWithApprovalPrompt(vi.fn().mockRejectedValue(first), promptOf(async () => true), fakeJoin().join)
      .catch((error) => { outcome = error; });
    await vi.advanceTimersByTimeAsync(PROMPT_BUDGET_MS);
    await result;
    expect(outcome).toBe(first);
  });

  describe("one budget for the whole call, counted from when the call began", () => {
    it("never holds a call past the budget, however long the first sign-in attempt took", async () => {
      const { join, calls } = fakeJoin();
      const callStart = Date.now();
      // The first attempt took 30 seconds to reach the number.
      const run = vi.fn(async () => { await new Promise((r) => setTimeout(r, 30_000)); throw pending("57"); });

      let outcome: unknown = "pending";
      const result = signInWithApprovalPrompt(run, promptOf(() => new Promise<boolean>(() => {}), callStart), join)
        .catch((error) => { outcome = error; });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls[0].deadline).toBe(callStart + PROMPT_BUDGET_MS);

      await vi.advanceTimersByTimeAsync(PROMPT_BUDGET_MS - 30_000 - 1);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(outcome).toMatchObject({ kind: "mfaPending", numberMatch: "57" });
      expect(Date.now() - callStart).toBe(PROMPT_BUDGET_MS);
    });

    it("skips the prompt, answering with the number at once, when less than MIN_PROMPT_MS is left", async () => {
      const first = pending("57");
      const ask = vi.fn<ApprovalPrompt["ask"]>();
      const { join, calls } = fakeJoin();
      const callStart = Date.now();
      vi.setSystemTime(callStart + PROMPT_BUDGET_MS - MIN_PROMPT_MS + 1);

      await expect(signInWithApprovalPrompt(vi.fn().mockRejectedValue(first), promptOf(ask, callStart), join)).rejects.toBe(first);
      expect(ask).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    });

    it("still prompts with exactly MIN_PROMPT_MS left", async () => {
      const callStart = Date.now();
      vi.setSystemTime(callStart + PROMPT_BUDGET_MS - MIN_PROMPT_MS);
      const ask = vi.fn<ApprovalPrompt["ask"]>().mockResolvedValue(false);
      await signInWithApprovalPrompt(vi.fn().mockRejectedValue(pending()), promptOf(ask, callStart), fakeJoin().join).catch(() => {});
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
    expect(approvalMessage("57")).toBe("Open Microsoft Authenticator and enter 57, then accept this prompt to continue.");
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
