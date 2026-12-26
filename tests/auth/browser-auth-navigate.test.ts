import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { BrowserAuth, BrowserAuthTransportError, BrowserAuthStuckError } from "../../src/auth/browser-auth.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * Regression tests for navigateAndLogin()'s already-authenticated detection.
 *
 * The detection is a POSITIVE check, never "the URL doesn't look like a login
 * page": institutions bounce through intermediate SAML hops with a perfectly
 * live session, and the login stub sets cookies of its own. So a session counts
 * as live only when the d2lSessionVal cookie is present AND the D2L JS context
 * is reachable, and the check runs on a bounded poll so a dead D2L session with
 * a live Entra cookie can re-mint itself through the no-secret surfaces.
 */

const BASE_URL = "https://brightspace.example.edu";

const HOME = `${BASE_URL}/d2l/home`;
const SAML = "https://sso.example.edu/idp/profile/SAML2/Redirect/SSO";
const MICROSOFT = "https://login.microsoftonline.com/common";
const AUTHORIZE = `${MICROSOFT}/oauth2/authorize`;
const EMAIL_SELECTOR = "input[type=email]";
const ALTERNATE_EMAIL_SELECTOR = "input[name=loginfmt]";
const SAOTCC_SELECTOR = "#idDiv_SAOTCC_Title";
const CUNY_TOTP_SELECTOR = '[id="otpValue|input"]';
const CAMPUS_SELECTOR = 'a[href*="/d2l/lp/auth/saml/initiate-login"]';
const KMSI_CHECKBOX = "#KmsiCheckboxField";
const KMSI_SUBMIT = "#idSIButton9";
const PASSWORD_FIELD = 'input[type="password"]';
const PASSWORD_SWITCH = "#idA_PWD_SwitchToPassword";
const PASSWORD_SWITCH_TEXT = "text:Use your password instead";
const APPROVAL_SIGN = "#idRemoteNGC_DisplaySign";

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    baseUrl: BASE_URL,
    sessionDir: "/tmp/does-not-matter",
    tokenTtl: 3600,
    headless: true,
    username: "student@example.edu",
    password: "hunter2",
    courseFilter: {} as AppConfig["courseFilter"],
    ...overrides,
  };
}

interface FakeState {
  url: string;
  cookies: Array<{ name: string; value: string }>;
  d2l: boolean;
  visible: string[];
}

interface FakePageOptions extends Partial<FakeState> {
  /** Mutate the page between polls, the way a real redirect chain would. */
  onTick?: (state: FakeState) => void;
}

/**
 * Fake Page covering everything the silent-SSO poll touches: the cookie jar,
 * the D2L JS context, selector visibility, and the clicks it performs.
 */
function makePage(options: FakePageOptions = {}) {
  const state: FakeState = {
    url: options.url ?? HOME,
    cookies: options.cookies ?? [],
    d2l: options.d2l ?? false,
    visible: options.visible ?? [],
  };
  const clicks: string[] = [];

  const target = (key: string) => ({
    first: () => ({
      isVisible: async () => state.visible.includes(key),
      click: async () => {
        clicks.push(key);
      },
    }),
  });

  const page = {
    goto: vi.fn(async () => null),
    url: vi.fn(() => state.url),
    waitForURL: vi.fn(async (): Promise<void> => {
      throw new Error("Timeout waiting for URL");
    }),
    waitForLoadState: vi.fn(async () => {}),
    waitForTimeout: vi.fn(async (ms: number) => {
      vi.advanceTimersByTime(ms);
      options.onTick?.(state);
    }),
    // Runs the real predicate against a stubbed window, so the test exercises
    // the same expression the browser would.
    evaluate: vi.fn(async (fn: () => unknown) => {
      const globals = globalThis as unknown as Record<string, unknown>;
      const previous = globals.window;
      globals.window = state.d2l ? { D2L: { LP: {} } } : {};
      try {
        return fn();
      } finally {
        if (previous === undefined) delete globals.window;
        else globals.window = previous;
      }
    }),
    context: vi.fn(() => ({ cookies: vi.fn(async () => state.cookies) })),
    locator: vi.fn((selector: string) => target(selector)),
    getByText: vi.fn((text: string) => target(`text:${text}`)),
  };

  return { page, clicks, state };
}

const LIVE_SESSION = {
  cookies: [{ name: "d2lSessionVal", value: "abc123" }],
  d2l: true,
};

const emailPage = () => makePage({ url: AUTHORIZE, visible: [EMAIL_SELECTOR] });
const samlHop = () => makePage({
  url: `${BASE_URL}/d2l/lp/auth/login/samlLogin.d2l`,
  ...LIVE_SESSION,
  onTick: (state) => { state.url = HOME; },
});

describe("BrowserAuth.navigateAndLogin", () => {
  let auth: BrowserAuth;
  let ssoFlow: {
    login: ReturnType<typeof vi.fn>;
    manualLogin: ReturnType<typeof vi.fn>;
    hasCredentials: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    auth = new BrowserAuth(makeConfig());
    ssoFlow = {
      login: vi.fn(async (page: any) => {
        page.context = () => ({ cookies: async () => LIVE_SESSION.cookies });
        page.evaluate = async () => true;
        page.url = () => HOME;
        return true;
      }),
      manualLogin: vi.fn(async () => true),
      hasCredentials: vi.fn(() => true),
    };
    // navigateAndLogin is private; swap the SSO flow so we can assert it stays unused.
    (auth as any).ssoFlow = ssoFlow;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const navigate = (page: unknown): Promise<boolean> =>
    (auth as any).navigateAndLogin(page);

  async function expectSchoolLogin(page: unknown) {
    await expect(navigate(page)).resolves.toBe(false);
    expect(ssoFlow.login).toHaveBeenCalledOnce();
  }

  async function expectTransportFailure(page: unknown) {
    await expect(navigate(page)).rejects.toBeInstanceOf(BrowserAuthTransportError);
    expect(ssoFlow.login).not.toHaveBeenCalled();
  }

  const withConfig = (overrides: Partial<AppConfig>) => {
    (auth as any).config = makeConfig(overrides);
  };

  it("waits for an intermediate SAML hop to reach the authenticated home page", async () => {
    const { page } = samlHop();

    await expect(navigate(page)).resolves.toBe(true);
    expect(ssoFlow.login).not.toHaveBeenCalled();
    expect(ssoFlow.manualLogin).not.toHaveBeenCalled();
    expect(page.waitForTimeout).toHaveBeenCalledOnce();
  });

  it("does not accept the login shell even when it defines D2L.LP and stale cookies", async () => {
    const { page } = makePage({ url: `${BASE_URL}/d2l/login`, ...LIVE_SESSION });
    await expectTransportFailure(page);
  });

  it("returns a temporary failure when a SAML redirect remains inconclusive", async () => {
    const { page } = makePage({ url: SAML });

    await expectTransportFailure(page);
    // The whole 30s budget was spent before giving up.
    expect(page.waitForTimeout).toHaveBeenCalledTimes(30);
  });

  it("hands an inconclusive page to a configured visible browser", async () => {
    withConfig({ headless: false });
    const { page, state } = makePage({ url: "https://idp.example.edu/custom-login" });
    page.waitForURL.mockImplementation(async () => { Object.assign(state, LIVE_SESSION, { url: HOME }); });

    await expect(navigate(page)).resolves.toBe(false);
    expect(page.waitForTimeout).toHaveBeenCalledTimes(30);
    expect(page.waitForURL).toHaveBeenCalledOnce();
    expect(ssoFlow.login).not.toHaveBeenCalled();
  });

  it("short-circuits without waiting when the first check finds a live session", async () => {
    const { page, clicks } = makePage({ url: HOME, ...LIVE_SESSION });

    await expect(navigate(page)).resolves.toBe(true);
    expect(page.waitForURL).not.toHaveBeenCalled();
    expect(page.waitForTimeout).not.toHaveBeenCalled();
    expect(clicks).toEqual([]);
    expect(ssoFlow.login).not.toHaveBeenCalled();
  });

  it("does not treat a session cookie without a D2L JS context as authenticated", async () => {
    const { page } = makePage({
      url: HOME,
      cookies: [{ name: "d2lSessionVal", value: "abc123" }],
      d2l: false,
    });

    await expectTransportFailure(page);
  });

  it("does not submit credentials after a browser cookie probe fails", async () => {
    const { page } = makePage({ url: HOME, visible: [EMAIL_SELECTOR] });
    page.context = vi.fn(() => ({ cookies: vi.fn(async () => { throw new Error("Browser transport unavailable"); }) }));
    await expectTransportFailure(page);
  });

  it("does not submit credentials after a D2L JavaScript probe fails", async () => {
    const { page } = makePage({ url: HOME, ...LIVE_SESSION, visible: [EMAIL_SELECTOR] });
    page.evaluate = vi.fn(async () => { throw new Error("Execution context unavailable"); });
    await expectTransportFailure(page);
  });

  describe("a page that navigates while it is read", () => {
    const RACE = "page.evaluate: Execution context was destroyed, most likely because of a navigation";

    it("keeps polling past a navigation race in the D2L probe and reaches the credential path", async () => {
      const { page } = makePage({ url: HOME, ...LIVE_SESSION, visible: [EMAIL_SELECTOR] });
      page.evaluate = vi.fn(async () => { throw new Error(RACE); });

      await expectSchoolLogin(page);
    });

    it("treats a navigation race in a visibility check as not visible yet", async () => {
      const { page, state } = makePage({ url: MICROSOFT, visible: [EMAIL_SELECTOR] });
      let raced = false;
      const target = page.locator;
      page.locator = vi.fn((selector: string) => {
        if (!raced) {
          raced = true;
          return { first: () => ({ isVisible: async () => { throw new Error("Cannot find context with specified id"); } }) } as never;
        }
        return target(selector);
      });

      await expect(navigate(page)).resolves.toBe(false);
      expect(state.visible).toContain(EMAIL_SELECTOR);
      expect(ssoFlow.login).toHaveBeenCalledOnce();
    });

    it("still reports a closed browser as a transport failure", async () => {
      const { page } = makePage({ url: HOME, ...LIVE_SESSION, visible: [EMAIL_SELECTOR] });
      page.evaluate = vi.fn(async () => { throw new Error("page.evaluate: Target page, context or browser has been closed"); });

      const failure = navigate(page);
      await expect(failure).rejects.toBeInstanceOf(BrowserAuthTransportError);
      await expect(failure).rejects.not.toBeInstanceOf(BrowserAuthStuckError);
      expect(ssoFlow.login).not.toHaveBeenCalled();
    });

    it("reports a page that never settles as stuck, not as a lost connection", async () => {
      const { page } = makePage({ url: SAML });

      const failure = navigate(page);
      await expect(failure).rejects.toBeInstanceOf(BrowserAuthStuckError);
      await expect(failure).rejects.toMatchObject({ code: "AUTH_STUCK" });
    });

    it("acts on a password field first seen on the last poll", async () => {
      const { page, state } = makePage({
        url: SAML,
        onTick: (s) => {
          // Appears only once the 30s budget is spent.
          if (s.visible.length === 0 && page.waitForTimeout.mock.calls.length >= 30) s.visible = [PASSWORD_FIELD];
        },
      });

      await expect(navigate(page)).resolves.toBe(false);
      expect(state.visible).toEqual([PASSWORD_FIELD]);
      expect(ssoFlow.login).toHaveBeenCalledOnce();
    });

    function flickeringForm(returnsAt: number) {
      const { page } = makePage({ url: MICROSOFT });
      let checks = 0;
      page.locator = vi.fn((selector: string) => ({
        first: () => ({
          // Seen on the first silent poll, then missing on subsequent probes.
          isVisible: async () => selector === EMAIL_SELECTOR && (++checks === 1 || checks >= returnsAt),
          click: async () => {},
        }),
      })) as never;
      return page;
    }

    it("waits a few more seconds for a challenge when the form flickers away after silent sign-in", async () => {
      const page = flickeringForm(4);

      await expect(navigate(page)).resolves.toBe(false);
      expect(page.waitForTimeout).toHaveBeenCalled();
      expect(ssoFlow.login).toHaveBeenCalledOnce();
    });

    it("reports stuck when the form flickers away after silent sign-in and never comes back", async () => {
      const page = flickeringForm(Infinity);

      const failure = navigate(page);
      await expect(failure).rejects.toBeInstanceOf(BrowserAuthStuckError);
      await expect(failure).rejects.toMatchObject({ code: "AUTH_STUCK" });
      expect(ssoFlow.login).not.toHaveBeenCalled();
    });

    it("polls again when the page navigates under a silent click", async () => {
      const { page, state } = makePage({ url: SAML });
      let calls = 0;
      (ssoFlow as any).selectIdentityProvider = vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error("locator.click: Execution context was destroyed, most likely because of a navigation");
        state.visible = [EMAIL_SELECTOR];
      });

      await expectSchoolLogin(page);
    });

    it("re-reads the home page once when it navigates right after the sign-in finished", async () => {
      const { page } = makePage({ url: MICROSOFT, visible: [EMAIL_SELECTOR] });
      ssoFlow.login.mockImplementation(async (p: any) => {
        p.context = () => ({ cookies: async () => LIVE_SESSION.cookies });
        p.url = () => HOME;
        let reads = 0;
        p.evaluate = async () => {
          reads += 1;
          if (reads === 1) throw new Error(RACE);
          return true;
        };
        return true;
      });

      await expectSchoolLogin(page);
    });

    it("waits for the home page to load before reading its D2L context", async () => {
      const { page } = makePage({ url: HOME, ...LIVE_SESSION });

      await expect(navigate(page)).resolves.toBe(true);
      expect(page.waitForLoadState).toHaveBeenCalledWith("domcontentloaded", expect.anything());
      expect(page.waitForLoadState.mock.invocationCallOrder[0]).toBeLessThan(page.evaluate.mock.invocationCallOrder[0]);
    });
  });

  it("gives up at once on a visible email field instead of burning the budget", async () => {
    const { page } = emailPage();

    await expect(navigate(page)).resolves.toBe(false);
    expect(page.waitForTimeout).not.toHaveBeenCalled();
    expect(ssoFlow.login).toHaveBeenCalledOnce();
  });

  it.each([
    ["detects a visible later email selector independently", AUTHORIZE, ALTERNATE_EMAIL_SELECTOR],
    ["passes a SAOTCC-only MFA challenge to the school flow", `${MICROSOFT}/SAS/BeginAuth`, SAOTCC_SELECTOR],
    ["passes a resumed CUNY Login code challenge to the school flow",
      "https://ssologin.cuny.edu/oaa-totp-factor/rui/index.html?cid=1&nonce=2", CUNY_TOTP_SELECTOR],
    ["passes CUNY Login's text-username password page to the school flow",
      "https://ssologin.cuny.edu/oam/server/obrareq.cgi?encquery=abc", PASSWORD_FIELD],
  ])("%s", async (_, url, selector) => {
    const { page } = makePage({ url, visible: [selector] });
    await expectSchoolLogin(page);
  });

  it("keeps a configured visible browser open for manual sign-in", async () => {
    withConfig({ headless: false, username: undefined, password: undefined });
    ssoFlow.hasCredentials.mockReturnValue(false);
    const { page, state } = emailPage();
    page.waitForURL.mockImplementation(async () => { Object.assign(state, LIVE_SESSION, { url: HOME }); });

    await expect(navigate(page)).resolves.toBe(false);
    expect(page.waitForURL).toHaveBeenCalledOnce();
    expect(ssoFlow.login).not.toHaveBeenCalled();
  });

  it("still rejects missing credentials immediately in headless mode", async () => {
    ssoFlow.hasCredentials.mockReturnValue(false);
    const { page } = emailPage();

    await expect(navigate(page)).rejects.toThrow("Automatic sign-in requires saved credentials");
    expect(page.waitForURL).not.toHaveBeenCalled();
    expect(ssoFlow.login).not.toHaveBeenCalled();
  });

  it("times out a visible login with an interactive error", async () => {
    withConfig({ headless: false, username: undefined, password: undefined });
    ssoFlow.hasCredentials.mockReturnValue(false);
    const { page } = emailPage();

    await expect(navigate(page)).rejects.toMatchObject({ step: "interactive_login" });
    expect(ssoFlow.login).not.toHaveBeenCalled();
  });

  it("passes a Duo Universal Prompt to the shared flow", async () => {
    const { page } = makePage({ url: "https://api-123.duosecurity.com/frame/v4/auth" });
    await expectSchoolLogin(page);
  });

  it("continues polling after the initial navigation times out", async () => {
    const { page } = samlHop();
    page.goto.mockRejectedValue(new Error("Timeout 60000ms exceeded"));

    await expect(navigate(page)).resolves.toBe(true);
    expect(page.goto).toHaveBeenCalledWith(HOME, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
    expect(ssoFlow.login).not.toHaveBeenCalled();
  });

  it("lets the flow answer a federation's account picker during the silent poll", async () => {
    const { page } = makePage({ url: "https://engine.surfconext.nl/authentication/idp/single-sign-on" });
    const selectIdentityProvider = vi.fn(async () => {
      // A live Entra cookie takes the chosen account straight back to Brightspace.
      Object.assign(page, {
        url: () => HOME,
        context: () => ({ cookies: async () => LIVE_SESSION.cookies }),
        evaluate: async () => true,
      });
    });
    (ssoFlow as any).selectIdentityProvider = selectIdentityProvider;

    await expect(navigate(page)).resolves.toBe(true);
    expect(selectIdentityProvider).toHaveBeenCalledOnce();
    expect(ssoFlow.login).not.toHaveBeenCalled();
  });

  it("does not offer Microsoft pages to the account-picker hook", async () => {
    const { page } = makePage({ url: "https://login.microsoftonline.com/common/login" });
    const selectIdentityProvider = vi.fn(async () => {});
    (ssoFlow as any).selectIdentityProvider = selectIdentityProvider;

    await expect(navigate(page)).rejects.toBeInstanceOf(BrowserAuthTransportError);
    expect(selectIdentityProvider).not.toHaveBeenCalled();
  });

  it("leaves #idSIButton9 alone when nothing proves the page is the KMSI page", async () => {
    const { page, clicks } = makePage({ url: "https://login.microsoftonline.com/common/login", visible: [KMSI_SUBMIT] });

    await expectTransportFailure(page);
    expect(clicks).toEqual([]);
  });

  const kmsi = `${MICROSOFT}/kmsi`;
  const login = `${BASE_URL}/d2l/login`;
  it.each([
    ["clicks #idSIButton9 once the KMSI checkbox proves the page", kmsi, [KMSI_CHECKBOX, KMSI_SUBMIT], KMSI_SUBMIT, undefined],
    ['accepts "Stay signed in?" as the KMSI marker when the checkbox is hidden', kmsi, ["text:Stay signed in?", KMSI_SUBMIT], KMSI_SUBMIT, undefined],
    ["clicks the campus selector only on a /d2l/login page", login, [CAMPUS_SELECTOR], CAMPUS_SELECTOR, undefined],
    ["prefers the configured campus by name over the generic SAML link", login, ["text:Albany", CAMPUS_SELECTOR], "text:Albany", "Albany"],
  ] as const)("%s", async (_, url, visible, expected, campus) => {
    if (campus) withConfig({ campus });
    const { page, clicks } = makePage({
      url, visible: [...visible],
      // The click lands, the SSO chain finishes, the next poll sees a session.
      onTick: (state) => { Object.assign(state, LIVE_SESSION, { visible: [], url: HOME }); },
    });
    await expect(navigate(page)).resolves.toBe(true);
    expect(clicks).toEqual([expected]);
  });

  describe("Microsoft passwordless approval surface", () => {
    const PASSWORDLESS_URL = "https://login.microsoftonline.com/common/login";

    /** The password page replaces the approval view once the switch is clicked. */
    const passwordlessPage = (visible: string[]) => {
      const fake = makePage({
        url: PASSWORDLESS_URL,
        visible,
        onTick: (state) => {
          if (fake.clicks.some((key) => key === PASSWORD_SWITCH || key === PASSWORD_SWITCH_TEXT)) {
            state.visible = [PASSWORD_FIELD];
          }
        },
      });
      return fake;
    };

    it.each([
      ["switches to the password sign-in option and hands the password page to the school flow", [PASSWORD_SWITCH, PASSWORD_SWITCH_TEXT]],
      ["finds the password sign-in option by its text when the id is absent", [PASSWORD_SWITCH_TEXT]],
    ] as const)("%s", async (_, selectors) => {
      const { page } = passwordlessPage([...selectors]);
      await expectSchoolLogin(page);
    });

    it("reports missing credentials at once instead of waiting out the silent budget", async () => {
      ssoFlow.hasCredentials.mockReturnValue(false);
      const { page, clicks } = makePage({ url: PASSWORDLESS_URL, visible: [PASSWORD_SWITCH] });

      await expect(navigate(page)).rejects.toThrow("Automatic sign-in requires saved credentials");
      expect(clicks).toEqual([]);
    });

    it("stays on the approval view and hands it to the school flow when passwordless sign-in is on", async () => {
      withConfig({ password: undefined, passwordless: true });
      const { page, clicks } = passwordlessPage([PASSWORD_SWITCH, PASSWORD_SWITCH_TEXT]);

      await expectSchoolLogin(page);
      expect(clicks).toEqual([]);
    });

    it("recognizes the approval view by its number when the password link is absent", async () => {
      withConfig({ password: undefined, passwordless: true });
      const { page } = makePage({ url: PASSWORDLESS_URL, visible: [APPROVAL_SIGN] });

      await expectSchoolLogin(page);
    });

    it("stops clicking a password sign-in option that never leaves the approval view", async () => {
      const { page, clicks } = makePage({ url: PASSWORDLESS_URL, visible: [PASSWORD_SWITCH] });

      await expect(navigate(page)).rejects.toThrow("has not settled on a supported login challenge");
      expect(clicks).toEqual([PASSWORD_SWITCH]);
    });
  });
});

