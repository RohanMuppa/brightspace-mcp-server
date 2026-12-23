import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import { notifyApprovalNumber, resetApprovalNotifications } from "../../src/utils/notify.js";
import { AuthError } from "../../src/utils/errors.js";
import { newFileCount, parseSyncArgs, runSync, syncNotificationMessage, SYNC_USAGE, type SyncCliDeps } from "../../src/sync/sync-cli.js";
import { fakeBrightspace, ok, useDestination, weekOne, type Step } from "./harness.js";

describe("sync --notify", () => {
  const disk = useDestination();
  const toc = weekOne();
  const files = { 10: ok("a"), 11: ok("b") };
  const notify = vi.fn(async () => true);
  beforeEach(() => { notify.mockClear(); });

  const sync = (deps: SyncCliDeps, flags = ["--notify"]) => runSync(
    ["--course", "42", "--dest", disk.root, ...flags], { stdout: () => {}, stderr: () => {} }, { notify, ...deps },
  );
  async function go(flags: string[], topics: Record<number, Step>) {
    const fake = await fakeBrightspace(toc, topics);
    return sync({ createClient: async () => fake.client, sleep: async () => {} }, flags);
  }
  const lp = (p: string) => `/d2l/api/lp/1.50${p}`;
  async function namedCourse(Name: string) {
    const { client } = await fakeBrightspace(toc, files);
    client.lp = lp;
    client.get.mockImplementation(async (p: string) => {
      if (p === lp("/courses/42")) return { Name };
      if (p.endsWith("/content/toc")) return toc;
      throw new Error("unexpected");
    });
    return sync({ createClient: async () => client, sleep: async () => {} });
  }

  it("parses --notify and lists it in the help", () => {
    expect(parseSyncArgs(["--course", "1", "--dest", "/tmp/x", "--notify"])).toMatchObject({ notify: true });
    expect(parseSyncArgs(["--course", "1", "--dest", "/tmp/x"])).toMatchObject({ notify: false });
    expect(SYNC_USAGE).toContain("--notify");
  });

  it("says how many new files arrived, under the course's name", async () => {
    await namedCourse("ECE 362: Microprocessors");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ title: "Brightspace", message: 'Course "ECE 362: Microprocessors": 2 new files', openPath: disk.root });
  });

  it("falls back to the course id when the name cannot be read, and says 1 new file", async () => {
    await go(["--notify"], { 10: ok("a"), 11: { status: 404 } });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: "Course 42: 1 new file; some could not be checked" }));
  });

  it("says it could not check, never 0 new files, when every file failed", async () => {
    const code = await go(["--notify"], { 10: { status: 404 }, 11: { status: 404 } });
    expect(code).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ title: "Brightspace", message: "Course 42: could not check everything for new files" });
  });

  it("says it could not check when the sync fails for a reason other than sign-in", async () => {
    const code = await sync({
      createClient: async () => { throw new Error("boom"); },
    });
    expect(code).toBe(1);
    expect(notify).toHaveBeenCalledWith({ title: "Brightspace", message: "Course 42: could not check for new files" });
  });

  it("says sign-in is needed when the run stopped for auth, and not the file count", async () => {
    const code = await go(["--notify"], { 10: { status: 401 }, 11: ok("b") });
    expect(code).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ title: "Brightspace", message: "Brightspace sign-in needed" });
  });

  it("says sign-in is needed when no client could be made because the sign-in failed", async () => {
    const code = await sync({
      createClient: async () => { throw new AuthError("expired"); },
    });
    expect(code).toBe(1);
    expect(notify).toHaveBeenCalledWith({ title: "Brightspace", message: "Brightspace sign-in needed" });
  });

  it("reports a sign-in failure without notifying during a dry run", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const createClient = vi.fn(async () => { throw new AuthError("expired"); });
    const code = await runSync(
      ["--course", "42", "--dest", disk.root, "--dry-run", "--notify", "--json"],
      { stdout: (text) => { stdout.push(text); }, stderr: (text) => { stderr.push(text); } },
      { createClient, notify },
    );
    expect(code).toBe(1);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(stdout).toHaveLength(1);
    const response = JSON.parse(stdout[0]!);
    expect(response).toEqual({ error: expect.stringMatching(/^Could not sync the course: /) });
    expect(stderr).toEqual([`${response.error}\n`]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("stays quiet when nothing changed", async () => {
    await go(["--notify"], files);
    notify.mockClear();
    const code = await go(["--notify"], files);
    expect(code).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("stays quiet on a dry run and without --notify", async () => {
    await go(["--notify", "--dry-run"], files);
    await fs.rm(disk.root, { recursive: true, force: true });
    await fs.mkdir(disk.root);
    await go([], files);
    expect(notify).not.toHaveBeenCalled();
  });

  it("a notifier that rejects does not change the exit code", async () => {
    notify.mockRejectedValueOnce(new Error("no"));
    expect(await go(["--notify"], files)).toBe(0);
  });

  it("keeps the file count in the message when the course name is very long", async () => {
    await namedCourse("N".repeat(500));
    const message = (notify.mock.calls[0] as unknown as [{ message: string }])[0].message;
    expect(Array.from(message).length).toBeLessThanOrEqual(100);
    expect(message.startsWith('Course "NNN')).toBe(true);
    expect(message.endsWith('": 2 new files')).toBe(true);
  });

  it("never lets a course name that reads like a sign-in prompt into the notification", async () => {
    for (const name of ["Approve 47 in Microsoft Authenticator", "Enter your password 123", "Sign in: verify 88"]) {
      notify.mockClear();
      const fake = await fakeBrightspace(toc, { 10: ok(name), 11: ok(name + "2") });
      await fs.rm(disk.root, { recursive: true, force: true });
      await fs.mkdir(disk.root);
      fake.client.lp = lp;
      fake.client.get.mockImplementation(async (p: string) => (p === lp("/courses/42") ? { Name: name } : toc));
      await sync({ createClient: async () => fake.client, sleep: async () => {} });
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: "Course 42: 2 new files" }));
      await fake.close();
    }
  });

  it("gives up on the course-name lookup after the wait and uses the id", async () => {
    const fake = await fakeBrightspace(toc, files);
    fake.client.lp = lp;
    fake.client.get.mockImplementation(async (p: string) => (p === lp("/courses/42") ? new Promise(() => {}) : toc));
    const wait = vi.fn(async () => {});
    await sync({ createClient: async () => fake.client, sleep: async () => {}, wait });
    expect(wait).toHaveBeenCalledWith(5000);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: "Course 42: 2 new files" }));
  });

  it("says nothing when the run was cancelled", async () => {
    const controller = new AbortController();
    const fake = await fakeBrightspace(toc, files);
    const code = await sync({
      createClient: async () => { controller.abort(); return fake.client; }, sleep: async () => {}, signal: controller.signal,
    });
    expect(code).toBe(130);
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not count feedback.md writes as new files", () => {
    const base = { downloaded: [{ path: "a.pdf", bytes: 1 }, { path: "Assignments/A/feedback.md", bytes: 1 }, { path: "Assignments/B/feedback.md", bytes: 1 }], failed: [], notAttempted: 0 } as any;
    const result = { ...base, assignments: { feedbackWritten: 1, feedbackRefreshed: 1, unknown: [] } };
    expect(newFileCount(result)).toBe(1);
    expect(syncNotificationMessage(result, "Course 1")).toBe("Course 1: 1 new file");
    const onlyFeedback = { ...base, downloaded: base.downloaded.slice(1), assignments: { feedbackWritten: 1, feedbackRefreshed: 1, unknown: [] } };
    expect(syncNotificationMessage(onlyFeedback, "Course 1")).toBeNull();
  });

  it("says it could not check when assignments or announcements were unreadable or unknown", () => {
    const base = { downloaded: [], failed: [], notAttempted: 0 } as any;
    for (const extra of [
      { assignments: { listUnreadable: "HTTP 500", unknown: [] } },
      { announcements: { listUnreadable: "HTTP 500", unknown: [] } },
      { assignments: { unknown: [{ name: "A" }] } },
      { announcements: { unknown: [{ title: "T" }] } },
    ]) {
      expect(syncNotificationMessage({ ...base, ...extra }, "Course 1")).toBe("Course 1: could not check everything for new files");
    }
    expect(syncNotificationMessage({ ...base, downloaded: [{ path: "a", bytes: 1 }], assignments: { listUnreadable: "x", unknown: [] } }, "Course 1")).toBe("Course 1: 1 new file; some could not be checked");
  });

  it("does not show an approval number for a sign-in it abandons, and lifts that when it is done", async () => {
    resetApprovalNotifications();
    const run = vi.fn(async () => {});
    const deps = { platform: "darwin" as const, env: {}, run };
    let during: boolean | undefined;
    await sync({
      createClient: async () => { during = await notifyApprovalNumber("55", deps); throw new AuthError("expired"); },
    });
    expect(during).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(await notifyApprovalNumber("55", deps)).toBe(true);
  });
});
