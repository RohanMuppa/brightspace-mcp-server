import { describe, expect, it } from "vitest";
import { ApprovalRounds, MAX_PARKED_APPROVALS, callKey } from "../../src/tools/approval-rounds.js";
import { AuthProcessError } from "../../src/auth/auth-runner.js";
import {
  MIN_PROMPT_MS,
  PROMPT_BUDGET_MS,
  signInWithApprovalPrompt,
  type ApprovalPrompt,
  type ApprovalRoundTrip,
} from "../../src/tools/mfa-prompt.js";

const pending = (number = "57") => new AuthProcessError("mfaPending", `enter ${number}`, number);

describe("ApprovalRounds", () => {
  const clock = (start = 1_000_000) => {
    let now = start;
    return { now: () => now, advance: (ms: number) => { now += ms; } };
  };

  it("hands back what was parked, once, to the tool that parked it", () => {
    const time = clock();
    const rounds = new ApprovalRounds(time.now);
    const first = pending();
    const id = rounds.park({ call: "get_my_courses", first, deadline: time.now() + 55_000 });
    expect(rounds.take(id, "get_my_courses")).toMatchObject({ first, call: "get_my_courses" });
    expect(rounds.take(id, "get_my_courses")).toBeUndefined();
  });

  it("gives an id that is long, random and has nothing of the number in it", () => {
    const rounds = new ApprovalRounds();
    const ids = new Set(Array.from({ length: 50 }, () => rounds.park({ call: "t", first: pending("123"), deadline: Date.now() + 55_000 })));
    expect(ids.size).toBe(50);
    for (const id of ids) {
      expect(id).toMatch(/^bsa1\.[A-Za-z0-9_-]{32}$/);
      // 24 random bytes and nothing else, so nothing of the number. (A "not.toContain(\"123\")"
      // check failed now and then: random base64url holds any three characters by chance.)
      expect(Buffer.from(id.slice("bsa1.".length), "base64url")).toHaveLength(24);
    }
  });

  it("refuses an id parked by another tool, and keeps it for the right one", () => {
    const rounds = new ApprovalRounds();
    const id = rounds.park({ call: "get_my_courses", first: pending(), deadline: Date.now() + 55_000 });
    expect(rounds.take(id, "get_my_grades")).toBeUndefined();
    expect(rounds.take(id, "get_my_courses")).toBeDefined();
  });

  it.each([[undefined], [null], [42], [{}], [""], ["bsa1.unknown"], ["not even the prefix"]])("finds nothing for %j", (id) => {
    const rounds = new ApprovalRounds();
    rounds.park({ call: "t", first: pending(), deadline: Date.now() + 55_000 });
    expect(rounds.take(id, "t")).toBeUndefined();
    expect(rounds.size).toBe(1);
  });

  it("forgets a wait once its deadline has passed, and counts none of the expired", () => {
    const time = clock();
    const rounds = new ApprovalRounds(time.now);
    const id = rounds.park({ call: "t", first: pending(), deadline: time.now() + 55_000 });
    time.advance(54_999);
    expect(rounds.size).toBe(1);
    time.advance(1);
    expect(rounds.size).toBe(0);
    expect(rounds.take(id, "t")).toBeUndefined();
  });

  it("holds at most MAX_PARKED_APPROVALS and drops the oldest first", () => {
    const rounds = new ApprovalRounds();
    const ids = Array.from({ length: MAX_PARKED_APPROVALS + 5 }, () => rounds.park({ call: "t", first: pending(), deadline: Date.now() + 55_000 }));
    expect(rounds.size).toBe(MAX_PARKED_APPROVALS);
    expect(rounds.take(ids[0], "t")).toBeUndefined();
    expect(rounds.take(ids[4], "t")).toBeUndefined();
    expect(rounds.take(ids[5], "t")).toBeDefined();
    expect(rounds.take(ids.at(-1), "t")).toBeDefined();
  });
});

describe("signInWithApprovalPrompt, for a client on 2026-07-28", () => {
  /** A prompt whose parking is recorded, optionally resuming a parked wait. */
  const roundTripPrompt = (startedAt: number, resume?: ApprovalRoundTrip["resume"]) => {
    const parked: Array<{ first: AuthProcessError; deadline: number }> = [];
    const prompt: ApprovalPrompt = {
      startedAt,
      ask: async () => { throw new Error("nothing is asked mid-call on this revision"); },
      roundTrip: { resume, park: (first, deadline) => { parked.push({ first, deadline }); return first; } },
    };
    return { prompt, parked };
  };
  const signal = () => new AbortController().signal;
  /** A retry parks or joins; it never starts a sign-in of its own. */
  const neverRun = async (): Promise<boolean> => { throw new Error("must not start a sign-in"); };

  it("parks the wait, with the original deadline, and throws the error the call is stopped with", async () => {
    const now = Date.now();
    const first = pending();
    const { prompt, parked } = roundTripPrompt(now);
    await expect(signInWithApprovalPrompt(neverRun, prompt, async () => true, () => first)).rejects.toBe(first);
    expect(parked).toEqual([{ first, deadline: now + PROMPT_BUDGET_MS }]);
  });

  it("parks nothing, and throws the number, with less than the minimum budget left", async () => {
    const first = pending();
    const { prompt, parked } = roundTripPrompt(Date.now() - PROMPT_BUDGET_MS + MIN_PROMPT_MS - 1_000);
    await expect(signInWithApprovalPrompt(() => Promise.reject(first), prompt, async () => true, () => first)).rejects.toBe(first);
    expect(parked).toEqual([]);
  });

  it("parks nothing on the call that first carries the number: it answers with the number at once", async () => {
    // T3 Code, 2026-11-30: answering "input required" first kept the number
    // out of the chat until the user answered the prompt.
    const { prompt, parked } = roundTripPrompt(Date.now());
    const first = pending();
    await expect(signInWithApprovalPrompt(() => Promise.reject(first), prompt, async () => true, () => undefined)).rejects.toBe(first);
    const other = new AuthProcessError("failed", "no");
    await expect(signInWithApprovalPrompt(() => Promise.reject(other), prompt, async () => true, () => undefined)).rejects.toBe(other);
    expect(parked).toEqual([]);
  });

  it("on a retry the user accepted, joins the parked sign-in with the original deadline and never runs a new one", async () => {
    const first = pending();
    const deadline = Date.now() + 20_000;
    const run = async () => { throw new Error("must not start a sign-in"); };
    const joins: Array<{ deadline: number }> = [];
    const { prompt, parked } = roundTripPrompt(Date.now(), { first, deadline, accepted: true, signal: signal() });
    const done = await signInWithApprovalPrompt(run, prompt, async (_first, options) => { joins.push(options); return true; });
    expect(done).toBe(true);
    expect(joins).toEqual([expect.objectContaining({ deadline })]);
    expect(parked).toEqual([]);
  });

  it("on a retry the user declined, throws the number and waits on nothing", async () => {
    const first = pending();
    const { prompt } = roundTripPrompt(Date.now(), { first, deadline: Date.now() + 20_000, accepted: false, signal: signal() });
    let joined = false;
    await expect(signInWithApprovalPrompt(async () => true, prompt, async () => { joined = true; return true; })).rejects.toBe(first);
    expect(joined).toBe(false);
  });

  it("on a retry whose wait ends in the same error before the deadline, tries an ordinary sign-in", async () => {
    const first = pending();
    const { prompt } = roundTripPrompt(Date.now(), { first, deadline: Date.now() + 20_000, accepted: true, signal: signal() });
    const ran = await signInWithApprovalPrompt(async () => true, prompt, () => Promise.reject(first));
    expect(ran).toBe(true);
  });

  it("on a retry whose deadline passed while it waited, throws what the wait threw", async () => {
    const first = pending();
    const { prompt } = roundTripPrompt(Date.now(), { first, deadline: Date.now() - 1, accepted: true, signal: signal() });
    await expect(signInWithApprovalPrompt(async () => true, prompt, () => Promise.reject(first))).rejects.toBe(first);
  });

  it("on a retry whose client gave up, does not start another sign-in", async () => {
    const first = pending();
    const abort = new AbortController();
    abort.abort();
    const { prompt } = roundTripPrompt(Date.now(), { first, deadline: Date.now() + 20_000, accepted: true, signal: abort.signal });
    await expect(signInWithApprovalPrompt(async () => true, prompt, () => Promise.reject(first))).rejects.toBe(first);
  });

  it("on a retry whose wait failed with a different error, throws that error", async () => {
    const first = pending();
    const changed = pending("58");
    const { prompt } = roundTripPrompt(Date.now(), { first, deadline: Date.now() + 20_000, accepted: true, signal: signal() });
    await expect(signInWithApprovalPrompt(async () => true, prompt, () => Promise.reject(changed))).rejects.toBe(changed);
  });
});

describe("callKey", () => {
  it("is the same for the same tool and arguments, whatever order the keys come in", () => {
    expect(callKey("t", { a: 1, b: { c: [1, 2], d: "x" } })).toBe(callKey("t", { b: { d: "x", c: [1, 2] }, a: 1 }));
    expect(callKey("t", undefined)).toBe(callKey("t", {}));
  });

  it("differs for another tool or other arguments", () => {
    expect(callKey("t", { a: 1 })).not.toBe(callKey("u", { a: 1 }));
    expect(callKey("t", { a: 1 })).not.toBe(callKey("t", { a: 2 }));
    expect(callKey("t", { a: [1, 2] })).not.toBe(callKey("t", { a: [2, 1] }));
  });
});

describe("ApprovalRounds holds", () => {
  it("releases the hold when an entry is taken, expires, or is dropped for room", () => {
    let now = 1_000_000;
    const rounds = new ApprovalRounds(() => now, 2);
    const released: string[] = [];
    const park = (name: string, ms = 55_000) =>
      rounds.park({ call: name, first: pending(), deadline: now + ms, release: () => released.push(name) });
    const taken = park("taken");
    park("dropped");
    park("overflow");
    expect(released).toEqual(["taken"]);
    expect(rounds.take(taken, "taken")).toBeUndefined();
    now += 56_000;
    expect(rounds.size).toBe(0);
    expect(released.sort()).toEqual(["dropped", "overflow", "taken"]);
    const live = park("live");
    expect(rounds.take(live, "live")).toBeDefined();
    expect(released).toContain("live");
  });
});
