import { afterEach, beforeEach, vi } from "vitest";

export function useSchoolTimers() {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
}

export interface Screen {
  url: string;
  visible?: readonly string[];
  home?: boolean;
}

// A poll advances one screen and holds the last. A navigation replaces the queue.
export function schoolPage<T extends Screen>(states: T[]) {
  let queue = [...states];
  const current = () => queue[0];
  const fills: Record<string, string> = {};
  const clicks: string[] = [];
  const navigate = (next?: T[]) => { if (next) queue = [...next]; };
  const click = (selector: string, next?: T[]) => vi.fn(async () => {
    clicks.push(selector);
    navigate(next);
  });
  const field = (selector: string, next?: T[]) => ({
    isVisible: async () => current().visible?.includes(selector) ?? false,
    fill: vi.fn(async (value: string) => { fills[selector] = value; }),
    click: click(selector, next),
  });
  const page = {
    url: vi.fn(() => current().url),
    waitForTimeout: vi.fn(async (ms: number) => {
      vi.advanceTimersByTime(ms);
      if (queue.length > 1) queue.shift();
    }),
    context: () => ({
      cookies: async () => current().home ? [{ name: "d2lSessionVal", value: "session" }] : [],
    }),
    evaluate: vi.fn(async () => Boolean(current().home)),
  };
  return { current, navigate, click, field, page, fills, clicks };
}

