import type { ThreadUsageTotals } from "@t3tools/client-runtime/state/thread-usage-totals";
import { describe, expect, it } from "vite-plus/test";

import {
  formatCacheHitPercent,
  formatFirstToken,
  formatTokensPerSecond,
  formatUsageTokens,
  combinedUsageTotals,
  hasAnyUsageTotals,
  otherUsageRows,
  uncachedInputTokens,
} from "./ThreadDetailsUsageTotals.logic";

function totals(overrides: Partial<ThreadUsageTotals> = {}): ThreadUsageTotals {
  return {
    turns: 0,
    steps: 0,
    inputTokens: null,
    cachedInputTokens: null,
    cacheCreationTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
    outputTokensPerSecond: null,
    firstTokenMs: null,
    toolCalls: 0,
    subagents: 0,
    otherUsage: null,
    ...overrides,
  };
}

describe("formatUsageTokens", () => {
  it("compacts counts the way the context window row does", () => {
    expect(formatUsageTokens(940)).toBe("940");
    expect(formatUsageTokens(1_240)).toBe("1.2k");
    expect(formatUsageTokens(47_211)).toBe("47k");
    expect(formatUsageTokens(1_240_000)).toBe("1.24m");
  });

  it("shows a dash rather than a zero when the provider reported nothing", () => {
    expect(formatUsageTokens(null)).toBe("—");
  });
});

describe("formatCacheHitPercent", () => {
  it("reads cache as a share of billed input to one decimal", () => {
    expect(
      formatCacheHitPercent(totals({ inputTokens: 1_240_000, cachedInputTokens: 1_083_760 })),
    ).toBe("87.4%");
  });

  it("stays null when input is unknown or zero, so the row shows no sub-value", () => {
    expect(formatCacheHitPercent(totals({ cachedInputTokens: 100 }))).toBeNull();
    expect(formatCacheHitPercent(totals({ inputTokens: 0, cachedInputTokens: 0 }))).toBeNull();
  });
});

describe("uncachedInputTokens", () => {
  it("takes billed input apart from the cache reads and writes the panel lists separately", () => {
    expect(
      uncachedInputTokens(
        totals({
          inputTokens: 1_240_000,
          cachedInputTokens: 1_083_760,
          cacheCreationTokens: 6_240,
        }),
      ),
    ).toBe(150_000);
  });

  it("keeps the whole input when the provider reported no cache counters", () => {
    expect(uncachedInputTokens(totals({ inputTokens: 1_240_000 }))).toBe(1_240_000);
  });

  it("never reports a negative count when a provider's counters disagree", () => {
    expect(uncachedInputTokens(totals({ inputTokens: 100, cachedInputTokens: 800 }))).toBe(0);
  });

  it("stays null when input is unknown", () => {
    expect(uncachedInputTokens(totals({ cachedInputTokens: 800 }))).toBeNull();
  });
});

describe("formatTokensPerSecond", () => {
  it("rounds a rate and rejects an unreported or impossible one", () => {
    expect(formatTokensPerSecond(137.6)).toBe("138");
    expect(formatTokensPerSecond(0)).toBeNull();
    expect(formatTokensPerSecond(null)).toBeNull();
  });
});

describe("formatFirstToken", () => {
  it("keeps one decimal under ten seconds and rounds above", () => {
    expect(formatFirstToken(2_400)).toBe("2.4s");
    expect(formatFirstToken(12_300)).toBe("12s");
    expect(formatFirstToken(null)).toBeNull();
  });
});

describe("hasAnyUsageTotals", () => {
  it("hides the block for a thread that has reported nothing yet", () => {
    expect(hasAnyUsageTotals(totals())).toBe(false);
    expect(hasAnyUsageTotals(totals({ steps: 1 }))).toBe(true);
    expect(hasAnyUsageTotals(totals({ toolCalls: 3 }))).toBe(true);
  });
});

describe("otherUsageRows", () => {
  it("is null without other usage", () => {
    expect(otherUsageRows(totals())).toBeNull();
    expect(combinedUsageTotals(totals({ inputTokens: 10, outputTokens: 1 }))).toBeNull();
  });

  it("keeps input exclusive of the cache rows, as the main rows do", () => {
    expect(
      otherUsageRows(
        totals({
          otherUsage: {
            inputTokens: 391_000,
            cachedInputTokens: 312_000,
            cacheCreationTokens: 41_000,
            outputTokens: 21_000,
          },
        }),
      ),
    ).toEqual({ input: 38_000, cacheRead: 312_000, cacheWrite: 41_000, output: 21_000 });
  });

  it("keeps the whole input and no cache rows when the split is unknown", () => {
    expect(
      otherUsageRows(
        totals({
          otherUsage: {
            inputTokens: 391_000,
            cachedInputTokens: null,
            cacheCreationTokens: null,
            outputTokens: 21_000,
          },
        }),
      ),
    ).toEqual({ input: 391_000, cacheRead: null, cacheWrite: null, output: 21_000 });
  });

  it("adds other usage to the main totals for reconciliation", () => {
    expect(
      combinedUsageTotals(
        totals({
          inputTokens: 1_000,
          outputTokens: 100,
          otherUsage: {
            inputTokens: 400,
            cachedInputTokens: null,
            cacheCreationTokens: null,
            outputTokens: 20,
          },
        }),
      ),
    ).toEqual({ input: 1_400, output: 120 });
  });
});
