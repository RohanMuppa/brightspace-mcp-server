/** Utrecht University login via Solis-ID (NetIQ) and its authenticator-code page. Licensed under MIT; see LICENSE. */

import type { ElementHandle, Page } from "playwright";
import { BrowserAuthError } from "../utils/errors.js";
import { log } from "../utils/logger.js";
import { AUTH_COMMAND, SETUP_COMMAND } from "../utils/commands.js";
import { MfaApprovalError, UnsupportedAuthenticationError } from "./sso-flow.js";
import type { OnMfaChallenge, RequestMfaCode } from "./sso-flow.js";
import { generateTotp, secondsUntilFreshCode } from "./totp.js";

/**
 * uu.brightspace.com federates through SURFconext straight to Utrecht's own
 * NetIQ identity provider, not to Microsoft Entra, so the default flow finds
 * no Microsoft controls and stops at the password step:
 *
 *   /d2l/home → engine.surfconext.nl → login.uu.nl/nidp/saml2/sso
 *     (Solis-ID form: #Ecom_User_ID, #Ecom_Password, #loginButton2)
 *     → mfa.uu.nl/osp/a/TOP/auth/oauth2/auth
 *     (authenticator code: #nffc, then #loginButton2 "Next")
 *     → back through SURFconext → /d2l/home
 *
 * Both submit controls are type="button" with a click handler, so the form is
 * sent by clicking them, never by a native submit. Selectors recorded from
 * the live pages on 2026-12-03.
 *
 * UU allows one second factor per account. With an authenticator app as that
 * factor, the code is generated from the saved enrollment (setup's option 3)
 * so automatic sign-in needs nobody; without one it comes from the terminal
 * prompt, or from the person at a visible window.
 */

const UU_BRIGHTSPACE_ORIGIN = "https://uu.brightspace.com";
const UU_IDP_ORIGINS = {
  credentials: "https://login.uu.nl",
  code: "https://mfa.uu.nl",
} as const;
type UtrechtStep = keyof typeof UU_IDP_ORIGINS;

const SELECTORS = {
  username: "input#Ecom_User_ID",
  password: "input#Ecom_Password",
  code: "input#nffc, input[autocomplete='one-time-code']",
  /** The same id on both pages: "Continue" on Solis-ID, "Next" on the code page. */
  submit: "#loginButton2",
} as const;

const POLL_MS = 500;
const CHALLENGE_TIMEOUT_MS = 60_000;
const MFA_TIMEOUT_MS = 5 * 60 * 1000;
/** NetIQ posts and navigates after the click; reading the page sooner sees the old one. */
const AFTER_SUBMIT_MS = 3_000;
const MAX_CODE_ATTEMPTS = 3;

interface UtrechtSSOConfig {
  username?: string;
  password?: string;
  totpUri?: string;
  baseUrl?: string;
  headless?: boolean;
  requestMfaCode?: RequestMfaCode;
  onMfaChallenge?: OnMfaChallenge;
}

/** True for Utrecht University's Brightspace tenant. */
export function isUtrechtBrightspace(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return parsed.protocol === "https:" && parsed.origin === UU_BRIGHTSPACE_ORIGIN;
  } catch {
    return false;
  }
}

export function isUtrechtIdp(url: string, step: UtrechtStep): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.origin === UU_IDP_ORIGINS[step];
  } catch {
    return false;
  }
}

export class UtrechtSSOFlow {
  private readonly config: UtrechtSSOConfig;
  /** The last generated code, so a rejected one is never sent twice. */
  private lastCode: string | null = null;

  constructor(config: UtrechtSSOConfig) {
    this.config = config;
  }

  hasCredentials(): boolean {
    return Boolean(this.config.username && this.config.password);
  }

  async login(page: Page): Promise<boolean> {
    try {
      log("INFO", "Starting Utrecht University sign-in flow (Solis-ID)");
      await this.completeLogin(page);
      return true;
    } catch (error) {
      if (error instanceof BrowserAuthError) throw error;
      throw new UnsupportedAuthenticationError(
        "Solis-ID could not complete automatic sign-in. Check saved credentials and your authenticator settings.",
        error as Error,
      );
    }
  }

  private canAnswerCode(): boolean {
    return Boolean(this.config.totpUri || this.config.requestMfaCode);
  }

  /** Answer whichever Solis-ID step is on screen until Brightspace home loads. */
  private async completeLogin(page: Page): Promise<void> {
    let deadline = Date.now() + (this.config.headless === false ? MFA_TIMEOUT_MS : CHALLENGE_TIMEOUT_MS);
    let credentialsSubmitted = false;
    let challenged = false;
    let codesSubmitted = 0;
    let announced = false;

    while (Date.now() < deadline) {
      if (await this.isAuthenticated(page)) {
        log("INFO", "Login successful - verified Brightspace home");
        return;
      }

      if (isUtrechtIdp(page.url(), "credentials") && await this.isVisible(page, SELECTORS.password)) {
        if (credentialsSubmitted) {
          // NetIQ shows the password form again after a rejected password.
          throw new BrowserAuthError(
            `Solis-ID rejected the saved username or password. Run \`${SETUP_COMMAND}\` to update your password.`,
            "credentials",
          );
        }
        // A headless run with no way to answer the code can never finish,
        // so stop before the password is sent at all.
        if (this.config.headless !== false && !this.canAnswerCode()) throw this.codePromptUnavailable();
        credentialsSubmitted = true;
        await this.enterCredentials(page);
        await page.waitForTimeout(AFTER_SUBMIT_MS).catch(() => {});
        continue;
      }

      if (isUtrechtIdp(page.url(), "code") && await this.isEditable(page, SELECTORS.code)) {
        if (!challenged) {
          challenged = true;
          deadline = Date.now() + MFA_TIMEOUT_MS;
        }
        if (this.canAnswerCode()) {
          // The code page back again after a code was sent is a rejection.
          if (codesSubmitted >= MAX_CODE_ATTEMPTS) {
            throw new MfaApprovalError(new Error("Solis-ID rejected the authenticator code."));
          }
          if (codesSubmitted > 0) log("WARN", "Solis-ID asked for the code again; retrying with a new code");
          codesSubmitted++;
          await this.submitCode(page);
          await page.waitForTimeout(AFTER_SUBMIT_MS).catch(() => {});
          continue;
        }
        if (this.config.headless !== false) throw this.codePromptUnavailable();
        if (!announced) {
          announced = true;
          log("WARN", "Enter your authenticator code in the Solis-ID browser window. Waiting up to 5 minutes.");
          this.config.onMfaChallenge?.(null);
        }
      }

      await page.waitForTimeout(POLL_MS);
    }

    if (challenged) throw new MfaApprovalError();
    throw new UnsupportedAuthenticationError(
      `Solis-ID did not reach the authenticator-code page or Brightspace. Run \`${AUTH_COMMAND}\` in a terminal, or set D2L_HEADLESS=false and finish sign-in in the browser.`,
    );
  }

  private async enterCredentials(page: Page): Promise<void> {
    if (!this.config.username) throw new BrowserAuthError("Username is required for SSO login", "credentials");
    if (!this.config.password) throw new BrowserAuthError("Password is required for SSO login", "credentials");
    await page.waitForLoadState("load").catch(() => {});
    const username = await this.stepControl(page, "credentials", SELECTORS.username);
    const password = await this.stepControl(page, "credentials", SELECTORS.password);
    const submit = await this.stepControl(page, "credentials", SELECTORS.submit);
    log("INFO", "Entering Solis-ID credentials");
    await username.fill(this.config.username);
    await password.fill(this.config.password);
    await submit.click().catch(() => {});
  }

  private async nextCode(): Promise<string> {
    if (this.config.totpUri) {
      const uri = this.config.totpUri;
      const wait = async (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000 + 250));
      // A code in its last seconds can expire before NetIQ checks it.
      if (secondsUntilFreshCode(uri) < 5) await wait(secondsUntilFreshCode(uri));
      let code = generateTotp(uri);
      if (code === this.lastCode) {
        await wait(secondsUntilFreshCode(uri));
        code = generateTotp(uri);
      }
      this.lastCode = code;
      log("INFO", "Answering Solis-ID's code request from the saved authenticator enrollment");
      return code;
    }
    if (!this.config.requestMfaCode) throw this.codePromptUnavailable();
    for (let attempt = 1; attempt <= MAX_CODE_ATTEMPTS; attempt++) {
      const typed = (await this.config.requestMfaCode()).replace(/\s/g, "");
      if (/^\d{6,8}$/.test(typed)) return typed;
      log("WARN", "That does not look like a 6-8 digit authenticator code.");
    }
    throw new UnsupportedAuthenticationError("The MFA code must contain 6-8 digits.");
  }

  private async submitCode(page: Page): Promise<void> {
    const code = await this.nextCode();
    await page.waitForLoadState("load").catch(() => {});
    const field = await this.stepControl(page, "code", SELECTORS.code);
    const submit = await this.stepControl(page, "code", SELECTORS.submit);
    await field.fill(code);
    await submit.click().catch(() => {});
    log("INFO", "Authenticator code submitted");
  }

  private codePromptUnavailable(): UnsupportedAuthenticationError {
    return new UnsupportedAuthenticationError(
      `Solis-ID asks for an authenticator code. Save your authenticator key with \`${SETUP_COMMAND}\` (option 3), or run \`${AUTH_COMMAND}\` in a terminal to type the code.`,
    );
  }

  private async stepControl(page: Page, step: UtrechtStep, selector: string): Promise<ElementHandle> {
    // A locator can resolve again after navigation. Check the document that
    // owns this exact element and use the same handle for the action.
    this.assertStepOrigin(page.url(), step);
    const control = await page.locator(selector).first().elementHandle();
    this.assertStepOrigin(await control.evaluate((element) => element.ownerDocument.URL), step);
    return control;
  }

  private assertStepOrigin(url: string, step: UtrechtStep): void {
    if (!isUtrechtIdp(url, step)) {
      throw new UnsupportedAuthenticationError("Utrecht sign-in left the expected identity provider page.");
    }
  }

  private async isVisible(page: Page, selector: string): Promise<boolean> {
    return page.locator(selector).first().isVisible().catch(() => false);
  }

  private async isEditable(page: Page, selector: string): Promise<boolean> {
    const field = page.locator(selector).first();
    return (await field.isVisible().catch(() => false)) && (await field.isEditable().catch(() => false));
  }

  /** The login shell also sets cookies, so require the home path and a session cookie. */
  private async isAuthenticated(page: Page): Promise<boolean> {
    try {
      const expected = new URL(this.config.baseUrl ?? UU_BRIGHTSPACE_ORIGIN);
      const current = new URL(page.url());
      if (current.origin !== expected.origin || !/^\/d2l\/home(?:\/|$)/.test(current.pathname)) return false;
      const cookies = await page.context().cookies(expected.origin);
      return cookies.some((cookie) => cookie.name === "d2lSessionVal" && Boolean(cookie.value));
    } catch {
      return false;
    }
  }
}
