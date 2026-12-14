import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic-write.js";
import { getConfigStorePath } from "./config-store.js";
import { acquireProcessLock } from "../auth/auth-lock.js";

interface History {
  binding: string;
  setupDay?: string;
  firstDay?: string;
}

function validDay(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

// A reset ID cannot inherit another installation's dates. The local dates
// outlive D1 activity, but only the return category and milestone leave here.
export async function rememberDay(installation: string, day: string, event: "setup" | "tool") {
  const binding = createHash("sha256").update(installation).digest("hex");
  const path = join(dirname(getConfigStorePath()), "telemetry-history.json");
  const release = await acquireProcessLock(path + ".lock");
  try {
    let history: History = { binding };
    try {
      const saved = JSON.parse(await readFile(path, "utf8"));
      if (saved.binding === binding) history = saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (event === "setup") {
      if (history.setupDay || history.firstDay) return;
      history.setupDay = day;
    } else if (!history.firstDay) {
      history.firstDay = day;
    } else {
      return history;
    }
    await writeFileAtomic(path, JSON.stringify(history), { mode: 0o600 });
    return history;
  } finally {
    await release();
  }
}

export function visit(history: History | undefined, day: string) {
  if (!validDay(history?.firstDay) || history.firstDay > day) return { history: "unknown" as const };
  const age = (Date.parse(day) - Date.parse(history.firstDay)) / 86400000;
  const fresh = validDay(history.setupDay) && history.setupDay <= history.firstDay;
  return {
    history: age === 0 ? (fresh ? "firstFresh" : "firstUnknown") : "returning",
    ...([0, 1, 7, 30].includes(age) ? { age } : {}),
  } as const;
}
