import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MANIFEST_NAME } from "../../src/sync/manifest.js";
import { markTopics, useLedgerFile } from "../../src/sync/saved-topics.js";
import { registerDownloadCourseFiles } from "../../src/tools/download-course-files.js";
import { registerDownloadFile, settleSavedTopicRecords } from "../../src/tools/download-file.js";
import { registerGetWhatsNew } from "../../src/tools/get-whats-new.js";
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

async function call(register: (server: never, client: never) => void, args = {}) {
  let handler: any;
  register({ registerTool: (_: string, config: unknown, fn: unknown) => { handler = fn; } } as never, fake.client as never);
  const reply = await handler({ courseId, ...args });
  await settleSavedTopicRecords();
  expect(reply.isError).toBeUndefined();
  if (register !== registerDownloadCourseFiles) return JSON.parse(reply.content[0].text);
}

it("recognises two renamed saves in one folder and notices a later deletion", async () => {
  const { filePath } = await call(registerDownloadFile, { downloadPath: root, customFilename: "Week one.pdf", topicId: 10 });
  const other = path.join(root, "B.pdf");
  await fs.writeFile(other, pdf("b"));
  await markTopics(fake.client.origin, courseId, [{ topicId: 11, path: other, size: pdf("b").length }]);
  await fs.rename(filePath, path.join(root, "Week-one.pdf"));
  const renamed = path.join(root, "Reading.pdf");
  await fs.rename(other, renamed);
  expect(await call(registerGetWhatsNew)).toMatchObject({ savedCount: 2, markedTopicIds: [11], savedFileMissing: [], complete: true });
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
  expect(await call(registerGetWhatsNew, { syncFolder: root })).toMatchObject({ savedCount: 0 });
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
