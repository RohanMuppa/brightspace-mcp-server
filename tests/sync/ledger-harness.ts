import fs from "node:fs/promises";
import path from "node:path";
import { it, onTestFinished, vi } from "vitest";
import type { AppConfig } from "../../src/types/index.js";
import { useLedgerFile } from "../../src/sync/saved-topics.js";
import { registerDownloadFile, settleSavedTopicRecords } from "../../src/tools/download-file.js";
import { registerGetWhatsNew } from "../../src/tools/get-whats-new.js";
import { registerMarkCourseFilesSaved } from "../../src/tools/mark-course-files-saved.js";
import { fakeBrightspace, fileTopic, module_, ok, registerTool, tempRoot, type Step } from "./harness.js";

export const ORIGIN = "https://school.brightspace.test";
export const COURSE = 42;
export const ACTIVE_COURSES = { courseFilter: { activeOnly: true } } as AppConfig;
export const json = (response: any) => JSON.parse(response.content[0].text);

export async function setupLedger() {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const dir = await tempRoot();
  const ledger = path.join(dir, "state", "saved-topics.json");
  await fs.mkdir(path.dirname(ledger));
  useLedgerFile(ledger);
  onTestFinished(() => {
    useLedgerFile();
    vi.restoreAllMocks();
  });
  return { dir, ledger };
}

export async function ledgerCourse(toc: unknown, bodies: Record<number, Step> = {}) {
  const fake = await fakeBrightspace(toc, bodies);
  const tool = (register: Parameters<typeof registerTool>[1], options?: unknown) => {
    const { config, call: callRaw } = registerTool(fake, register, options);
    // A download can answer before its record lands. Only the timing test uses callRaw.
    const call = async (...args: unknown[]) => {
      const response = await callRaw(...args);
      await settleSavedTopicRecords();
      return response;
    };
    return { config, call, callRaw };
  };
  const unsaved = () => tool(registerGetWhatsNew, ACTIVE_COURSES);
  const diff = async (args = {}) => json(await unsaved().call({ courseId: COURSE, ...args }));
  const downloadFile = () => tool(registerDownloadFile);
  const mark = (options?: { lockWaitMs?: number }) => tool(registerMarkCourseFilesSaved, options);
  return { fake, tool, unsaved, diff, downloadFile, mark };
}

export type LedgerCourse = Awaited<ReturnType<typeof ledgerCourse>>;

export function deepModule() {
  let deep = module_(99, "deep", [fileTopic(10, "/content/enforced/42-C/a.pdf")]);
  for (let i = 0; i < 40; i++) deep = module_(i, `m${i}`, [], [deep]);
  return deep;
}

export function withHomework(count: 2 | 3) {
  const toc = { Modules: [module_(1, "Homework", [
    fileTopic(10, "/content/enforced/42-C/HW11.pdf"),
    fileTopic(12, "/content/enforced/42-C/HW12.pdf"),
    ...(count === 3 ? [fileTopic(14, "/content/enforced/42-C/HW13.pdf")] : []),
    { TopicId: 13, TypeIdentifier: "Link", TopicType: 3, Title: "A link" },
  ])] };
  const bodies: Record<number, Step> = { 10: ok("a"), 12: ok("b") };
  if (count === 3) bodies[14] = ok("c");
  const test = it.extend<{ course: LedgerCourse }>({
    course: async ({}, use) => use(await ledgerCourse(toc, bodies)),
  });
  return { test, toc, bodies };
}
