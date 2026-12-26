import { BASE_URL, HOME, challenge, makeMfaPage, type PollState } from "./mfa-page-fixture.js";
import { captureWarnings as captureLog } from "./log-fixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PurdueSSOFlow } from "../../src/auth/purdue-sso.js";
import { MfaApprovalError, UnsupportedAuthenticationError } from "../../src/auth/sso-flow.js";
import { AUTH_COMMAND } from "../../src/utils/commands.js";
import { BrowserAuthError } from "../../src/utils/errors.js";
import { setLogLevel } from "../../src/utils/logger.js";

/** The number-match line is only visible at DEBUG. */
function captureWarnings() {
  setLogLevel("DEBUG");
  return captureLog(true);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-08T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLogLevel("INFO");
});

describe("Purdue MFA loop ported from Brightspace Bar", () => {
  const handleMFA = (
    page: unknown,
    requestMfaCode?: () => Promise<string>,
    onMfaChallenge?: (number: string | null) => void,
  ): Promise<void> =>
    (new PurdueSSOFlow({ baseUrl: BASE_URL, requestMfaCode, onMfaChallenge }) as any).handleMFA(page);

  it("logs a number once per change and stops only at verified Brightspace home", async () => {
    const lines = captureWarnings();
    const { page } = makeMfaPage([challenge("42"), challenge("42"), challenge("73"), HOME]);
    await handleMFA(page);
    const numbers = lines.filter(line => line.includes("Number match:"));
    expect(numbers).toHaveLength(2);
    expect(numbers[0]).toContain("Number match: 42.");
    expect(numbers[1]).toContain("Number match: 73.");
    // The number reaches the caller through onMfaChallenge; the log carries it at DEBUG only.
    for (const line of numbers) expect(line).toContain("[DEBUG]");
  });

  it("reports onMfaChallenge for the first number, then again when Entra swaps in a different one", async () => {
    // Fix for the 2026-09-30 incident: a stale number in a tool response used
    // to survive for the rest of the login. onMfaChallenge must fire again
    // any time the number actually on screen changes, not just once per login.
    const onMfaChallenge = vi.fn();
    const { page } = makeMfaPage([challenge("42"), challenge("42"), challenge("73"), HOME]);
    await handleMFA(page, undefined, onMfaChallenge);
    expect(onMfaChallenge).toHaveBeenCalledTimes(2);
    expect(onMfaChallenge).toHaveBeenNthCalledWith(1, "42");
    expect(onMfaChallenge).toHaveBeenNthCalledWith(2, "73");
  });

  it("reports onMfaChallenge with null first, then once more when a number later appears", async () => {
    const onMfaChallenge = vi.fn();
    const { page } = makeMfaPage([{ challenge: true }, { challenge: true }, challenge("73"), HOME]);
    await handleMFA(page, undefined, onMfaChallenge);
    expect(onMfaChallenge).toHaveBeenCalledTimes(2);
    expect(onMfaChallenge).toHaveBeenNthCalledWith(1, null);
    expect(onMfaChallenge).toHaveBeenNthCalledWith(2, "73");
  });

  it("resends an expired number-match request and re-announces the new number", async () => {
    const onMfaChallenge = vi.fn();
    const { page, resendClick } = makeMfaPage([challenge("42"), { resend: true }, challenge("73"), HOME]);
    await handleMFA(page, undefined, onMfaChallenge);
    expect(resendClick).toHaveBeenCalledOnce();
    expect(onMfaChallenge).toHaveBeenCalledTimes(2);
    expect(onMfaChallenge).toHaveBeenNthCalledWith(1, "42");
    expect(onMfaChallenge).toHaveBeenNthCalledWith(2, "73");
  });

  describe("Microsoft holding back a new prompt", () => {
    // Seen live 2026-10-25: Entra refuses a new prompt (BeginAuth
    // UserAuthFailedDuplicateRequest) while an earlier one for the account is
    // open, and shows this list. A request made during the hold sends nothing;
    // the first after it ends sends one prompt.
    const flow = (options: Record<string, unknown> = {}) =>
      new PurdueSSOFlow({ baseUrl: BASE_URL, username: "pete", ...options }) as any;
    const heldList = { held: true, pushTile: true, account: "pete@purdue.edu" };
    /** Polls of the held list covering `seconds`, at the loop's 2-second poll. */
    const heldFor = (seconds: number, state: PollState = heldList) => Array.from({ length: seconds / 2 }, () => state);

    it("reports the hold once and does not ask again within the first minute", async () => {
      const onMfaHeld = vi.fn();
      const onMfaChallenge = vi.fn();
      const { page, pushClick, resendClick, otherMethodClick } = makeMfaPage([...heldFor(40), challenge("52"), HOME]);
      await flow({ onMfaHeld, onMfaChallenge }).handleMFA(page);
      expect(onMfaHeld).toHaveBeenCalledOnce();
      expect(onMfaChallenge).toHaveBeenCalledWith("52");
      expect(pushClick).not.toHaveBeenCalled();
      expect(resendClick).not.toHaveBeenCalled();
      expect(otherMethodClick).not.toHaveBeenCalled();
    });

    it("asks Microsoft again once a minute while held, then stops when the number appears", async () => {
      const onMfaChallenge = vi.fn();
      const { page, pushClick } = makeMfaPage([...heldFor(130), challenge("52"), HOME]);
      await flow({ onMfaChallenge }).handleMFA(page);
      expect(pushClick).toHaveBeenCalledTimes(2);
      expect(onMfaChallenge).toHaveBeenCalledWith("52");
    });

    it("never asks more than once a minute over a whole held login", async () => {
      const { page, pushClick } = makeMfaPage([heldList]);
      await expect(flow().handleMFA(page)).rejects.toBeInstanceOf(UnsupportedAuthenticationError);
      expect(pushClick.mock.calls.length).toBeGreaterThan(0);
      expect(pushClick.mock.calls.length).toBeLessThanOrEqual(5);
    });

    it("never asks when the page names another account, or none", async () => {
      for (const account of ["someone@else.edu", undefined]) {
        const { page, pushClick } = makeMfaPage([{ ...heldList, account }]);
        await expect(flow().handleMFA(page)).rejects.toBeInstanceOf(UnsupportedAuthenticationError);
        expect(pushClick).not.toHaveBeenCalled();
      }
    });

    it("does not report a hold off Microsoft's own sign-in host", async () => {
      const onMfaHeld = vi.fn();
      const { page, pushClick } = makeMfaPage([{ ...heldList, url: "https://login.microsoftonline.com.example.test/login" }]);
      await expect(flow({ onMfaHeld }).handleMFA(page)).rejects.toBeInstanceOf(UnsupportedAuthenticationError);
      expect(onMfaHeld).not.toHaveBeenCalled();
      expect(pushClick).not.toHaveBeenCalled();
    });
  });

  it("resends at most twice, then falls through to the existing timeout", async () => {
    captureWarnings();
    // The number never comes back, so the loop should give up resending
    // after MAX_RESENDS and let the ordinary 5-minute timeout take over
    // rather than clicking "Send another request" forever.
    const { page, resendClick } = makeMfaPage([challenge("42"), { resend: true }]);
    await expect(handleMFA(page)).rejects.toMatchObject({ numberMatch: "42" });
    expect(resendClick).toHaveBeenCalledTimes(2);
  });

  describe("resent number gets its own approval window", () => {
    // makeMfaPage advances the fake clock 2 s per poll, so poll N is at 2N s.
    const poll = (seconds: number) => seconds / 2;
    const repeat = (state: PollState, from: number, to: number): PollState[] =>
      Array.from({ length: to - from }, () => state);

    it("accepts an approval 2 minutes after a resend made at the 5-minute mark", async () => {
      // 02:38 number 57; Microsoft expires it at ~4:58; the resend shows 29;
      // the user approves 2 minutes later, past the old fixed 5-minute deadline.
      const lines = captureWarnings();
      const onMfaChallenge = vi.fn();
      const { page, resendClick } = makeMfaPage([
        ...repeat(challenge("57"), 0, poll(298)),
        { resend: true },
        ...repeat(challenge("29"), poll(300), poll(300 + 120)),
        HOME,
      ]);
      await handleMFA(page, undefined, onMfaChallenge);
      expect(resendClick).toHaveBeenCalledOnce();
      expect(onMfaChallenge).toHaveBeenNthCalledWith(1, "57");
      expect(onMfaChallenge).toHaveBeenNthCalledWith(2, "29");
      expect(lines.some(line => line.includes("Number match: 29."))).toBe(true);
      expect(lines.some(line => line.includes("own 5 minutes"))).toBe(true);
    });

    it("still times out at 5 minutes when no resend happens", async () => {
      captureWarnings();
      const start = Date.now();
      const { page, resendClick } = makeMfaPage([challenge("57")]);
      await expect(handleMFA(page)).rejects.toBeInstanceOf(MfaApprovalError);
      expect(resendClick).not.toHaveBeenCalled();
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(5 * 60_000);
      expect(elapsed).toBeLessThan(5 * 60_000 + 10_000);
    });

    it("ends at the bounded 15-minute total after MAX_RESENDS resends made at each deadline", async () => {
      captureWarnings();
      const start = Date.now();
      const { page, resendClick } = makeMfaPage([
        ...repeat(challenge("57"), 0, poll(298)),
        { resend: true },                       // t=298s, window now ends at 598s
        ...repeat(challenge("29"), poll(300), poll(596)),
        ...repeat({ resend: true }, poll(596), poll(596) + 1),  // t=596s, window now ends at 896s
        challenge("88"),
        { resend: true },                       // stays on screen: a third resend must not happen
      ]);
      await expect(handleMFA(page)).rejects.toMatchObject({ name: "MfaApprovalError" });
      expect(resendClick).toHaveBeenCalledTimes(2);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(14 * 60_000);
      expect(elapsed).toBeLessThanOrEqual(15 * 60_000);
    });

    it("says the timeout is measured from the last number, not 5 minutes in total", () => {
      const message = new MfaApprovalError().message;
      expect(message).toContain("within 5 minutes of the last number");
      expect(message).not.toContain("after 5 minutes");
    });
  });

  it("clicks Yes only on a proven stay-signed-in page", async () => {
    const { page, yes } = makeMfaPage([
      { kmsi: true, url: "https://login.microsoftonline.com/common/kmsi" },
      HOME,
    ]);
    await handleMFA(page);
    expect(yes).toHaveBeenCalledOnce();
  });

  it("clicks Continue on Microsoft's federated-domain trust prompt", async () => {
    // A federated domain (reached via whr=) makes Microsoft ask "Do you trust
    // <domain>?" only after the IdP has already succeeded. Leaving it unclicked
    // parks the browser on login.srf and the LMS is never reached.
    const { page, continueClick } = makeMfaPage([
      { trust: true, url: "https://login.microsoftonline.com/login.srf" },
      HOME,
    ]);
    await handleMFA(page);
    expect(continueClick).toHaveBeenCalledOnce();
  });

  it("does not click Continue when the trust prompt names a domain other than the configured school", async () => {
    // The trust dialog is an anti-login-CSRF control: it must never be
    // confirmed for a tenant/domain other than the one this login is
    // actually signing into (here, Purdue's own purdue.edu).
    captureWarnings();
    const { page, continueClick } = makeMfaPage([
      { trust: "not-purdue.example", url: "https://login.microsoftonline.com/login.srf" },
    ]);
    await expect(handleMFA(page)).rejects.toBeInstanceOf(UnsupportedAuthenticationError);
    expect(continueClick).not.toHaveBeenCalled();
  });

  it("submits an authenticator code without exposing it in logs", async () => {
    const requestMfaCode = vi.fn(async () => "123456");
    const { page, fill, yes } = makeMfaPage([{ code: true }, HOME]);
    await handleMFA(page, requestMfaCode);
    expect(requestMfaCode).toHaveBeenCalledOnce();
    expect(fill).toHaveBeenCalledWith("123456");
    expect(yes).toHaveBeenCalledOnce();
  });

  it("directs non-interactive authentication to the CLI when a code is required", async () => {
    const { page, poll } = makeMfaPage([{ code: true }]);
    // Must be the pinned command. An untagged npx invocation runs whatever old
    // global copy is on PATH, which is how a healthy server once sent someone
    // into a stale build that could not sign in at all.
    await expect(handleMFA(page)).rejects.toThrow(`Run \`${AUTH_COMMAND}\``);
    expect(poll()).toBe(0);
  });

  it("asks for a code once even if the field lingers while Microsoft validates", async () => {
    // Microsoft often leaves the OTC input on screen for a few seconds after
    // submit. The poll must not read that as "ask them again".
    const requestMfaCode = vi.fn(async () => "123456");
    const { page, fill } = makeMfaPage([{ code: true }, { code: true }, { code: true }, HOME]);
    await handleMFA(page, requestMfaCode);
    expect(requestMfaCode).toHaveBeenCalledOnce();
    expect(fill).toHaveBeenCalledOnce();
  });

  it("asks for a fresh code after Microsoft rejects one", async () => {
    const lines = captureWarnings();
    const requestMfaCode = vi.fn().mockResolvedValueOnce("111111").mockResolvedValueOnce("222222");
    const { page, fill } = makeMfaPage([{ code: true }, { code: true, codeError: true }, { code: true }, HOME]);
    await handleMFA(page, requestMfaCode);
    expect(fill.mock.calls).toEqual([["111111"], ["222222"]]);
    expect(lines.some((line) => line.includes("Microsoft rejected that code"))).toBe(true);
  });

  it("stops after three rejected codes instead of waiting out the MFA timeout", async () => {
    const requestMfaCode = vi.fn(async () => "123456");
    const { page, poll } = makeMfaPage([{ code: true }, { code: true, codeError: true }]);
    const failure = handleMFA(page, requestMfaCode);
    await expect(failure).rejects.toBeInstanceOf(BrowserAuthError);
    await expect(failure).rejects.toThrow("Microsoft rejected 3 authenticator codes");
    await expect(failure).rejects.not.toBeInstanceOf(MfaApprovalError);
    expect(requestMfaCode).toHaveBeenCalledTimes(3);
    // One extra settle poll follows each of the two resubmissions (see the
    // lingering-span test below), so three rejections take five polls, not three.
    expect(poll()).toBe(5);
  });

  it("does not let a lingering rejection span immediately trigger a third prompt", async () => {
    // The error span from attempt 1's rejection can still be in the DOM on the
    // very next poll after attempt 2 is resubmitted - Entra hasn't re-rendered
    // yet. That stale span must not be read as attempt 2 also being rejected.
    const lines = captureWarnings();
    const requestMfaCode = vi.fn().mockResolvedValueOnce("111111").mockResolvedValueOnce("222222").mockResolvedValueOnce("333333");
    const { page, fill } = makeMfaPage([
      { code: true },
      { code: true, codeError: true },
      { code: true, codeError: true }, // stale span from attempt 1's rejection, still showing
      { code: true }, // Entra has caught up: attempt 2 is pending, no error
      HOME,
    ]);
    await handleMFA(page, requestMfaCode);
    expect(fill.mock.calls).toEqual([["111111"], ["222222"]]);
    expect(requestMfaCode).toHaveBeenCalledTimes(2);
    expect(lines.filter((line) => line.includes("Microsoft rejected that code"))).toHaveLength(1);
  });

  it("submits a visible code form instead of switching to another verification method", async () => {
    const requestMfaCode = vi.fn(async () => "123456");
    const { page, fill, otherMethodClick } = makeMfaPage([{ code: true, otherMethod: true }, HOME]);
    await handleMFA(page, requestMfaCode);
    expect(fill).toHaveBeenCalledWith("123456");
    expect(otherMethodClick).not.toHaveBeenCalled();
  });

  it("completes a verified Brightspace home without announcing stale challenge controls", async () => {
    const lines = captureWarnings();
    const onMfaChallenge = vi.fn();
    const { page } = makeMfaPage([{ ...HOME, number: "42", challenge: true }]);
    await handleMFA(page, undefined, onMfaChallenge);
    expect({ warnings: lines, onMfaChallenge: onMfaChallenge.mock.calls }).toEqual({ warnings: [], onMfaChallenge: [] });
  });

  it("does not ask for a code when a verified Brightspace home still shows a stale code field", async () => {
    const requestMfaCode = vi.fn(async () => "123456");
    const { page } = makeMfaPage([{ ...HOME, code: true }]);
    await handleMFA(page, requestMfaCode);
    expect(requestMfaCode).not.toHaveBeenCalled();
  });

  it("leaves code entry to the user when the browser is visible", async () => {
    const { page, fill } = makeMfaPage([{ code: true }, HOME]);
    await (new PurdueSSOFlow({ baseUrl: BASE_URL, headless: false }) as any).handleMFA(page);
    expect(fill).not.toHaveBeenCalled();
  });

  it("rejects the login shell even when it has a cookie and D2L.LP", async () => {
    const { page, poll } = makeMfaPage([{ url: `${BASE_URL}/d2l/login`, cookie: true, d2l: true }, HOME]);
    await handleMFA(page);
    expect(poll()).toBe(1);
  });

  it("classifies an observed challenge timeout as failed MFA", async () => {
    captureWarnings();
    const { page } = makeMfaPage([challenge("18")]);
    await expect(handleMFA(page)).rejects.toBeInstanceOf(MfaApprovalError);
  });

  it("carries the last announced number-match digits on a timed-out challenge", async () => {
    captureWarnings();
    const { page } = makeMfaPage([challenge("18"), challenge("73")]);
    await expect(handleMFA(page)).rejects.toMatchObject({ numberMatch: "73" });
  });

  it("classifies a timeout with no challenge as unsupported instead of failed MFA", async () => {
    const { page } = makeMfaPage([{}]);
    await expect(handleMFA(page)).rejects.toBeInstanceOf(UnsupportedAuthenticationError);
  });

  it("treats a bare verification-code page as a post-credential challenge instead of re-entering credentials", async () => {
    // Entra can land directly on its verification-code form (no number-match
    // digits, no #idDiv_SAOTCAS_Title/#idDiv_SAOTCC_Title heading) when
    // resuming a restored session. hasPostCredentialChallenge used to miss
    // this, so login() concluded no challenge was present and re-ran
    // enterCredentials against a page with no username/password field.
    const requestMfaCode = vi.fn(async () => "123456");
    const { page, fill } = makeMfaPage([{ code: true }, HOME]);
    const flow = new PurdueSSOFlow({
      baseUrl: BASE_URL,
      username: "student@purdue.edu",
      password: "dummy-password",
      requestMfaCode,
    });
    const enterCredentialsSpy = vi.spyOn(flow as any, "enterCredentials");

    await expect(flow.login(page as never)).resolves.toBe(true);

    expect(enterCredentialsSpy).not.toHaveBeenCalled();
    expect(fill).toHaveBeenCalledWith("123456");
  });
});

describe("Purdue MFA loop with passwordless sign-in", () => {
  const passwordlessFlow = (onMfaChallenge?: (number: string | null) => void) => new PurdueSSOFlow({
    baseUrl: BASE_URL,
    username: "student@purdue.edu",
    passwordless: true,
    onMfaChallenge,
  });

  it("waits on Microsoft's approval view without entering credentials", async () => {
    const { page, yes } = makeMfaPage([{ approval: "57" }, HOME]);
    const flow = passwordlessFlow();
    const enterCredentialsSpy = vi.spyOn(flow as any, "enterCredentials");

    await expect(flow.login(page as never)).resolves.toBe(true);

    expect(enterCredentialsSpy).not.toHaveBeenCalled();
    expect(yes).not.toHaveBeenCalled();
  });

  it("announces the approval view's number to the caller", async () => {
    const onMfaChallenge = vi.fn();
    const { page } = makeMfaPage([{ approval: "57" }, HOME]);

    await passwordlessFlow(onMfaChallenge).login(page as never);

    expect(onMfaChallenge).toHaveBeenCalledWith("57");
  });

  it("fails at once, naming the setting, when Microsoft switches to a password page", async () => {
    const { page } = makeMfaPage([{ approval: "57" }, { password: true }]);

    await expect(passwordlessFlow().login(page as never)).rejects.toThrow("D2L_PASSWORDLESS");
  });
});

