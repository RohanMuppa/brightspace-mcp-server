import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright";
import { createSSOFlow } from "../../src/auth/sso-flow.js";
import { UtrechtSSOFlow, isUtrechtBrightspace, isUtrechtIdp } from "../../src/auth/uu-sso.js";
import { generateTotp } from "../../src/auth/totp.js";
import { SCHOOL_PRESETS } from "../../src/setup/presets.js";
import type { AppConfig } from "../../src/types/index.js";

const UU_URL = "https://uu.brightspace.com";
const LOGIN_URL = "https://login.uu.nl/nidp/saml2/sso";
const CODE_URL = "https://mfa.uu.nl/osp/a/TOP/auth/oauth2/auth";
const USER = "test-user";
const SECRET = "test-password";
const TOTP_URI = "otpauth://totp/test?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

const html = (route: Route, body: string, headers: Record<string, string> = {}) =>
  route.fulfill({ contentType: "text/html", headers, body: `<!doctype html><html><body>${body}</body></html>` });

// Copies of UU's real controls, recorded from the live pages on 2026-12-03.
// Both submit controls are type="button": the page's script sends the form.
const LOGIN_FORM = `<form method="post"><input type="text" id="Ecom_User_ID" name="Ecom_User_ID">
  <input type="password" id="Ecom_Password" name="Ecom_Password">
  <button type="button" id="loginButton2" name="button_login" onclick="this.form.submit()">Continue</button></form>`;
const CODE_FORM = `<h2>Authenticator</h2><form method="post"><input type="text" id="nffc" name="nffc" autocomplete="one-time-code">
  <button type="button" id="loginButton2" name="loginButton2" onclick="this.form.submit()">Next</button>
  <button type="button" id="cancelButton" name="cancelButton">Cancel</button></form>`;
const HOME = `<script>window.D2L = { LP: {} };</script>Home`;

// A fulfilled HTTP redirect leaves the route handler and would reach the real
// site, so these copies redirect by script and every request stays intercepted.
const redirect = (route: Route, to: string) => html(route, `<script>location.replace(${JSON.stringify(to)});</script>`);

describe("Utrecht flow routing", () => {
  it("picks the Utrecht flow only for UU's exact Brightspace host", () => {
    expect(isUtrechtBrightspace(UU_URL)).toBe(true);
    expect(isUtrechtBrightspace(`${UU_URL}.example.com`)).toBe(false);
    expect(isUtrechtBrightspace("http://uu.brightspace.com")).toBe(false);
    expect(isUtrechtBrightspace(`${UU_URL}:8443`)).toBe(false);
    expect(createSSOFlow({ baseUrl: UU_URL } as AppConfig)).toBeInstanceOf(UtrechtSSOFlow);
  });

  it("trusts the exact HTTPS origin for each Solis-ID step", () => {
    expect(isUtrechtIdp(LOGIN_URL, "credentials")).toBe(true);
    expect(isUtrechtIdp(CODE_URL, "code")).toBe(true);
    expect(isUtrechtIdp(CODE_URL, "credentials")).toBe(false);
    expect(isUtrechtIdp(LOGIN_URL, "code")).toBe(false);
    expect(isUtrechtIdp("https://login.uu.nl:8443/nidp", "credentials")).toBe(false);
    expect(isUtrechtIdp("https://mfa.uu.nl:8443/osp", "code")).toBe(false);
    expect(isUtrechtIdp("https://login.uu.nl.example.com/nidp", "credentials")).toBe(false);
    expect(isUtrechtIdp("http://login.uu.nl/nidp", "credentials")).toBe(false);
    expect(isUtrechtIdp("https://engine.surfconext.nl/", "credentials")).toBe(false);
  });

  it("has a --utrecht preset pointing at UU's Brightspace", () => {
    expect(SCHOOL_PRESETS.utrecht?.baseUrl).toBe(UU_URL);
  });

  it("needs a username and password before it tries", () => {
    expect(new UtrechtSSOFlow({ baseUrl: UU_URL }).hasCredentials()).toBe(false);
    expect(new UtrechtSSOFlow({ baseUrl: UU_URL, username: USER, password: SECRET }).hasCredentials()).toBe(true);
  });
});

// Same switch as browser-live.test.ts: CI installs with --ignore-scripts, so it has no Chromium.
describe.runIf(process.env.BRIGHTSPACE_TEST_BROWSER === "1")("Utrecht sign-in against copies of its pages", () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let loginPosts: string[];
  let codePosts: string[];

  const flow = (extra: Partial<ConstructorParameters<typeof UtrechtSSOFlow>[0]> = {}) =>
    new UtrechtSSOFlow({ baseUrl: UU_URL, username: USER, password: SECRET, totpUri: TOTP_URI, headless: true, ...extra });

  beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
  afterAll(async () => { await browser.close(); });

  beforeEach(async () => {
    loginPosts = [];
    codePosts = [];
    context = await browser.newContext();
    page = await context.newPage();
    await context.route("**/*", (route) => route.abort());
    await context.route(`${UU_URL}/d2l/home`, (route) =>
      html(route, HOME, { "set-cookie": "d2lSessionVal=x; Path=/; Secure" }));
    await context.route(LOGIN_URL, (route) => {
      if (route.request().method() !== "POST") return html(route, LOGIN_FORM);
      loginPosts.push(route.request().postData() ?? "");
      return redirect(route, CODE_URL);
    });
    await context.route(CODE_URL, (route) => {
      if (route.request().method() !== "POST") return html(route, CODE_FORM);
      codePosts.push(route.request().postData() ?? "");
      return redirect(route, `${UU_URL}/d2l/home`);
    });
  });
  afterEach(async () => { await context.close(); });

  it("fills Solis-ID once, answers the code page from the saved key, and reaches Brightspace", async () => {
    await page.goto(LOGIN_URL);
    await expect(flow().login(page)).resolves.toBe(true);
    expect(page.url()).toBe(`${UU_URL}/d2l/home`);
    expect(loginPosts).toHaveLength(1);
    expect(loginPosts[0]).toContain(`Ecom_User_ID=${USER}`);
    expect(loginPosts[0]).toContain(`Ecom_Password=${SECRET}`);
    expect(codePosts).toHaveLength(1);
    const sent = new URLSearchParams(codePosts[0]).get("nffc");
    // The code may come from the period just before or after the check.
    const now = Date.now();
    expect([generateTotp(TOTP_URI, now - 30_000), generateTotp(TOTP_URI, now), generateTotp(TOTP_URI, now + 30_000)]).toContain(sent);
  }, 30_000);

  it("types a code from the terminal prompt when no key is saved", async () => {
    await page.goto(LOGIN_URL);
    await expect(flow({ totpUri: undefined, requestMfaCode: async () => "123 456" }).login(page)).resolves.toBe(true);
    expect(new URLSearchParams(codePosts[0]).get("nffc")).toBe("123456");
  }, 30_000);

  it("stops when the MFA page leaves its expected origin while waiting for a code", async () => {
    await page.goto(CODE_URL);
    const requestMfaCode = async () => {
      await page.goto(`${UU_URL}/d2l/home`);
      return "123456";
    };
    await expect(flow({ totpUri: undefined, requestMfaCode }).login(page))
      .rejects.toThrow(/left the expected identity provider page/);
    expect(codePosts).toHaveLength(0);
  });

  it("stops before sending the password when a headless run cannot answer the code", async () => {
    await page.goto(LOGIN_URL);
    await expect(flow({ totpUri: undefined }).login(page)).rejects.toThrow(/authenticator code/);
    expect(loginPosts).toHaveLength(0);
  });

  it("stops after one try when Solis-ID rejects the password", async () => {
    await context.route(LOGIN_URL, (route) => {
      if (route.request().method() === "POST") loginPosts.push(route.request().postData() ?? "");
      return html(route, LOGIN_FORM);
    });
    await page.goto(LOGIN_URL);
    await expect(flow().login(page)).rejects.toThrow(/rejected the saved username or password/);
    expect(loginPosts).toHaveLength(1);
  }, 30_000);

  it.each(["https://login.uu.nl.example.com/nidp/saml2/sso", "http://login.uu.nl/nidp/saml2/sso"])(
    "never sends the password to a look-alike page: %s",
    async (fake) => {
      let posted = false;
      await context.route(fake, (route) => {
        if (route.request().method() === "POST") posted = true;
        return html(route, LOGIN_FORM);
      });
      await page.goto(fake);
      const clock = setTimeout(() => { void page.close(); }, 1500);
      try {
        await expect(flow().login(page)).rejects.toThrow();
      } finally {
        clearTimeout(clock);
      }
      expect(posted).toBe(false);
    },
  );
});
