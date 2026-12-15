import { closeChildren, nextChild } from "./runner-fixture.js";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthRunner } from "../../src/auth/auth-runner.js";
import { trackToolActivity } from "../../src/utils/dev-activity.js";
import { createTelemetry } from "../../src/utils/telemetry.js";
import { getConfigStorePath } from "../../src/utils/config-store.js";

beforeEach(() => {
  mkdirSync(dirname(getConfigStorePath()), { recursive: true });
  vi.useFakeTimers();
});

afterEach(() => {
  closeChildren();
  vi.useRealTimers();
});

describe("usage report for a call that meets a sign-in already waiting for approval", () => {
  it("counts it as pending, not as a failed sign-in", async () => {
    const send = vi.fn(async (_report: any) => {});
    const usage = createTelemetry(
      { telemetry: true, baseUrl: "https://school.invalid", telemetryExtras: { school: false, arch: false, stats: true } },
      "9.9.9", send)!;
    const child = nextChild();
    const runner = new AuthRunner();
    let call!: () => Promise<unknown>;
    const server = { registerTool: (_name: string, _config: unknown, callback: () => Promise<unknown>) => { call = callback; } };
    trackToolActivity(server as never, name => usage(name, "codex-cli"));
    (server.registerTool as any)("get_my_courses", {}, async () => {
      await expect(runner.run()).rejects.toMatchObject({ kind: "mfaPending" });
      return { content: [] };
    });

    const answered = call();
    // What the child prints when another app's sign-in holds the lock.
    child.stdout.write("AUTH_RELAYED\nMFA_NUMBER:42\n");
    child.emit("close", 2);
    await answered;
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(send).toHaveBeenCalled());

    const signIns = send.mock.calls[0][0].rows.filter((row: any) => row.kind === "auth" && row.name === "signIn");
    expect(signIns).toEqual([expect.objectContaining({ outcome: "pending", reason: "mfaPending", count: 1 })]);
  });
});
