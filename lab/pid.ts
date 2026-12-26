import fs from "node:fs";
import { expect } from "vitest";
fs.appendFileSync(process.env.LAB_LOG + ".pids", JSON.stringify({ pid: process.pid, file: expect.getState().testPath?.replaceAll("\\", "/").split("/tests/")[1] }) + "\n");
