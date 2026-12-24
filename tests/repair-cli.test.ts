import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/repair.js";

const fixture = vi.hoisted(() => ({ status: vi.fn(), install: vi.fn() }));
vi.mock("../src/utils/browser-install.js", () => ({
  chromiumStatus: fixture.status,
  installChromium: fixture.install,
  chromiumReady: (status: { headless: string; visible: boolean }) => status.headless === "present" && status.visible,
  dependencyRepairHint: () => "fixture dependency needs repair",
  BROWSER_REPAIR_COMMAND: "fixture repair",
}));

// Every CLI route here is inert: no browser, installer, credentials, network or real config.
const ready = { headless: "present", visible: true };
const missing = { headless: "missing", visible: false };
const success = "Chromium is installed and a headless launch and close succeeded.";
const retry = "Browser repair failed. Run: fixture repair";
const cannotLaunch = "Chromium could not launch. Check operating system permissions and browser system dependencies, then run repair again.";
const originalArgv = process.argv;
const originalExit = process.exitCode;
const error = () => new Error("fixture detail must not be echoed");

beforeEach(() => {
  fixture.status.mockReset();
  fixture.install.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
});
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExit;
  vi.restoreAllMocks();
});

async function run(flags: string[], exit: number, statusCount: number, installCount: number, stderr: string[], stdout: string[]) {
  process.argv = ["node", "repair-fixture.js", "repair", ...flags];
  await main();
  expect(process.exitCode).toBe(exit);
  expect(fixture.status.mock.calls).toEqual(Array.from({ length: statusCount }, () => []));
  expect(fixture.install.mock.calls).toEqual(Array.from({ length: installCount }, () => []));
  expect(vi.mocked(console.error).mock.calls).toEqual(stderr.map(line => [line]));
  expect(vi.mocked(console.log).mock.calls).toEqual(stdout.map(line => [line]));
}

function json(ok: boolean, message: string) {
  return JSON.stringify({ ok, message });
}

describe("repair CLI result contract", () => {
  it("emits JSON when the first browser probe rejects", async () => {
    fixture.status.mockRejectedValue(error());
    await run(["--json"], 1, 1, 0, [retry], [json(false, retry)]);
  });

  it("emits JSON when the installer rejects", async () => {
    fixture.status.mockResolvedValue(missing);
    fixture.install.mockRejectedValue(error());
    await run(["--json"], 1, 1, 1, [retry], [json(false, retry)]);
  });

  it("emits JSON when the post-install browser probe rejects", async () => {
    fixture.status.mockResolvedValueOnce(missing).mockRejectedValueOnce(error());
    fixture.install.mockResolvedValue({ ok: true });
    await run(["--json"], 1, 2, 1, [retry], [json(false, retry)]);
  });

  it("keeps the existing plain-mode unexpected failure output", async () => {
    fixture.status.mockRejectedValue(error());
    await run([], 1, 1, 0, [retry], []);
  });

  it("prints one successful result for an already ready browser", async () => {
    fixture.status.mockResolvedValue(ready);
    await run(["--json"], 0, 1, 0, [], [json(true, success)]);
  });

  it("prints one successful result after an installer and second probe", async () => {
    fixture.status.mockResolvedValueOnce(missing).mockResolvedValueOnce(ready);
    fixture.install.mockResolvedValue({ ok: true });
    await run(["--json"], 0, 2, 1, [], [json(true, success)]);
  });

  it("keeps the installer-reported unsuccessful JSON result", async () => {
    fixture.status.mockResolvedValue(missing);
    fixture.install.mockResolvedValue({ ok: false, message: "fixture install failed." });
    await run(["--json"], 1, 1, 1, [], [json(false, "fixture install failed. Retry with fixture repair")]);
  });

  it("keeps dependency-missing JSON distinct without installing", async () => {
    fixture.status.mockResolvedValue({ headless: "dependency_missing", visible: false });
    await run(["--json"], 1, 1, 0, [], [json(false, "fixture dependency needs repair")]);
  });

  it("keeps a blocked launch unsuccessful without installing", async () => {
    fixture.status.mockResolvedValue({ headless: "unknown", visible: true });
    await run(["--json"], 1, 1, 0, [], [json(false, cannotLaunch)]);
  });

  it("keeps invalid arguments as stderr-only usage before any probe", async () => {
    await run(["--json", "--other"], 2, 0, 0, ["Usage: brightspace-mcp-server repair [--json]"], []);
  });

  it("keeps plain successful output", async () => {
    fixture.status.mockResolvedValue(ready);
    await run([], 0, 1, 0, [], [success]);
  });

  it("keeps plain returned failure output", async () => {
    fixture.status.mockResolvedValue({ headless: "unknown", visible: true });
    await run([], 1, 1, 0, [], [cannotLaunch]);
  });
});
