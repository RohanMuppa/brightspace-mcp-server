import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MANIFEST_NAME } from "../../src/sync/manifest.js";
import { registerMarkCourseFilesSaved } from "../../src/tools/mark-course-files-saved.js";
import { useLedgerFile } from "../../src/sync/saved-topics.js";
import { registerDownloadCourseFiles } from "../../src/tools/download-course-files.js";
import { registerDownloadFile, settleSavedTopicRecords } from "../../src/tools/download-file.js";
import { registerGetWhatsNew } from "../../src/tools/get-whats-new.js";
import { ACTIVE_COURSES } from "./ledger-harness.js";
import { fakeBrightspace, fileTopic, module_, pdf, tempRoot, type Fake } from "./harness.js";

let root: string;
let fake: Fake;
const courseId = 42;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = await fs.realpath(await tempRoot());
  useLedgerFile(path.join(root, "state", "saved-topics.json"));
  fake = await fakeBrightspace({
    Modules: [module_(1, "Notes", [fileTopic(10, "/content/A.pdf"), fileTopic(11, "/content/B.pdf")])],
  }, { 10: { body: pdf("a") }, 11: { body: pdf("b") } });
});

afterEach(async () => {
  vi.restoreAllMocks();
  useLedgerFile();
  await fake.close();
  await fs.rm(root, { recursive: true, force: true });
});

async function call(register: (server: never, client: never, options: never) => void, args = {}) {
  let handler: any;
  register({ registerTool: (_: string, config: unknown, fn: unknown) => { handler = fn; } } as never, fake.client as never, (register === registerGetWhatsNew ? ACTIVE_COURSES : undefined) as never);
  const reply = await handler({ courseId, ...args });
  await settleSavedTopicRecords();
  expect(reply.isError).toBeUndefined();
  if (register !== registerDownloadCourseFiles) return JSON.parse(reply.content[0].text);
}

it("recognises two renamed saves in one folder and notices a later deletion", async () => {
  const { filePath } = await call(registerDownloadFile, { downloadPath: root, customFilename: "Week one.pdf", topicId: 10 });
  const other = path.join(root, "B.pdf");
  await fs.writeFile(other, pdf("b"));
  await call(registerMarkCourseFilesSaved, { topics: [{ topicId: 11, path: other }] });
  await fs.rename(filePath, path.join(root, "Week-one.pdf"));
  const renamed = path.join(root, "Reading.pdf");
  await fs.rename(other, renamed);
  const scans = vi.spyOn(fs, "opendir");
  expect(await call(registerGetWhatsNew)).toMatchObject({ savedCount: 2, markedTopicIds: [11], savedFileMissing: [], complete: true });
  expect(scans).toHaveBeenCalledTimes(1);
  await fs.rm(renamed);
  await fs.writeFile(path.join(root, "B-copy.pdf"), pdf("c"));
  expect(await call(registerGetWhatsNew)).toMatchObject({ savedCount: 1, savedFileMissing: [{ topicId: 11, savedTo: other }] });
});

it("checks a sync rename without adopting a different same-sized file or changing the manifest", async () => {
  await call(registerDownloadCourseFiles, { downloadPath: root });
  const manifest = path.join(root, MANIFEST_NAME);
  const before = await fs.readFile(manifest, "utf8");
  const folder = path.join(root, "Notes");
  await fs.rename(path.join(folder, "A.pdf"), path.join(folder, "Lecture.pdf"));
  await fs.rm(path.join(folder, "B.pdf"));
  await fs.writeFile(path.join(folder, "Other.pdf"), pdf("c"));
  expect(await call(registerGetWhatsNew)).toMatchObject({ savedCount: 1, savedFileMissing: [{ topicId: 11 }], complete: true });
  expect(await fs.readFile(manifest, "utf8")).toBe(before);
});

it("uses the original size, timestamp and name for an older manifest, refusing ambiguous matches", async () => {
  const renamed = path.join(root, "Week-one.pdf");
  await fs.writeFile(renamed, pdf("a"));
  const { size, mtimeMs } = await fs.stat(renamed);
  const entry = { path: "Week one.pdf", bytes: size, size, mtimeMs };
  await fs.writeFile(path.join(root, MANIFEST_NAME), JSON.stringify({ version: 1, courses: { 42: { 10: entry } } }));
  expect(await call(registerGetWhatsNew, { syncFolder: root })).toMatchObject({ savedCount: 1, savedFileMissing: [] });
  await fs.link(renamed, path.join(root, "Week_one.pdf"));
  expect(await call(registerGetWhatsNew, { syncFolder: root })).toMatchObject({ savedCount: 0, complete: false, couldNotCheck: [{ topicId: 10 }] });
});

it.skipIf(process.platform === "win32")("never checks for renames through links or in another folder", async () => {
  const folder = path.join(root, "Notes");
  await fs.mkdir(folder);
  const { filePath } = await call(registerDownloadFile, { downloadPath: folder, topicId: 10 });
  const outside = path.join(root, "Moved.pdf");
  await fs.rename(filePath, outside);
  await fs.symlink(outside, path.join(folder, "Link.pdf"));
  expect(await call(registerGetWhatsNew)).toMatchObject({ savedCount: 0, savedFileMissing: [{ topicId: 10 }] });
  await fs.symlink(outside, filePath);
  expect(await call(registerGetWhatsNew)).toMatchObject({ savedCount: 0, complete: false });
  await fs.rm(folder, { recursive: true });
  await fs.symlink(root, folder);
  expect(await call(registerGetWhatsNew)).toMatchObject({ savedCount: 0, couldNotCheck: [{ topicId: 10 }], complete: false });
});

it("prefers a renamed sync copy when the standalone save is missing", async () => {
  const { filePath } = await call(registerDownloadFile, { downloadPath: root, topicId: 10 });
  await fs.rm(filePath);
  await call(registerDownloadCourseFiles, { downloadPath: root });
  await fs.rename(path.join(root, "Notes", "A.pdf"), path.join(root, "Notes", "Read.pdf"));
  expect(await call(registerGetWhatsNew)).toMatchObject({ savedCount: 2, savedFileMissing: [], complete: true });
});

it("keeps a search that exceeds the limit out of the missing list", async () => {
  const { filePath } = await call(registerDownloadFile, { downloadPath: root, topicId: 10 });
  await fs.rm(filePath);
  let visited = 0;
  vi.spyOn(fs, "opendir").mockResolvedValueOnce({
    async *[Symbol.asyncIterator]() {
      while (++visited <= 5000) yield { isFile: () => false };
    },
  } as never);
  expect(await call(registerGetWhatsNew)).toMatchObject({
    complete: false, savedFileMissing: [], couldNotCheck: [{ topicId: 10, reason: expect.stringMatching(/limit/) }],
  });
  expect(visited).toBeLessThan(5000);
});

it.skipIf(process.platform === "win32")("rejects a linked manifest and a linked module folder", async () => {
  const course = path.join(root, "course");
  await fs.mkdir(course);
  const manifest = path.join(course, MANIFEST_NAME);
  const outside = path.join(root, "other.json");
  await fs.writeFile(outside, JSON.stringify({ courses: { 42: { 10: { path: "Notes/A.pdf", bytes: 1 } } } }));
  await fs.symlink(outside, manifest);
  expect(await call(registerGetWhatsNew, { syncFolder: course })).toMatchObject({ complete: false, stateUnreadable: [{ source: "manifest" }] });
  await fs.unlink(manifest);
  await fs.rename(outside, manifest);
  await fs.writeFile(path.join(root, "A.pdf"), pdf("a"));
  await fs.symlink(root, path.join(course, "Notes"));
  expect(await call(registerGetWhatsNew, { syncFolder: course })).toMatchObject({ complete: false, savedCount: 0, couldNotCheck: [{ topicId: 10 }] });
});

it("never assigns one legacy match to two topics with indistinguishable records", async () => {
  const renamed = path.join(root, "Week-one.pdf");
  await fs.writeFile(renamed, pdf("a"));
  const { size, mtimeMs } = await fs.stat(renamed);
  const entry = { bytes: size, size, mtimeMs };
  const topics = { 10: { ...entry, path: "Week one.pdf" }, 11: { ...entry, path: "Week_one.pdf" } };
  await fs.writeFile(path.join(root, MANIFEST_NAME), JSON.stringify({ version: 1, courses: { 42: topics } }));
  expect(await call(registerGetWhatsNew, { syncFolder: root })).toMatchObject({ savedCount: 0, complete: false });
});

it("flags a likely rename when an old download record cannot prove identity", async () => {
  const oldPath = path.join(root, "Week one.pdf");
  const entry = { path: oldPath, size: pdf("a").length, savedAt: new Date().toISOString() };
  await fs.mkdir(path.join(root, "state"));
  await fs.writeFile(path.join(root, "state", "saved-topics.json"), JSON.stringify({
    version: 1, schools: { [fake.client.origin]: { courses: { 42: { 10: entry } } } },
  }));
  await fs.writeFile(path.join(root, "Week-one.pdf"), pdf("a"));
  expect(await call(registerGetWhatsNew)).toMatchObject({
    complete: false, savedCount: 0, savedFileMissing: [],
    couldNotCheck: [{ topicId: 10, reason: expect.stringMatching(/rename/) }],
  });
});

it("does not recheck another topic's recorded file during a rename search", async () => {
  const first = await call(registerDownloadFile, { downloadPath: root, topicId: 10 });
  const second = await call(registerDownloadFile, { downloadPath: root, topicId: 11 });
  await fs.rename(first.filePath, path.join(root, "Desk copy.pdf"));
  const stats = vi.spyOn(fs, "lstat");
  expect(await call(registerGetWhatsNew)).toMatchObject({ savedCount: 2, complete: true });
  expect(stats.mock.calls.filter(([file]) => file === second.filePath)).toHaveLength(1);
});

it("treats an unavailable drive root as unchecked rather than reporting a deletion", async () => {
  const drive = path.parse(root).root;
  const recorded = path.join(drive, "Lecture.pdf");
  await fs.mkdir(path.join(root, "state"));
  await fs.writeFile(path.join(root, "state", "saved-topics.json"), JSON.stringify({
    version: 1, schools: { [fake.client.origin]: { courses: { 42: { 10: { path: recorded, size: 5 } } } } },
  }));
  const realStat = fs.lstat;
  vi.spyOn(fs, "lstat").mockImplementation(async (file, options) => {
    if (file === drive || file === recorded) throw Object.assign(new Error("offline"), { code: "ENOENT" });
    return realStat(file, options);
  });
  expect(await call(registerGetWhatsNew)).toMatchObject({
    savedFileMissing: [], complete: false, couldNotCheck: [{ topicId: 10 }],
  });
});
