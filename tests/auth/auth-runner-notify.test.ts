import { nextChild, closeChildren, type Child } from "./runner-fixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { AuthRunner } from "../../src/auth/auth-runner.js";

const notifyApprovalNumber = vi.fn(async (_number: string | undefined) => true);
vi.mock("../../src/utils/notify.js", () => ({ notifyApprovalNumber: (n: string | undefined) => notifyApprovalNumber(n) }));

describe("AuthRunner approval notification", () => {
  let child: Child;
  beforeEach(() => {
    vi.useFakeTimers();
    child = nextChild();
    vi.mocked(execFileSync).mockReturnValue("12345 100\n" as never);
    vi.spyOn(process, "kill").mockReturnValue(true);
    notifyApprovalNumber.mockClear();
  });
  afterEach(() => {
    closeChildren();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hands the pending number to the notifier, and nothing else", async () => {
    const failure = expect(new AuthRunner().run()).rejects.toMatchObject({ kind: "mfaPending", numberMatch: "91" });
    child.stdout.write("MFA_NUMBER:91\n");
    await failure;
    expect(notifyApprovalNumber).toHaveBeenCalledWith("91");
    expect(notifyApprovalNumber.mock.calls.every((call) => call.length === 1)).toBe(true);
  });
});

