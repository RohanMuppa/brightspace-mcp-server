import { vi } from "vitest";
import { mocks } from "./browser-fixture.js";
import type { OnMfaChallenge } from "../../src/auth/sso-flow.js";

vi.mock("../../src/auth/token-mint.js", () => ({ mintAccessToken: mocks.mint }));
vi.mock("../../src/auth/sso-flow.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/auth/sso-flow.js")>(),
  createSSOFlow: (_config: unknown, _code: unknown, onMfaChallenge?: OnMfaChallenge, onAutomaticPending?: () => void) => {
    mocks.announce = onMfaChallenge;
    mocks.automatic = onAutomaticPending;
    return { hasCredentials: () => true, login: mocks.login };
  },
}));

