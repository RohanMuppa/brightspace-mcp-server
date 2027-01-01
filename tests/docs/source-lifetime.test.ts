import { expect, it, vi } from "vitest";

it("owns a parser only while its suite runs, including failed suites", async () => {
  const events: string[] = [];
  const source = "tests/docs/source.ts";
  const failure = new Error("synthetic suite failure");
  const closeFailure = new Error("synthetic parser close failure");
  let instances = 0;
  let failClose = false;

  vi.resetModules();
  vi.doMock("typescript/sync", () => ({
    API: class {
      readonly id = ++instances;
      readonly parsed = { id: this.id };

      constructor() {
        events.push(`open:${this.id}`);
      }

      createSourceFile(relative: string, text: string) {
        events.push(`parse:${this.id}:${relative}`);
        expect(text.length).toBeGreaterThan(0);
        return { sourceFile: this.parsed };
      }

      close() {
        events.push(`close:${this.id}`);
        if (failClose) throw closeFailure;
      }
    },
  }));

  try {
    const { parse, withSourceParser } = await import("./source.js");
    expect(events.length).toBe(0);
    expect(() => parse(source)).toThrow("Source parser is not active");

    await withSourceParser(async () => {
      expect(parse(source)).toBe(parse(source));
      await expect(withSourceParser(async () => {
        throw new Error("nested suite should not run");
      })).rejects.toThrow("Source parser is already active");
    });
    expect(events).toEqual(["open:1", `parse:1:${source}`, `parse:1:${source}`, "close:1"]);
    expect(() => parse(source)).toThrow("Source parser is not active");

    await expect(withSourceParser(async () => {
      parse(source);
      throw failure;
    })).rejects.toBe(failure);
    expect(events.slice(4)).toEqual(["open:2", `parse:2:${source}`, "close:2"]);
    expect(() => parse(source)).toThrow("Source parser is not active");

    failClose = true;
    await expect(withSourceParser(async () => { parse(source); })).rejects.toBe(closeFailure);
    expect(events.slice(7)).toEqual(["open:3", `parse:3:${source}`, "close:3"]);
    expect(() => parse(source)).toThrow("Source parser is not active");

    failClose = false;
    await withSourceParser(async () => { parse(source); });
    expect(events.slice(10)).toEqual(["open:4", `parse:4:${source}`, "close:4"]);
  } finally {
    vi.doUnmock("typescript/sync");
    vi.resetModules();
  }
});
