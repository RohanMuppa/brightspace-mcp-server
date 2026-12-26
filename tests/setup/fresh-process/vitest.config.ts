import config from "../../../vitest.config.js";

/** The settings of every test, for the three files of fresh-process.test.ts, which run in one process. */
export default { ...config, test: { ...config.test, include: ["tests/setup/fresh-process/*.case.ts"], maxWorkers: 1 } };
