import { registerGetCourseContent } from "../../src/tools/get-course-content.js";
import { courseTool, parse } from "./tool-fixtures.js";

export const contentFields = {
  ShortTitle: null, Description: null, IsHidden: false, IsLocked: false, LastModifiedDate: null,
};
export const moduleFields = { ...contentFields, ModuleStartDate: null, ModuleEndDate: null, ModuleDueDate: null };

export function content(courseId: number, respond: (path: string) => unknown, progress: () => unknown = () => []) {
  const { call, requested } = courseTool(registerGetCourseContent, path =>
    path.endsWith("/content/userprogress/") ? progress() : respond(path)
  );
  const raw = (args: object = {}) => call({ courseId, ...args });
  const read = async (args?: object) => parse(await raw(args));
  return { raw, read, requested };
}

export function moduleTree(courseId: number, roots: unknown[], structure: (id: number) => unknown) {
  return content(courseId, path => {
    if (path.endsWith("/content/root/")) return roots;
    const match = path.match(/\/content\/modules\/(\d+)\/structure\//);
    return match ? structure(Number(match[1])) : [];
  });
}

