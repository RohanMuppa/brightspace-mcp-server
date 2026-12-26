import base from "../vitest.config";
const t = (base as any).test;
export default { ...(base as any), root: "..", test: { ...t, isolate: false, setupFiles: ["lab/fresh-modules.ts", ...t.setupFiles] } };
