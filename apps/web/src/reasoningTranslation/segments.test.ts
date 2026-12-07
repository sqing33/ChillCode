import { describe, expect, it } from "vite-plus/test";

import {
  BATCH_CHARS,
  batchIsTooSmallForStreaming,
  MIN_BATCH_CHARS,
  nextBatch,
  splitSentences,
  STREAM_MARGIN,
} from "./segments";

describe("splitSentences", () => {
  it("splits on terminators and keeps the trailing fragment incomplete", () => {
    const segments = splitSentences("第一句。第二句！尾巴");
    expect(segments.map((segment) => segment.text)).toEqual(["第一句。", "第二句！", "尾巴"]);
    expect(segments.map((segment) => segment.complete)).toEqual([true, true, false]);
    expect(segments.map((segment) => [segment.start, segment.end])).toEqual([
      [0, 4],
      [4, 8],
      [8, 10],
    ]);
  });

  it("treats a newline as a boundary", () => {
    const segments = splitSentences("a\nb");
    expect(segments.map((segment) => segment.text)).toEqual(["a\n", "b"]);
    expect(segments.map((segment) => segment.complete)).toEqual([true, false]);
  });

  it("returns nothing for empty text", () => {
    expect(splitSentences("")).toEqual([]);
  });
});

describe("nextBatch", () => {
  const text = "一二三四五。六七八九十。甲乙丙丁戊。己庚辛壬癸。";
  const segments = splitSentences(text);

  it("holds back the tail margin and incomplete sentences while streaming", () => {
    const result = nextBatch(segments, 0, text.length, true);
    expect(result.count).toBe(0);
    expect(result.nextIndex).toBe(0);
  });

  it("translates everything once settled", () => {
    const result = nextBatch(segments, 0, text.length, false);
    expect(result.count).toBe(segments.length);
    expect(result.nextIndex).toBe(segments.length);
    expect(result.batch).toBe(text);
  });

  it("stops at the batch size", () => {
    const long = "句。".repeat(BATCH_CHARS);
    const result = nextBatch(splitSentences(long), 0, long.length, false);
    expect(result.count).toBeGreaterThan(0);
    expect(result.count).toBeLessThan(splitSentences(long).length);
    expect(result.batch.length).toBeGreaterThanOrEqual(BATCH_CHARS);
  });

  it("sends a finished block in one request when the cap is raised", () => {
    // Longer than a streaming batch, short enough for the RPC's request limit.
    const text = "这一句到这里结束。".repeat(120);
    const segments = splitSentences(text);
    expect(text.length).toBeGreaterThan(BATCH_CHARS);
    const result = nextBatch(segments, 0, text.length, false, 4_000);
    expect(result.batch).toBe(text);
    expect(result.nextIndex).toBe(segments.length);
  });

  it("still stops at a raised cap", () => {
    const long = "句。".repeat(3_000);
    const segments = splitSentences(long);
    const result = nextBatch(segments, 0, long.length, false, 4_000);
    expect(result.batch.length).toBeGreaterThanOrEqual(4_000);
    expect(result.count).toBeLessThan(segments.length);
  });

  it("stops before a sentence that reaches into the stream margin", () => {
    const padded = `${"字".repeat(STREAM_MARGIN)}。收尾。`;
    const result = nextBatch(splitSentences(padded), 0, padded.length, true);
    expect(result.count).toBe(0);
  });
});

describe("batchIsTooSmallForStreaming", () => {
  it("holds back a batch under the minimum", () => {
    expect(batchIsTooSmallForStreaming("短")).toBe(true);
    expect(batchIsTooSmallForStreaming("字".repeat(MIN_BATCH_CHARS))).toBe(false);
  });
});
