import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import { syncCourse, type SyncOptions } from "../../src/sync/course-sync.js";
import { SyncManifest } from "../../src/sync/manifest.js";
import { summarizeSync } from "../../src/sync/summary.js";
import { expectContains, listTree, ok } from "./harness.js";
import { cancelAfterDownload, markManifestTime, news, NEWS, route, status, useCourse, type Extras } from "./extras-harness.js";

const course = useCourse({ includeAnnouncementFiles: true });
const { disk } = course;
const run = (routes: Extras["routes"], files: Extras["files"], options?: Partial<SyncOptions>) =>
  course.run({ routes, files }, options);
const attachment = (newsId: number, fileId: number) => route(`/news/${newsId}/attachments/${fileId}`);

describe("full course pull: announcement attachments", () => {
  it("saves each announcement's attachments under a dated folder and records them", async () => {
    const result = await run(
      { [NEWS]: [news(8, "Week 1 slides", [{ FileId: 41, FileName: "Slides.pdf" }, { FileId: 42, FileName: "Notes.pdf" }]), news(9, "No files", [])] },
      { [attachment(8, 41)]: ok("a"), [attachment(8, 42)]: ok("b") }
    );
    expect(await listTree(disk.root)).toEqual([
      "Announcements/",
      "Announcements/2026-10-01 Week 1 slides/",
      "Announcements/2026-10-01 Week 1 slides/Notes.pdf",
      "Announcements/2026-10-01 Week 1 slides/Slides.pdf",
    ]);
    expect(result.announcements).toMatchObject({ read: 2, withFiles: 1, filesDownloaded: 2, unknown: [] });
    expect(result.assignments).toBeUndefined();
    const record = (await SyncManifest.load(disk.root)).findAnnouncement(42, 8)!;
    expect(record.dir).toBe("Announcements/2026-10-01 Week 1 slides");
    expect(Object.keys(record.files).sort()).toEqual(["41", "42"]);
  });

  it("skips drafts and does not look for files on them", async () => {
    const result = await run({ [NEWS]: [news(8, "Draft", [{ FileId: 41, FileName: "A.pdf" }], { IsPublished: false })] }, { [attachment(8, 41)]: ok() });
    expect(result.announcements).toMatchObject({ read: 0, withFiles: 0 });
    expect(await listTree(disk.root)).toEqual([]);
  });

  it("reports an unreadable list, and never says there are no announcements", async () => {
    const result = await run({ [NEWS]: status(403) }, {});
    expect(result.announcements?.listUnreadable).toContain("403");
    expect(result.announcements?.read).toBe(0);
  });

  it("treats a 404 list as a course without announcements", async () => {
    expect((await run({ [NEWS]: status(404) }, {})).announcements?.listUnreadable).toBeUndefined();
  });

  it.each([
    { attachments: "oops", unreadable: true },
    { attachments: [], unreadable: false },
  ])("distinguishes unreadable attachment metadata from a known-empty list (unreadable=$unreadable)", async ({ attachments, unreadable }) => {
    const result = await run({ [NEWS]: [news(8, "Odd", [], { Attachments: attachments })] }, {});
    expect(result.announcements?.withFiles).toBe(0);
    expect(result.announcements?.unknown).toEqual(unreadable ? [expect.objectContaining({ newsId: 8, title: "Odd" })] : []);
    expect(course.fake.client.getRaw).not.toHaveBeenCalled();

    const count = unreadable ? "0 confirmed with files" : "0 with files";
    const text = summarizeSync(result);
    expect(text).toContain(`Announcements: 1 announcement read, ${count}, 0 files saved.`);
    expect(text.includes("Not fully saved:")).toBe(unreadable);
    const preview = summarizeSync({ ...result, dryRun: true, planned: [] });
    expect(preview).toContain(`Announcements: 1 announcement read, ${count}. Dry run:`);
    expect(preview.includes("Not fully saved:")).toBe(unreadable);
  });

  it("one attachment refused fails by name and the others are saved", async () => {
    const result = await run(
      { [NEWS]: [news(8, "Slides", [{ FileId: 41, FileName: "A.pdf" }, { FileId: 42, FileName: "B.pdf" }])] },
      { [attachment(8, 41)]: { status: 404 }, [attachment(8, 42)]: ok() }
    );
    expect(result.failed).toEqual([{ path: "Announcements/2026-10-01 Slides/A.pdf", error: expect.stringContaining("404") }]);
    expect(result.announcements?.filesDownloaded).toBe(1);
  });

  it("uses the creation date when an announcement was never scheduled, and 'undated' when it has neither", async () => {
    await run(
      { [NEWS]: [news(8, "Created", [{ FileId: 41, FileName: "A.pdf" }], { StartDate: null }), news(9, "Nothing", [{ FileId: 42, FileName: "B.pdf" }], { StartDate: null, CreatedDate: null })] },
      { [attachment(8, 41)]: ok("a"), [attachment(9, 42)]: ok("b") }
    );
    const tree = await listTree(disk.root);
    expectContains(tree, "Announcements/2026-09-30 Created/A.pdf", "Announcements/undated Nothing/B.pdf");
  });

  it("makes hostile titles safe and keeps same-named announcements apart", async () => {
    await run(
      {
        [NEWS]: [
          news(1, "../x", [{ FileId: 1, FileName: "../../evil.pdf" }]),
          news(2, "Same", [{ FileId: 2, FileName: "a.pdf" }]),
          news(3, "Same", [{ FileId: 3, FileName: "a.pdf" }]),
        ],
      },
      { [attachment(1, 1)]: ok("1"), [attachment(2, 2)]: ok("2"), [attachment(3, 3)]: ok("3") }
    );
    const tree = await listTree(disk.root);
    expect(tree.filter((e) => e.endsWith(".pdf"))).toHaveLength(3);
    expectContains(tree, "Announcements/2026-10-01 Same/a.pdf", "Announcements/2026-10-01 Same (2)/a.pdf");
    expect(await fs.readdir(disk.parent)).toEqual(["dest"]);
    for (const entry of tree) expect(entry.split("/").every((part) => !part.startsWith("."))).toBe(true);
  });

  it("a rerun skips what is saved, and a dry run writes nothing", async () => {
    const routes = { [NEWS]: [news(8, "Slides", [{ FileId: 41, FileName: "A.pdf" }])] };
    const files = { [attachment(8, 41)]: ok() };
    await run(routes, files);
    const manifestUnchanged = await markManifestTime(disk.root);
    const second = await syncCourse(course.fake.client, { courseId: 42, destination: disk.root, sleep: async () => {}, includeAnnouncementFiles: true });
    expect(second.downloaded).toEqual([]);
    expect(second.skippedExisting).toBe(1);
    expect(await manifestUnchanged()).toBe(true);
    await fs.rm(disk.root, { recursive: true });
    await fs.mkdir(disk.root);
    const dry = await syncCourse(course.fake.client, { courseId: 42, destination: disk.root, sleep: async () => {}, includeAnnouncementFiles: true, dryRun: true });
    expect(dry.planned).toEqual(["Announcements/2026-10-01 Slides/A.pdf"]);
    expect(await listTree(disk.root)).toEqual([]);
  });

  it("a cancel leaves the remaining announcements not reached", async () => {
    const result = await run(
      { [NEWS]: [news(8, "One", [{ FileId: 41, FileName: "A.pdf" }]), news(9, "Two", [{ FileId: 42, FileName: "B.pdf" }])] },
      { [attachment(8, 41)]: ok("a"), [attachment(9, 42)]: ok("b") },
      cancelAfterDownload()
    );
    expect(result.stopped).toBe("cancelled");
    expect(result.announcements?.filesDownloaded).toBe(1);
    expect(result.announcements?.notReached).toBe(1);
  });

  it("with the option off, never reads the announcement routes", async () => {
    const result = await run({ [NEWS]: [news(8, "Slides", [{ FileId: 41, FileName: "A.pdf" }])] }, {}, { includeAnnouncementFiles: false });
    expect(result.announcements).toBeUndefined();
    expect(course.getPaths().some((p) => p.includes("/news/"))).toBe(false);
  });
});

describe("announcement counts add up", () => {
  const item = (id: number, name: string) => news(id, `Post ${id}`, [{ FileId: id, FileName: name }]);
  const routes = () => ({
    [NEWS]: [
      item(1, "a.pdf"),
      { ...news(2, "No id", []), Id: "x" },
      news(3, "Draft", [{ FileId: 3, FileName: "d.pdf" }], { IsPublished: false }),
      item(4, "b.pdf"),
      news(5, "Empty", []),
      { ...news(6, "Zero", []), Id: 0 },
      item(7, "c.pdf"),
    ],
  });
  const files = () => ({ [attachment(1, 1)]: ok("1"), [attachment(4, 4)]: ok("4"), [attachment(7, 7)]: ok("7") });

  it.each([1, 2, 3, 4])("with maxFiles %s", async (maxFiles) => {
    const result = await run(routes(), files(), { maxFiles });
    const n = result.announcements!;
    // Six published entries are listed; the draft is not one of them.
    expect(n.listed).toBe(6);
    expect(n.unusable).toBe(2);
    expect(n.read + n.notReached + n.unusable).toBe(n.listed);
  });

  it("also across a cancel after the first file", async () => {
    const result = await run(routes(), files(), cancelAfterDownload());
    const n = result.announcements!;
    expect(n.read + n.notReached + n.unusable).toBe(n.listed);
    expect(n.listed).toBe(6);
    expect(n.notReached).toBeGreaterThan(0);
  });
});
