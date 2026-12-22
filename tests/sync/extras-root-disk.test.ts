import { describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { summarizeSync } from "../../src/sync/summary.js";
import { expectContains, listTree, ok } from "./harness.js";
import { fbRoute, folder, FOLDERS, news, NEWS, route, status, subFile, submission, subsRoute, useCourse } from "./extras-harness.js";

const { disk, run: pull, sync: again } = useCourse({ includeSubmissions: true, includeAnnouncementFiles: true });
const run = (options = {}) => pull({
  routes: {
    [FOLDERS]: [folder(5, "Essay 2")],
    [subsRoute(5)]: [submission(3, [{ FileId: 11, FileName: "Essay.docx" }])],
    [fbRoute(5)]: status(404),
    [NEWS]: [news(8, "Slides", [{ FileId: 41, FileName: "Slides.pdf" }])],
  },
  files: { [subFile(5, 3, 11)]: ok("s"), [route("/news/8/attachments/41")]: ok("n") },
}, options);
const manifestOf = async () => JSON.parse(await fs.readFile(path.join(disk.root, ".brightspace-sync.json"), "utf8"));

describe("the extras folders avoid anything already in the destination", () => {
  it("a student's own folder named assignments is not merged into", async () => {
    await fs.mkdir(path.join(disk.root, "assignments"));
    await fs.writeFile(path.join(disk.root, "assignments", "mine.txt"), "mine");
    const result = await run();
    expect(result.assignments?.folder).toBe("Assignments (2)");
    expect(result.announcements?.folder).toBe("Announcements");
    const tree = await listTree(disk.root);
    expectContains(tree, "Assignments (2)/Essay 2/feedback.md", "assignments/mine.txt");
    expect(tree.filter((e) => e.startsWith("assignments/") && !e.endsWith("/"))).toEqual(["assignments/mine.txt"]);
    expect((await manifestOf()).extras["42"].assignmentsRoot).toBe("Assignments (2)");
    expect(summarizeSync(result)).toContain('Saved in the folder "Assignments (2)"');
  });

  it("a file named Announcements counts too, and only that kind moves aside", async () => {
    await fs.writeFile(path.join(disk.root, "Announcements"), "a file");
    const result = await run();
    expect([result.assignments?.folder, result.announcements?.folder]).toEqual(["Assignments", "Announcements (2)"]);
    expect(await fs.readFile(path.join(disk.root, "Announcements"), "utf8")).toBe("a file");
  });

  it("a symbolic link with that name counts", async () => {
    try {
      await fs.symlink(path.join(disk.parent, "elsewhere"), path.join(disk.root, "Assignments"));
    } catch {
      return; // Creating a link needs a privilege on some systems.
    }
    expect((await run()).assignments?.folder).toBe("Assignments (2)");
  });

  it.each([["ASSIGNMENTS"], ["Aſſignments"]])("%s is the same name for this purpose (case and Unicode folding)", async (name) => {
    await fs.mkdir(path.join(disk.root, name));
    expect((await run()).assignments?.folder).toBe("Assignments (2)");
  });

  it("an existing Assignments (2) pushes the choice on to (3)", async () => {
    await fs.mkdir(path.join(disk.root, "assignments"));
    await fs.mkdir(path.join(disk.root, "Assignments (2)"));
    expect((await run()).assignments?.folder).toBe("Assignments (3)");
  });

  it("a recorded root is reused as it is, even though a case variant is there, and nothing moves", async () => {
    const first = await run();
    expect(first.assignments?.folder).toBe("Assignments");
    // The student now also has his own lower-case folder (on a case-sensitive disk, a different one).
    try {
      await fs.mkdir(path.join(disk.root, "assignments-notes"));
    } catch {
      // not needed
    }
    const before = (await listTree(disk.root)).filter((e) => !e.endsWith("/"));
    const second = await again();
    expect(second.assignments?.folder).toBe("Assignments");
    expect((await listTree(disk.root)).filter((e) => !e.endsWith("/"))).toEqual(before);
  });

  it("a root recorded in the manifest wins over a pre-existing folder of the same name", async () => {
    await fs.mkdir(path.join(disk.root, "assignments"));
    await fs.writeFile(
      path.join(disk.root, ".brightspace-sync.json"),
      JSON.stringify({ version: 1, courses: {}, extras: { "42": { assignmentsRoot: "Assignments", announcementsRoot: "Announcements", assignments: {}, announcements: {} } } })
    );
    const result = await run();
    expect(result.assignments?.folder).toBe("Assignments");
    expect((await listTree(disk.root)).some((e) => e.endsWith("Essay 2/feedback.md"))).toBe(true);
  });

  it.each([
    ["assignments", "Assignments", "Announcements", { includeSubmissions: true, includeAnnouncementFiles: false }],
    ["announcements", "Announcements", "Assignments", { includeSubmissions: false, includeAnnouncementFiles: true }],
  ] as const)("lists the destination only for an unresolved enabled root (%s only)", async (kind, root, otherRoot, options) => {
    await fs.mkdir(path.join(disk.root, root));
    await fs.mkdir(path.join(disk.root, otherRoot));
    const destination = await fs.realpath(disk.root);
    const listing = vi.spyOn(fs, "readdir");
    const listings = () => listing.mock.calls.filter(([first]) => first === destination).length;
    try {
      const first = await run({ ...options, dryRun: true });
      expect(first[kind]?.folder).toBe(`${root} (2)`);
      expect(listings()).toBe(1);

      expect((await again(options))[kind]?.folder).toBe(`${root} (2)`);
      const manifest = await manifestOf();
      listing.mockClear();
      const repeat = await again({ ...options, dryRun: true });
      expect(repeat[kind]?.folder).toBe(`${root} (2)`);
      expect(repeat.planned).toEqual([]);
      expect(listings()).toBe(0);

      const both = await again({ dryRun: true });
      expect(both[kind]?.folder).toBe(`${root} (2)`);
      const other = kind === "assignments" ? both.announcements : both.assignments;
      expect(other?.folder).toBe(`${otherRoot} (2)`);
      expect(listings()).toBe(1);
      expect(await manifestOf()).toEqual(manifest);
    } finally {
      listing.mockRestore();
    }
  });

  it("still falls back to the planned root if the necessary destination listing fails", async () => {
    const destination = await fs.realpath(disk.root);
    const listing = vi.spyOn(fs, "readdir").mockRejectedValueOnce(Object.assign(new Error("synthetic read failure"), { code: "EIO" }));
    try {
      const result = await run({ includeAnnouncementFiles: false, dryRun: true });
      expect(listing).toHaveBeenCalledWith(destination);
      expect(result.assignments?.folder).toBe("Assignments");
      expect(result.failed).toEqual([]);
    } finally {
      listing.mockRestore();
    }
  });

  it("a dry run reports the name it would use and creates nothing", async () => {
    await fs.mkdir(path.join(disk.root, "assignments"));
    const result = await run({ dryRun: true });
    expect(result.assignments?.folder).toBe("Assignments (2)");
    expect(result.planned).toContain("Assignments (2)/Essay 2/feedback.md");
    expect(await listTree(disk.root)).toEqual(["assignments/"]);
  });

  it("a destination that does not exist yet (dry run) does not crash", async () => {
    const missing = path.join(disk.parent, "not-there-yet");
    const result = await run({ dryRun: true, destination: missing });
    expect(result.assignments?.folder).toBe("Assignments");
    expect(result.failed).toEqual([]);
  });
});
