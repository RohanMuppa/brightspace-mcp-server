import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import type { ServerRuntime } from "../../src/server.js";
import type { AppConfig } from "../../src/types/index.js";

/**
 * The fake runtime and helpers the contract tests share: a Brightspace API
 * answering from fixed data and a sign-in that always fails, so nothing needs
 * a browser, a network or a real clock. The normalisations that apply are
 * listed at the top of mcp-surface.test.ts.
 */

export const NOW = new Date("2026-11-28T12:00:00.000Z");
export const SNAPSHOTS = join(__dirname, "__snapshots__");

/** Snapshot text: key order is the server's own, newline is always \n (see .gitattributes). */
export const render = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

export const sortedByName = <T extends { name: string }>(items: T[]) =>
  [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

export const sessionDir = mkdtempSync(join(tmpdir(), "mcp-surface-"));

const config: AppConfig = {
  baseUrl: "https://school.example",
  sessionDir,
  tokenTtl: 3600,
  headless: true,
  username: "student42",
  password: "hunter2-secret",
  courseFilter: { activeOnly: true },
};

const enrollment = (id: number, name: string, code: string) => ({
  OrgUnit: { Id: id, Name: name, Code: code },
  Access: {
    ClasslistRoleName: "Student",
    IsActive: true,
    CanAccess: true,
    StartDate: "2026-08-24T04:00:00.000Z",
    EndDate: "2027-01-01T04:59:00.000Z",
    LastAccessed: null,
  },
});

const finalExam = {
  CalendarEventId: 51,
  Title: "Final Exam",
  Description: null,
  StartDateTime: "2026-12-10T15:00:00.000Z",
  EndDateTime: "2026-12-10T17:00:00.000Z",
  LocationName: "Room 101",
  AssociatedEntity: null,
};

/** The Brightspace API, answering from fixed data. Unknown routes are an empty list. */
const fakeApi = {
  lp: (path: string) => `/lp${path}`,
  le: (courseId: number, path: string) => `/le/${courseId}${path}`,
  leGlobal: (path: string) => `/le${path}`,
  stats: () => ({
    statusClasses: { "2xx": 0, "401": 0, "403": 0, "404": 0, "429": 0, "5xx": 0, other: 0 },
    networkErrors: 0,
    cacheHits: 0,
    cacheMisses: 0,
    coalescedJoins: 0,
    tokenRefreshes: 0,
  }),
  get: async (path: string) => {
    if (path.startsWith("/lp/enrollments/myenrollments/")) {
      return {
        Items: [enrollment(1001, "Calculus II", "MA162"), enrollment(1002, "Organic Chemistry", "CH261")],
        PagingInfo: { HasMoreItems: false, Bookmark: null },
      };
    }
    if (path === "/le/1001/dropbox/folders/") {
      return [
        { Id: 11, Name: "Problem Set 9", DueDate: "2026-12-01T05:00:00.000Z", IsHidden: false, GroupTypeId: null },
      ];
    }
    if (path === "/le/1001/quizzes/") {
      return {
        Objects: [
          { QuizId: 21, Name: "Quiz 7", StartDate: null, EndDate: "2026-12-02T05:00:00.000Z", DueDate: null, IsActive: true },
        ],
        Next: null,
      };
    }
    if (path === "/le/1002/discussions/forums/") {
      return [{ ForumId: 31, Name: "Lab Forum", IsHidden: false }];
    }
    if (path === "/le/1002/discussions/forums/31/topics/") {
      return [{ TopicId: 41, Name: "Week 13 Reflection", DueDate: "2026-12-03T05:00:00.000Z", IsHidden: false }];
    }
    if (path.startsWith("/le/1002/calendar/events/myEvents/")) {
      return { Objects: [finalExam], Next: null };
    }
    // The all-courses feed: the events of the courses named in orgUnitIdsCSV, each tagged with its course.
    if (path.startsWith("/le/calendar/events/myEvents/")) {
      const asked = new URLSearchParams(path.split("?")[1]).get("orgUnitIdsCSV")?.split(",") ?? [];
      return { Objects: asked.includes("1002") ? [{ ...finalExam, OrgUnitId: 1002 }] : [], Next: null };
    }
    return { Objects: [], Items: [], Next: null };
  },
};

/** Sign-in runner that always ends in a failure answer, so sign_in never needs a browser. */
const fakeRunner = {
  run: async () => {
    throw new AuthProcessError("failed", "The school's sign-in page did not respond.");
  },
  busy: () => false,
  requestVisibleBrowser: () => undefined,
};

export const runtime = {
  config,
  version: "0.0.0-contract",
  // No saved session, so sign_in has to try.
  tokenManager: { getToken: async () => null, isValid: () => false },
  apiClient: fakeApi,
  authRunner: fakeRunner,
} as unknown as ServerRuntime;

/** Text content blocks of a tool answer, parsed where they are JSON. */
export function answer(result: { content?: unknown; isError?: boolean; [key: string]: unknown }) {
  const { content, ...rest } = result;
  return {
    ...rest,
    content: (content as Array<{ type: string; text?: string }>).map((block) => {
      if (block.type !== "text" || block.text === undefined) return block;
      try {
        return { ...block, text: JSON.parse(block.text) as unknown };
      } catch {
        return block;
      }
    }),
  };
}

/** A call that may come back as an error answer or as a protocol error; both are frozen. */
export async function settle(call: () => Promise<any>) {
  try {
    return { answer: answer(await call()) };
  } catch (error) {
    const { code, message } = error as { code?: number; message?: string };
    return { protocolError: { code, message } };
  }
}
