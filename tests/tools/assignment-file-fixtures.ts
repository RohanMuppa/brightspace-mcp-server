import { expect, vi } from "vitest";
import type { registerGetAssignmentFiles } from "../../src/tools/get-assignment-files.js";
import { captureTool, le } from "./course-tool-fixtures.js";
import { CHUNKS_AT_CAP, type oversizeBody } from "./oversize-body.js";

export const attachment = (FileId: number, FileName: string, Size = 1024) => ({ FileId, FileName, Size });
export type ReadOptions = { size?: number; maxChars?: number; extractText?: boolean };
export type FileBody = Buffer | ReadableStream<Uint8Array>;

export function attachmentTool(
  register: typeof registerGetAssignmentFiles,
  { baseUrl, streamHeaders }: { baseUrl?: string; streamHeaders?: HeadersInit } = {}
) {
  return (listing: unknown, file: FileBody = Buffer.alloc(0)) => {
    const rawRequested: string[] = [];
    const apiClient = {
      le,
      get: vi.fn(async () => listing),
      getRaw: vi.fn(async (path: string) => {
        rawRequested.push(path);
        if (file instanceof ReadableStream) {
          return new Response(file, { headers: streamHeaders });
        }
        return new Response(new Uint8Array(file));
      }),
    };
    const { call } = captureTool(server => register(server, apiClient as any, baseUrl));
    return { call, rawRequested };
  };
}

export function checkOversize(state: ReturnType<typeof oversizeBody>["state"]) {
  expect(state.cancelled).toBe(true);
  expect(state.pulled).toBeLessThanOrEqual(CHUNKS_AT_CAP + 2);
  expect(state.pulled).toBeLessThan(state.totalChunks);
}

