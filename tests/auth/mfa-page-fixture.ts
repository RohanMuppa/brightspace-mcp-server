import { vi } from "vitest";

export const BASE_URL = "https://purdue.brightspace.com";
export const HOME = { url: `${BASE_URL}/d2l/home`, cookie: true, d2l: true };
export const challenge = (number: string) => ({ number, challenge: true });
const ACCOUNT_SELECTORS = ["#displayName", "#signInName", "#userDisplayName"];
const SIGN_SELECTOR = "#idRichContext_DisplaySign";

export interface PollState {
  /** The exact "Use a verification code" option, distinct from the alternate-method list. */
  codeMethod?: boolean;
  number?: string;
  code?: boolean;
  /** Entra's "You didn't enter the expected verification code" under the field. */
  codeError?: boolean;
  challenge?: boolean;
  kmsi?: boolean;
  /**
   * Microsoft's federated-domain "Do you trust <domain>?" interstitial.
   * `true` names the domain the login is actually signing into (purdue.edu,
   * matching BASE_URL below); a string names a different domain, to model
   * the browser being steered to someone else's confirmation.
   */
  trust?: boolean | string;
  url?: string;
  cookie?: boolean;
  d2l?: boolean;
  /**
   * Entra's number-match timeout/denied view offering "Send another
   * request" (`#idA_SAASTO_Resend` in purdue-sso.ts). A state with `number`
   * absent and `resend: true` models the number having expired or been
   * denied while the resend control is on screen.
   */
  resend?: boolean;
  /** Entra's "Sign in another way" link, which switches verification methods. */
  otherMethod?: boolean;
  /**
   * Microsoft's passwordless phone sign-in view ("Approve sign in request"):
   * its number in #idRemoteNGC_DisplaySign and the "Use your password
   * instead" link. Distinct from `number`, the second-factor page's digits.
   */
  approval?: string;
  /** A stable password field with no username field, i.e. Microsoft's password page. */
  password?: boolean;
  /**
   * Entra's "Verify your identity" list headed "Sorry, we're having trouble
   * verifying your account": its refusal to send a new prompt while an earlier
   * one for the account is still open.
   */
  held?: boolean;
  /** The held list's Authenticator option, by Entra's data-value. */
  pushTile?: boolean;
  /** The account Microsoft names on its page (#displayName). */
  account?: string;
}

const RESEND_ID_SELECTOR = "#idA_SAASTO_Resend";
const APPROVAL_SIGN_SELECTOR = "#idRemoteNGC_DisplaySign";
const PASSWORD_SWITCH = "#idA_PWD_SwitchToPassword";
const PUSH_TILE = '[data-value="PhoneAppNotification"]';

/** A sequence of page states driven by the same two-second poll as production. */
export function makeMfaPage(states: PollState[], layout: "bare" | "enrollment" = "bare") {
  const enrolled = layout === "enrollment";
  const methodClick = vi.fn(async () => {});
  const fills: { value: string; at: number }[] = [];
  const waits: number[] = [];
  let poll = 0;
  const yes = vi.fn(async () => {});
  const fill = vi.fn(async (value: string) => { fills.push({ value, at: Date.now() }); });
  const press = vi.fn(async () => {});
  const continueClick = vi.fn(async () => {});
  const resendClick = vi.fn(async () => {});
  const otherMethodClick = vi.fn(async () => {});
  const pushClick = vi.fn(async () => {});
  const current = () => states[Math.min(poll, states.length - 1)] ?? {};
  const locatorTarget = (selector: string) => ({
    isVisible: async () => {
      if (selector === SIGN_SELECTOR) return current().number !== undefined;
      if (selector === "#idTxtBx_SAOTCC_OTC" || selector === 'input[name="otc"]') return Boolean(current().code);
      if (selector === "#idSubmit_SAOTCC_Continue") return Boolean(current().code);
      if (selector === "#idSpan_SAOTCC_Error_OTC") return Boolean(current().codeError);
      // The bare code form lacks a heading. The post-credential regression needs
      // this state to stay independent from the form that includes the title.
      if (selector === "#idDiv_SAOTCAS_Title" || selector === "#idDiv_SAOTCC_Title") {
        return Boolean(current().challenge || (enrolled && current().code));
      }
      if (selector === "#KmsiCheckboxField") return Boolean(current().kmsi);
      if (selector === "#idSIButton9") return Boolean(current().kmsi || (enrolled && current().password));
      if (selector === RESEND_ID_SELECTOR) return Boolean(current().resend);
      if (selector === APPROVAL_SIGN_SELECTOR || selector === PASSWORD_SWITCH) return current().approval !== undefined;
      if (selector === "input[type=password]" || selector === "input[name=passwd]") return Boolean(current().password);
      if (selector === PUSH_TILE) return Boolean(current().pushTile);
      return false;
    },
    // Only #displayName exists. The other account layouts exercise the absent-label guard.
    count: async () => (selector === "#displayName" && current().account ? 1 : 0),
    textContent: async () => {
      // An absent optional account label would block for 30 seconds per poll.
      if (enrolled && ACCOUNT_SELECTORS.includes(selector) && !(selector === "#displayName" && current().account)) {
        throw new Error("Optional account labels must not be awaited when absent");
      }
      if (selector === SIGN_SELECTOR) return current().number ?? null;
      if (selector === APPROVAL_SIGN_SELECTOR) return current().approval ?? null;
      return selector === "#displayName" ? current().account ?? null : null;
    },
    click: selector === RESEND_ID_SELECTOR ? resendClick : selector === PUSH_TILE ? pushClick : yes,
    fill,
    press,
  });
  const page = {
    url: vi.fn(() => current().url ?? "https://login.microsoftonline.com/common/SAS/BeginAuth"),
    locator: vi.fn((selector: string) => ({ first: () => locatorTarget(selector) })),
    // Pattern-aware: the loop asks this for "Stay signed in?" and for the
    // federated-domain trust heading, and each belongs to a different state.
    getByText: vi.fn((pattern: RegExp) => ({ first: () => ({
      isVisible: async () => {
        const source = String(pattern);
        if (/stay signed in/i.test(source)) return Boolean(current().kmsi);
        if (/use a verification code/i.test(source)) return Boolean(current().codeMethod);
        if (/do you trust/i.test(source)) return Boolean(current().trust);
        if (/sign in another way/i.test(source)) return Boolean(current().otherMethod);
        return /having trouble verifying your account/i.test(source) && Boolean(current().held);
      },
      textContent: async () => {
        const trust = current().trust;
        if (!trust) return null;
        const domain = trust === true ? "purdue.edu" : trust;
        return `Do you trust ${domain}?\nWorking anonymously? Continue only if you trust it.`;
      },
      click: enrolled
        ? (/verification code|sign in another way/i.test(String(pattern)) ? methodClick : continueClick)
        : otherMethodClick,
    }) })),
    // Only the controls the MFA loop legitimately looks for are reported
    // visible, so an unmodelled button is never clicked by accident.
    getByRole: vi.fn((role: string, query?: { name?: RegExp }) => ({ first: () => ({
      isVisible: async () =>
        role === "button" && query?.name?.test("Continue") ? Boolean(current().trust) : false,
      click: continueClick,
    }) })),
    context: vi.fn(() => ({
      cookies: vi.fn(async () => current().cookie ? [{ name: "d2lSessionVal", value: "live" }] : []),
    })),
    evaluate: vi.fn(async () => Boolean(current().d2l)),
    waitForTimeout: vi.fn(async (milliseconds: number) => {
      waits.push(milliseconds);
      poll += 1;
      vi.advanceTimersByTime(milliseconds);
    }),
  };
  return { page, yes, fill, press, continueClick, resendClick, otherMethodClick, pushClick, fills, waits, methodClick, poll: () => poll };
}

