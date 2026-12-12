import { describe, expect, it } from "vite-plus/test";

import {
  claudeTurnTimingResult,
  makeClaudeTurnTiming,
  noteClaudeContentStart,
  noteClaudeInput,
  noteClaudeMessageStart,
  noteClaudeMessageStop,
} from "./ClaudeTurnTiming.ts";

describe("claudeTurnTimingResult", () => {
  it("times a single call from turn start to first token and streaming to stop", () => {
    const state = makeClaudeTurnTiming(1_000);
    noteClaudeMessageStart(state, 1_800);
    noteClaudeContentStart(state, 1_850);
    noteClaudeMessageStop(state, 3_850);
    expect(claudeTurnTimingResult(state, 9_000)).toEqual({
      firstTokenMs: 800,
      generationMs: 2_000,
    });
  });

  it("excludes tool gaps and takes the median first token across calls", () => {
    const state = makeClaudeTurnTiming(0);
    noteClaudeMessageStart(state, 5_000);
    noteClaudeContentStart(state, 5_010);
    noteClaudeMessageStop(state, 6_010);

    noteClaudeInput(state, 16_010);
    noteClaudeMessageStart(state, 16_410);
    noteClaudeContentStart(state, 16_420);
    noteClaudeMessageStop(state, 17_420);

    noteClaudeInput(state, 20_000);
    noteClaudeMessageStart(state, 20_900);
    noteClaudeContentStart(state, 20_905);
    noteClaudeMessageStop(state, 22_905);

    expect(claudeTurnTimingResult(state, 30_000)).toEqual({
      firstTokenMs: 900,
      generationMs: 4_000,
    });
  });

  it("averages the middle pair for an even number of calls", () => {
    const state = makeClaudeTurnTiming(0);
    noteClaudeMessageStart(state, 1_000);
    noteClaudeContentStart(state, 1_000);
    noteClaudeMessageStop(state, 1_100);
    noteClaudeInput(state, 2_000);
    noteClaudeMessageStart(state, 2_300);
    noteClaudeContentStart(state, 2_300);
    noteClaudeMessageStop(state, 2_400);
    expect(claudeTurnTimingResult(state, 3_000).firstTokenMs).toBe(650);
  });

  it("closes an interrupted call at turn completion", () => {
    const state = makeClaudeTurnTiming(0);
    noteClaudeMessageStart(state, 400);
    noteClaudeContentStart(state, 410);
    expect(claudeTurnTimingResult(state, 2_410)).toEqual({
      firstTokenMs: 400,
      generationMs: 2_000,
    });
  });

  it("reports no timing when nothing streamed", () => {
    const state = makeClaudeTurnTiming(0);
    expect(claudeTurnTimingResult(state, 5_000)).toEqual({});
    noteClaudeMessageStart(state, 100);
    expect(claudeTurnTimingResult(state, 5_000)).toEqual({});
  });
});
