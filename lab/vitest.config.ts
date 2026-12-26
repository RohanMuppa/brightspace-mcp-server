import base from "../vitest.config";
const t = (base as any).test;
export default { ...(base as any), root: "..", test: { ...t, setupFiles: ["lab/first.ts", ...t.setupFiles, "lab/last.ts"] } };
