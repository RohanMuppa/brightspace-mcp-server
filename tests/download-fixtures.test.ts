import { describe, expect, it } from "vitest";
import { largePdfStream } from "./download-fixtures.js";

describe("largePdfStream fixture", () => {
  it("ends at the exact fractional MiB instead of producing excess chunks", async () => {
    const reader = largePdfStream(1.5).getReader();
    try {
      const first = await reader.read();
      const second = await reader.read();
      const third = await reader.read();
      expect([first.value?.byteLength, second.value?.byteLength, third.done].join("|")).toBe("1048576|524288|true");
      expect(Buffer.from(first.value!).subarray(0, 9).toString("ascii")).toBe("%PDF-1.4\n");
      expect(second.value!.every((byte) => byte === 0)).toBe(true);
    } finally {
      await reader.cancel();
    }
    for (const impossible of [NaN, Infinity, -1, 0.1 / (1024 * 1024)]) {
      expect(() => largePdfStream(impossible)).toThrow("PDF stream size must be a non-negative whole byte count");
    }
  });

  it("keeps whole MiB chunks and closes an empty stream", async () => {
    const reader = largePdfStream(2).getReader();
    try {
      const first = await reader.read();
      const second = await reader.read();
      const third = await reader.read();
      expect([first.value?.byteLength, second.value?.byteLength, third.done].join("|")).toBe("1048576|1048576|true");
      expect(Buffer.from(first.value!).subarray(0, 9).toString("ascii")).toBe("%PDF-1.4\n");
      expect(second.value!.every((byte) => byte === 0)).toBe(true);
    } finally {
      await reader.cancel();
    }
    const empty = largePdfStream(0).getReader();
    try {
      expect((await empty.read()).done).toBe(true);
    } finally {
      await empty.cancel();
    }
  });
});
