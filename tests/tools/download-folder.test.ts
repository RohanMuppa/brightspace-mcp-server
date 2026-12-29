import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { resultErrorKind } from "../../src/utils/error-kind.js";

const mocked = vi.hoisted(() => ({
  stat: vi.fn(),
  destination: vi.fn(),
}));
vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof import("node:fs/promises")>(),
  stat: mocked.stat,
}));
vi.mock("../../src/utils/sensitive-paths.js", async (original) => ({
  ...await original<typeof import("../../src/utils/sensitive-paths.js")>(),
  sensitiveDestination: mocked.destination,
}));
const { folderProblem } = await import("../../src/tools/download-folder.js");

const dir = path.resolve("fictional-download-folder");
const failure = (code: string) => Object.assign(new Error("synthetic stat detail not for tool output"), { code });
const refusal = (text: string) => ({ content: [{ type: "text", text }], isError: true });

beforeEach(() => {
  mocked.stat.mockReset();
  mocked.destination.mockReset().mockResolvedValue(null);
});

function expectRefusal(response: unknown, text: string) {
  expect(JSON.stringify(response)).toBe(JSON.stringify(refusal(text)));
  expect(resultErrorKind(response)).toBe("destination");
}

it.each([
  ["EACCES", "Could not access the download directory. Choose an existing directory you have permission to access."],
  ["EPERM", "Could not access the download directory. Choose an existing directory you have permission to access."],
  ["ENOTDIR", "Part of the download path is not a directory. Choose an existing directory."],
])("reports a safe destination error for %s", async (code, message) => {
  const error = failure(code);
  mocked.stat.mockRejectedValueOnce(error);
  const outcome = await folderProblem(dir, "download", true, true).then(
    response => ({ status: "returned" as const, response }),
    caught => ({ status: "threw" as const, caught }),
  );

  if (outcome.status === "threw") expect(outcome.caught).toBe(error);
  expect(mocked.stat.mock.calls).toEqual([[dir]]);
  expect(mocked.destination).not.toHaveBeenCalled();
  expect(outcome.status).toBe("returned");
  if (outcome.status === "returned") expectRefusal(outcome.response, message);
});

it("preserves missing, non-directory, valid, and optional-folder preflight", async () => {
  mocked.stat.mockRejectedValueOnce(failure("ENOENT"));
  expectRefusal(await folderProblem(dir, "download", true, true),
    `Download directory does not exist: ${dir}. Create it, then retry, or choose an existing directory.`);
  expect(mocked.destination).not.toHaveBeenCalled();

  mocked.stat.mockResolvedValueOnce({ isDirectory: () => false });
  expectRefusal(await folderProblem(dir, "submission", true, true), `downloadPath is not a directory: ${dir}`);
  expect(mocked.destination).not.toHaveBeenCalled();

  mocked.stat.mockResolvedValueOnce({ isDirectory: () => true });
  expect(await folderProblem(dir, "download", true, true)).toBeNull();
  expect(mocked.stat.mock.calls).toEqual([[dir], [dir], [dir]]);
  expect(mocked.destination.mock.calls).toEqual([[dir]]);
  expect(mocked.stat.mock.invocationCallOrder[2]).toBeLessThan(mocked.destination.mock.invocationCallOrder[0]);

  mocked.stat.mockClear();
  mocked.destination.mockClear();
  expect(await folderProblem(dir, "calendar", false)).toBeNull();
  expect(mocked.stat).not.toHaveBeenCalled();
  expect(mocked.destination.mock.calls).toEqual([[dir]]);
});

it("still throws an unrelated stat error for normal sanitization", async () => {
  const error = failure("EIO");
  mocked.stat.mockRejectedValueOnce(error);
  await expect(folderProblem(dir, "download", true, true)).rejects.toBe(error);
  expect(mocked.stat.mock.calls).toEqual([[dir]]);
  expect(mocked.destination).not.toHaveBeenCalled();
});
