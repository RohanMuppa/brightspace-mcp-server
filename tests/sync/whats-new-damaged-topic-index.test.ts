import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { useLedgerFile } from "../../src/sync/saved-topics.js";
import { MANIFEST_NAME } from "../../src/sync/manifest.js";
import { registerGetWhatsNew } from "../../src/tools/get-whats-new.js";
import { registerMarkCourseFilesSaved } from "../../src/tools/mark-course-files-saved.js";
import type { AppConfig } from "../../src/types/index.js";
import { fileTopic, module_, tempRoot } from "./harness.js";
import { le, parse, toolHandler } from "../tools/tool-fixtures.js";

vi.mock("../../src/utils/update-checker.js", () => ({ getUpdateNotice: vi.fn(() => null) }));

const ORIGIN = "https://fixture.invalid";
const COURSE = 42;
const request = "/d2l/api/le/1.0/42/content/toc";
const config = { courseFilter: { activeOnly: true } } as AppConfig;
const reason = "one or more saved topic records for this course could not be read";
const marked = { marked: true, size: 0, savedAt: "2026-01-02T00:00:00.000Z" };
let dir: string;
let ledger: string;
let globalFetch: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  globalFetch = vi.fn(async () => { throw new Error("Unexpected real fixture request"); });
  vi.stubGlobal("fetch", globalFetch);
  dir = await tempRoot("damaged-topic-index-");
  ledger = path.join(dir, "saved-topics.json");
  useLedgerFile(ledger);
});
afterEach(() => {
  useLedgerFile();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const file = (id: number) => fileTopic(id, "/content/fixture-" + id + ".pdf");
const link = (id: number) => fileTopic(id, "https://fixture.invalid/resource", { TypeIdentifier: "Link", TopicType: 2 });
const range = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => start + i);
const damaged = (ids: number[]) => Object.fromEntries(ids.map(id => [String(id), null]));

async function records(entries: Record<string, unknown>, roots: string[] = []) {
  const raw = JSON.stringify({ version: 1, schools: { [ORIGIN]: { courses: { [COURSE]: entries }, syncRoots: { [COURSE]: roots } } } });
  await fs.writeFile(ledger, raw);
  return raw;
}

async function manifest(name: string, entries: Record<string, unknown>) {
  const root = path.join(dir, name);
  await fs.mkdir(root);
  const raw = JSON.stringify({ version: 1, courses: { [COURSE]: entries } });
  const file = path.join(root, MANIFEST_NAME);
  await fs.writeFile(file, raw);
  return { root, file, raw };
}

function tools(toc: unknown) {
  const get = vi.fn(async (p: string) => {
    expect(p).toBe(request);
    return toc;
  });
  const getRaw = vi.fn(async () => { throw new Error("Unexpected file request"); });
  const client = { origin: ORIGIN, le, get, getRaw };
  return {
    get, getRaw,
    check: toolHandler(registerGetWhatsNew, client, config),
    mark: toolHandler(registerMarkCourseFilesSaved, client),
  };
}

function assertTrace(t: ReturnType<typeof tools>, count: number) {
  expect(t.get.mock.calls).toStrictEqual(Array.from({ length: count }, () => [request]));
  expect(t.getRaw).not.toHaveBeenCalled();
  expect(globalFetch).not.toHaveBeenCalled();
}

it("retains first relevant ledger and manifest warnings, saved coverage and mark-all refusal on repeated damage", async () => {
  const ids = range(100, 111);
  const a = await manifest("first", { 50: null, 100: null, 102: null, 9000: null });
  const b = await manifest("second", { 101: null, 103: null, 9001: null });
  const raw = await records({ 50: marked, ...damaged([...ids, 9000, 9001]) }, [a.root, b.root]);
  const t = tools({ Modules: [module_(1, "Fixture module", [file(50), ...ids.map(file), link(9000), file(110)])] });
  const result = await t.check({ courseId: COURSE });
  expect(result.isError).toBeUndefined();
  const value = parse(result);
  expect(value).toMatchObject({ courseId: COURSE, complete: false, fileTopicCount: 14, savedCount: 1, markedSavedCount: 1, markedTopicIds: [50], savedFileMissing: [] });
  expect(value.unsaved.map((item: any) => item.topicId)).toStrictEqual([...ids, 110]);
  expect(value.stateUnreadable).toStrictEqual([
    { source: "ledger", where: ledger, reason },
    { source: "manifest", where: a.root, reason },
    { source: "manifest", where: b.root, reason },
  ]);
  expect(value.notice).toContain("The topics in unsaved have no readable record and may already be saved.");
  expect(value.notice).toContain("Do not tell the user nothing is new");
  const refused = await t.mark({ courseId: COURSE, allUnsaved: true });
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("the saved records could not be read");
  expect(refused.content[0].text).toContain("Nothing was marked");
  expect(await fs.readFile(ledger, "utf8")).toBe(raw);
  expect(await fs.readFile(a.file, "utf8")).toBe(a.raw);
  expect(await fs.readFile(b.file, "utf8")).toBe(b.raw);
  assertTrace(t, 2);
});

it("excludes non-file, removed, outside-module and covered damage even after repeated membership checks", async () => {
  const a = await manifest("covered", { 50: null });
  const raw = await records({ 50: marked, ...damaged(range(300, 320)) }, [a.root]);
  const t = tools({ Modules: [
    module_(1, "Selected", [file(50), file(51), link(301)]),
    module_(2, "Outside", [file(300)]),
  ] });
  const result = await t.check({ courseId: COURSE, moduleId: 1 });
  expect(result.isError).toBeUndefined();
  const value = parse(result);
  expect(value).toMatchObject({ courseId: COURSE, moduleId: 1, complete: true, fileTopicCount: 2, savedCount: 1, markedSavedCount: 1, markedTopicIds: [50], savedFileMissing: [] });
  expect(value.unsaved.map((item: any) => item.topicId)).toStrictEqual([51]);
  expect(value.stateUnreadable).toBeUndefined();
  expect(await fs.readFile(ledger, "utf8")).toBe(raw);
  expect(await fs.readFile(a.file, "utf8")).toBe(a.raw);
  assertTrace(t, 1);

  const empty = tools({ Modules: [module_(1, "No files", [link(301)])] });
  const emptyResult = parse(await empty.check({ courseId: COURSE, moduleId: 1 }));
  expect(emptyResult).toMatchObject({ complete: true, fileTopicCount: 0, savedCount: 0, markedSavedCount: 0, unsaved: [] });
  expect(emptyResult.stateUnreadable).toBeUndefined();
  expect(await fs.readFile(ledger, "utf8")).toBe(raw);
  expect(await fs.readFile(a.file, "utf8")).toBe(a.raw);
  assertTrace(empty, 1);
});

it("preserves healthy, single-damaged, threshold and fully covered inventory results", async () => {
  const t = tools({ Modules: [module_(1, "Fixture module", [file(10), file(11)])] });
  const healthy = await records({});
  const first = parse(await t.check({ courseId: COURSE }));
  expect(first).toMatchObject({ complete: true, fileTopicCount: 2, savedCount: 0 });
  expect(first.unsaved.map((item: any) => item.topicId)).toStrictEqual([10, 11]);
  expect(first.stateUnreadable).toBeUndefined();
  expect(await fs.readFile(ledger, "utf8")).toBe(healthy);
  const raw = await records({ 11: null });
  const second = parse(await t.check({ courseId: COURSE }));
  expect(second).toMatchObject({ complete: false, fileTopicCount: 2, savedCount: 0 });
  expect(second.unsaved).toStrictEqual(first.unsaved);
  expect(second.stateUnreadable).toStrictEqual([{ source: "ledger", where: ledger, reason }]);
  expect(await fs.readFile(ledger, "utf8")).toBe(raw);
  for (const count of [8, 9]) {
    const threshold = await records({ 11: null, ...damaged(range(500, 500 + count - 2)) });
    const next = parse(await t.check({ courseId: COURSE }));
    expect(next).toStrictEqual(second);
    expect(await fs.readFile(ledger, "utf8")).toBe(threshold);
  }

  const a = await manifest("all-covered", { 10: null, 11: null });
  const covered = await records({ 10: marked, 11: marked }, [a.root]);
  const final = parse(await t.check({ courseId: COURSE }));
  expect(final).toMatchObject({ complete: true, fileTopicCount: 2, savedCount: 2, markedSavedCount: 2, markedTopicIds: [10, 11], unsaved: [] });
  expect(final.stateUnreadable).toBeUndefined();
  expect(await fs.readFile(ledger, "utf8")).toBe(covered);
  expect(await fs.readFile(a.file, "utf8")).toBe(a.raw);
  assertTrace(t, 5);
});
