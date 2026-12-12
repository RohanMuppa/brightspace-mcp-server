import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { NativeCredentialStoreError, nativeCredentialBackend } from "../../../build/auth/credential-store.js";
import { MfaApprovalError } from "../../../build/auth/sso-flow.js";
import { BrowserAuth } from "../../../build/auth/browser-auth.js";

const elapsed = Number(process.env.TEST_ELAPSED_MS ?? 0);
if (elapsed && process.argv.includes("--automatic")) {
  const now = Date.now;
  Date.now = () => now() + elapsed;
}
const secrets = new Map();
Object.assign(nativeCredentialBackend, {
  async getPassword(service, key) {
    // The two test processes need the same synthetic key to read the saved fixture.
    if (key.startsWith("session-key:")) {
      if (process.env.SCENARIO === "save-failure") throw new NativeCredentialStoreError();
      return Buffer.alloc(32, 42).toString("hex");
    }
    return secrets.get(service + key) ?? null;
  },
  async setPassword(service, key, value) {
    if (process.env.SCENARIO === "locked") throw new NativeCredentialStoreError();
    if (value !== "synthetic-only") throw new Error("Incorrect terminal input");
    secrets.set(service + key, value);
  },
  async deletePassword(service, key) { secrets.delete(service + key); },
});
globalThis.fetch = async () => { throw new Error("Unexpected network request"); };

// Use the production flow selected for a generic school, starting at the approval screen.
async function showScreens({ automatic }) {
  const scenario = elapsed && process.env.SCENARIO === "push-timeout" ? "batch" : process.env.SCENARIO;
  const retry = scenario === "batch" && existsSync("attempts");
  if (scenario === "batch" || scenario === "push-timeout") appendFileSync("attempts", "1");
  const duo = scenario.startsWith("duo");
  const screens = {
    push: [null], "save-failure": ["42"], "push-timeout": [null], immediate: ["42"], visible: ["42"],
    boundaries: ["0", "01", "987"], malformed: ["", "1234", "4a", "4 2"],
    held: [null, "73"], passwordless: [" 09 ", "99"], "no-challenge-timeout": [null],
    "duo-long": ["654321"], duo: ["123", "123", "654321"], batch: [retry ? "73" : "42"],
  }[scenario] ?? [null, "42", "42", "73"];
  const numberSelector = duo ? ".verification-code"
    : scenario === "passwordless" ? "#idRemoteNGC_DisplaySign" : "#idRichContext_DisplaySign";
  const title = !duo && scenario !== "no-challenge-timeout";
  let poll = 0;
  const approved = () => poll >= screens.length && !scenario.includes("timeout");
  const hidden = { first() { return this; }, isVisible: async () => false, count: async () => 0 };
  let now = Date.now();
  Date.now = () => now;
  await this.ssoFlow.handleMFA({
    url: () => approved() ? "https://school.invalid/d2l/home" : duo ? "https://test.duosecurity.com/frame" : "https://login.microsoftonline.com/common/SAS/BeginAuth",
    context: () => ({ cookies: async () => approved() ? [{ name: "d2lSessionVal", value: "fake" }] : [] }),
    evaluate: async () => approved(),
    getByText: pattern => ({
      ...hidden,
      isVisible: async () => scenario === "held" && poll === 0 && /having trouble verifying your account/i.test(String(pattern)),
    }),
    getByRole: () => hidden,
    locator(selector) {
      const number = screens[Math.min(poll, screens.length - 1)];
      const sign = selector === numberSelector;
      return {
        ...hidden,
        isVisible: async () => sign ? !!number : title && scenario !== "held" && selector === "#idDiv_SAOTCAS_Title",
        textContent: async () => sign ? number : null,
      };
    },
    async waitForTimeout(ms) {
      if (poll < screens.length) {
        if (automatic) {
          for (let i = 0; !existsSync((elapsed ? "resume-" : "advance-") + poll); i++) {
            if (i >= 500) throw new Error("No follow-up call");
            await delay(10);
          }
        } else {
          console.error("[screen " + poll + " finished]");
        }
      }
      poll++;
      now += ms;
    },
  });
}

// Keep the real lock, cooldown check and session-save callback. The real
// browser records missed approvals inside the replaced login method.
BrowserAuth.prototype.attemptAuthentication = async function () {
  const clock = Date.now;
  try {
    await showScreens.call(this, { automatic: process.argv.includes("--automatic") });
  } catch (error) {
    Date.now = clock;
    if (error instanceof MfaApprovalError) await this.cooldown.recordMfaFailure();
    throw error;
  } finally {
    Date.now = clock;
  }
  return {
    accessToken: "synthetic-session", source: "browser", tenantOrigin: "https://school.invalid",
    capturedAt: Date.now(), expiresAt: Date.now() + 3600000,
  };
};

// A helper may still be exiting when another client replaces its number.
if (process.env.TEST_SHARED_HOME === "1" && process.argv.includes("--automatic")) {
  process.once("beforeExit", () => delay(2000));
}
