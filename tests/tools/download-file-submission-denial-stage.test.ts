import { expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ApiError, CredentialRejectedError, NetworkError, RateLimitError } from "../../src/api/index.js";
import { registerDownloadFile } from "../../src/tools/download-file.js";
import { createMcpServer, type ServerRuntime } from "../../src/server.js";
import { startHttpServer } from "../../src/http-server.js";
import { CallDiagnostic } from "../../src/utils/diagnostics.js";
import { trackToolActivity } from "../../src/utils/dev-activity.js";
import { resultErrorKind } from "../../src/utils/error-kind.js";
import { AUTH_COMMAND } from "../../src/utils/commands.js";
import { captureTool, le } from "./tool-fixtures.js";
import { authConfig } from "./mcp-fixtures.js";

vi.mock("../../src/utils/update-checker.js", () => ({ getUpdateNotice: vi.fn(() => null) }));

const courseId = 101;
const folderId = 55;
const fileId = 22;
const own = { courseId, folderId, fileId };
const listPath = le(courseId, "/dropbox/folders/55/submissions/mysubmissions/");
const filePath = le(courseId, "/dropbox/folders/55/submissions/901/files/22");
const listTrace = [["get", listPath]];
const rawTrace = [...listTrace, ["getRaw", filePath]];
const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(256)]);
const file = { FileId: fileId, FileName: "synthetic.jpg", Size: bytes.length };
const listed = [
  { Id: 900, Files: [{ FileId: 11, FileName: "earlier.jpg", Size: bytes.length }] },
  { Id: 901, Files: [file] },
];
const denied = "Access denied. You may not have permission to access this resource.";
const listMessage = "Brightspace denied the request to list your submissions. The requested file could not be checked.";
const fileMessage = "Brightspace listed the requested submission file but denied the request to download it. No file was saved or returned.";
const denialDetail = (stage: "submissionList" | "submissionFile") => JSON.stringify({
  status: 403, stage, message: stage === "submissionList" ? listMessage : fileMessage,
});
const errorWire = (message: string) => JSON.stringify({ content: [{ type: "text", text: message }], isError: true });
const refusal = (status: number, p: string) => new ApiError(status, p, "Synthetic refusal", "Synthetic response body");
const attachmentList = le(courseId, "/dropbox/folders/");
const attachmentRaw = le(courseId, "/dropbox/folders/55/attachments/22");
const newsList = le(courseId, "/news/8");
const newsRaw = le(courseId, "/news/8/attachments/22");
type Shape = {
  list?: unknown; listError?: unknown; rawError?: unknown;
  routeError?: unknown; responseError?: unknown;
};
function fake(shape: Shape = {}) {
  const requested: unknown[][] = [];
  const api = {
    origin: "https://school.example",
    le(id: number, part: string) {
      const route = le(id, part);
      if (shape.routeError && route === filePath) throw shape.routeError;
      return route;
    },
    async get(...args: [string, ...unknown[]]) {
      requested.push(["get", ...args]);
      const [route] = args;
      if (![listPath, attachmentList, newsList].includes(route)) throw new Error("Unexpected list request");
      if (shape.listError) throw shape.listError;
      if (route === attachmentList) return [{ Id: folderId, IsHidden: false, Attachments: [file] }];
      if (route === newsList) return { Attachments: [file] };
      return shape.list === undefined ? listed : shape.list;
    },
    async getRaw(...args: [string, ...unknown[]]) {
      requested.push(["getRaw", ...args]);
      if (![filePath, attachmentRaw, newsRaw].includes(args[0])) throw new Error("Unexpected file request");
      if (shape.rawError) throw shape.rawError;
      const response = new Response(Uint8Array.from(bytes), { headers: { "Content-Length": String(bytes.length) } });
      if (shape.responseError) Object.defineProperty(response, "headers", { get() { throw shape.responseError; } });
      return response;
    },
    async getPage(...args: unknown[]) { requested.push(["getPage", ...args]); throw new Error("Unexpected page request"); },
    async getPageRaw(...args: unknown[]) { requested.push(["getPageRaw", ...args]); throw new Error("Unexpected page request"); },
  };
  return { api, requested };
}

async function direct(shape: Shape = {}, args: object = own) {
  const { api, requested } = fake(shape);
  const reasons: string[] = [];
  const { call } = captureTool(server => {
    trackToolActivity(server, () => {
      const diagnostic = new CallDiagnostic("download_file", row =>
        reasons.push([row.stage, row.reason, row.outcome].join("/")));
      return { diagnostic, finish: (outcome: "success" | "error", _ms: number, kind: unknown) =>
        diagnostic.finish(outcome, kind) } as never;
    });
    registerDownloadFile(server, api as never);
  });
  const result = await call(args);
  return { result, requested, reasons, kind: resultErrorKind(result) };
}

async function inDirectory<T>(use: (directory: string) => Promise<T>): Promise<T> {
  const parent = await mkdtemp(join(tmpdir(), "own-submission-stage-"));
  const directory = join(parent, "files");
  try {
    await mkdir(directory);
    return await use(directory);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

function expectLegacy(result: Awaited<ReturnType<typeof direct>>, message: string,
  kind: string, reason: string, requested: unknown[][]) {
  expect(JSON.stringify(result.result)).toBe(errorWire(message));
  expect(result.kind).toBe(kind);
  expect(result.reasons).toEqual([reason]);
  expect(result.requested).toEqual(requested);
}

it("distinguishes a denied own-submission list from a denied listed-file download without changing the original error", async () => {
  const observed: string[] = [];
  await inDirectory(async directory => {
    for (const args of [own, { ...own, source: "submission", downloadPath: directory }]) {
      for (const stage of ["submissionList", "submissionFile"] as const) {
        const list = stage === "submissionList";
        const shape = list ? { listError: refusal(403, listPath) } : { rawError: refusal(403, filePath) };
        const actual = await direct(shape, args);
        expect(JSON.stringify({ ...actual.result, content: actual.result.content.slice(0, 1) })).toBe(errorWire(denied));
        expect(actual.kind).toBe("permission");
        expect(actual.reasons).toEqual([list ? "metadata/permission/error" : "fetch/permission/error"]);
        expect(actual.requested).toEqual(list ? listTrace : rawTrace);
        expect(await readdir(directory)).toEqual([]);
        const detail = actual.result.content[1];
        observed.push(actual.result.content.length === 1 ? "absent"
          : actual.result.content.length === 2 && detail.type === "text" && detail.text === denialDetail(stage)
            ? stage : "unexpected");
      }
    }
  });
  expect(observed.join("|")).toBe("submissionList|submissionFile|submissionList|submissionFile");
});

it("retains successful later-submission image and disk results from flat and nested listings", async () => {
  await inDirectory(async directory => {
    const inline = await direct();
    expect(inline.requested).toEqual(rawTrace);
    expect(JSON.stringify(inline.result)).toBe(JSON.stringify({ content: [
      { type: "text", text: JSON.stringify({ mode: "inline", filename: file.FileName, originalFilename: file.FileName,
        mimeType: "image/jpeg", size: bytes.length, representation: "image" }) },
      { type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" },
    ] }));
    const saved = await direct({ list: { Objects: [{ Submissions: listed }] } }, {
      ...own, source: "submission", downloadPath: directory, customFilename: "saved.jpg",
    });
    const savedPath = join(directory, "saved.jpg");
    expect(saved.requested).toEqual(rawTrace);
    expect(JSON.stringify(saved.result)).toBe(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({
      mode: "disk", success: true, filePath: savedPath, fileSize: bytes.length, mimeType: "image/jpeg",
      originalFilename: file.FileName, message: "File downloaded successfully to " + savedPath,
    }) }] }));
    expect(await readFile(savedPath)).toEqual(bytes);
    expect(await readdir(directory)).toEqual(["saved.jpg"]);
  });
});

it("retains actual empty lists, missing files and listed-size refusals without a raw request", async () => {
  for (const shape of [[], { Objects: [] }]) {
    const actual = await direct({ list: shape });
    expectLegacy(actual, "No submissions found for this assignment. Upload a submission first.", "notFound",
      "metadata/notFound/error", listTrace);
  }
  expectLegacy(await direct({ list: [{ Id: 901 }] }),
    "File ID 22 not found: there are no files in the submission(s) for this assignment.", "notFound",
    "metadata/notFound/error", listTrace);
  expectLegacy(await direct({ list: listed.slice(0, 1) }),
    "File ID 22 not found in submission. Available files: earlier.jpg (ID: 11)", "notFound",
    "metadata/notFound/error", listTrace);
  expectLegacy(await direct({ list: [{ Id: 901, Files: [{ ...file, Size: 11 * 1024 * 1024 }] }] }),
    "File too large for inline delivery (maximum 10 MB). Ask the user where to save it, then retry " +
    "download_file with the same arguments and an absolute downloadPath to an existing folder on " +
    "the server. Disk downloads support up to 2 GB.", "rejectedFile", "metadata/tooLarge/error", listTrace);
});

it("retains non-403 HTTP, credential, throttling, network and untyped failures at each request", async () => {
  for (const list of [true, false]) {
    const endpoint = list ? listPath : filePath;
    const observedStage = list ? "metadata" : "fetch";
    const requested = list ? listTrace : rawTrace;
    const cases = [
      [refusal(404, endpoint), "Resource not found. The course or item may not exist, or you may not have access.", "notFound", "notFound"],
      [refusal(500, endpoint), "An unexpected error occurred. Please try again.", "http", "serverError"],
      [refusal(401, endpoint), "Authentication expired. Auto-reauthentication was attempted but failed. " +
        "Please run `" + AUTH_COMMAND + "` in your terminal, then try again.", "auth", "auth"],
      [new CredentialRejectedError(endpoint, "Synthetic rejected credential guidance"), "Synthetic rejected credential guidance", "auth", "auth"],
      [new RateLimitError(endpoint), "Rate limited by Brightspace. Please wait a moment and try again.", "rateLimited", "rateLimited"],
      [new NetworkError("Synthetic unavailable connection"), "Could not connect to Brightspace. Check your internet connection.", "transport", "transport"],
      [Object.assign(new Error("Synthetic untyped 403"), { status: 403 }), "An unexpected error occurred. Please try again.", "unknown", "unknown"],
    ] as const;
    for (const [error, message, kind, reason] of cases) {
      const actual = await direct(list ? { listError: error } : { rawError: error });
      expectLegacy(actual, message, kind, observedStage + "/" + reason + "/error", requested);
    }
  }
});

it("keeps other attachment refusals and a typed 403 outside the two requests unchanged", async () => {
  for (const target of [
    { args: { ...own, source: "assignmentAttachment" }, list: attachmentList, raw: attachmentRaw },
    { args: { courseId, newsId: 8, fileId }, list: newsList, raw: newsRaw },
  ]) {
    expectLegacy(await direct({ listError: refusal(403, target.list) }, target.args),
      denied, "permission", "metadata/permission/error", [["get", target.list]]);
    expectLegacy(await direct({ rawError: refusal(403, target.raw) }, target.args),
      denied, "permission", "fetch/permission/error", [["get", target.list], ["getRaw", target.raw]]);
  }
  expectLegacy(await direct({ routeError: refusal(403, filePath) }), denied, "permission",
    "metadata/permission/error", listTrace);
  expectLegacy(await direct({ responseError: refusal(403, filePath) }), denied, "permission",
    "fetch/permission/error", rawTrace);
  const wrapper = { get Objects() { throw refusal(403, listPath); } };
  expectLegacy(await direct({ list: wrapper }), denied, "permission", "metadata/permission/error", listTrace);
});

it("serves each stage's same registered answer on legacy and 2026-07-28 MCP clients", async () => {
  await inDirectory(async directory => {
    for (const list of [true, false]) {
      const shape = list ? { listError: refusal(403, listPath) } : { rawError: refusal(403, filePath) };
      const registered = await direct(shape);
      const makeRuntime = () => {
        const { api, requested } = fake(shape);
        const runtime = { config: authConfig(directory), version: "0.0.0-test", apiClient: api,
          tokenManager: {}, authRunner: {} } as unknown as ServerRuntime;
        return { runtime, requested };
      };
      const legacy = makeRuntime();
      const legacyServer = createMcpServer(legacy.runtime);
      const legacyClient = new Client({ name: "stage-contract", version: "1" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await Promise.all([legacyServer.connect(serverTransport), legacyClient.connect(clientTransport)]);
        expect(legacyClient.getNegotiatedProtocolVersion()).toBe("2025-11-25");
        const response = await legacyClient.callTool({ name: "download_file", arguments: own });
        expect(response).toEqual(registered.result);
        expect(legacy.requested).toEqual(registered.requested);
      } finally {
        await legacyClient.close();
        await legacyServer.close();
      }
      const modern = makeRuntime();
      const TOKEN = "t".repeat(40);
      const running = await startHttpServer({ runtime: modern.runtime, token: TOKEN, port: 0 });
      const modernClient = new Client({ name: "stage-contract", version: "1" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } });
      try {
        await modernClient.connect(new StreamableHTTPClientTransport(new URL(running.url),
          { requestInit: { headers: { Authorization: "Bearer " + TOKEN } } }));
        expect(modernClient.getNegotiatedProtocolVersion()).toBe("2026-07-28");
        const { _meta, ...response } = await modernClient.callTool({ name: "download_file", arguments: own });
        expect(_meta).toEqual({ "io.modelcontextprotocol/serverInfo": expect.objectContaining({ name: "brightspace" }) });
        expect(response).toEqual(registered.result);
        expect(modern.requested).toEqual(registered.requested);
      } finally {
        await modernClient.close();
        await running.close();
      }
    }
    expect(await readdir(directory)).toEqual([]);
  });
});
