import { describe, expect, it } from "vite-plus/test";
import {
  addClaudeLedgerUsage,
  claudeLedgerDelta,
  claudeModelLedger,
  normalizeClaudeTurnTokenUsage,
} from "./ClaudeTurnTokenUsage.ts";
import {
  accumulateCodexTurnTokenUsage,
  beginCodexTurnTiming,
  completeCodexTurnTokenUsage,
  getCodexTurnAccumulator,
  makeCodexTurnTokenUsageState,
  markCodexTurnFirstToken,
} from "./CodexTurnTokenUsage.ts";

const breakdown = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
const update = (total: ReturnType<typeof breakdown>, last = total) => ({
  total,
  last,
  modelContextWindow: 200_000,
});

describe("billable native turn usage", () => {
  it("adds each Codex response once and excludes the prior resumed history", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    const first = update(breakdown(1010, 505, 102), breakdown(10, 5, 2));
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(
      state,
      "turn",
      update(breakdown(1030, 515, 108), breakdown(20, 10, 6)),
    );
    expect(completeCodexTurnTokenUsage(state, "turn", true)).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 30,
      cachedInputTokens: 15,
      outputTokens: 8,
      reasoningTokens: 0,
    });
  });

  it("keeps previous responses when compaction resets Codex cumulative counters", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 40, 20)));
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(20, 5, 3)));
    getCodexTurnAccumulator(state, "turn").hasSubagents = true;
    expect(completeCodexTurnTokenUsage(state, "turn", false)).toMatchObject({
      usageStatus: "partial",
      hasSubagents: true,
      inputTokens: 120,
      cachedInputTokens: 45,
      outputTokens: 23,
    });
  });

  it("does not bill late Codex updates against the next active turn", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "next";
    accumulateCodexTurnTokenUsage(state, "previous", update(breakdown(100, 10, 20)));
    accumulateCodexTurnTokenUsage(
      state,
      "next",
      update(breakdown(104, 12, 21), breakdown(4, 2, 1)),
    );
    expect(completeCodexTurnTokenUsage(state, "next", true)).toMatchObject({
      inputTokens: 4,
      outputTokens: 1,
    });
    expect(completeCodexTurnTokenUsage(state, "missing", false).usageStatus).toBe("unavailable");
  });

  it("counts Claude cached input inside total input and bounds thinking output", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 10,
            output_tokens: 20,
            output_tokens_details: { thinking_tokens: 25 },
          },
        },
        true,
        "completed",
      ),
    ).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: true,
      inputTokens: 150,
      cachedInputTokens: 40,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 20,
    });
  });

  it("does not turn a zeroed Claude crash result into a measured zero-cost turn", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "error_during_execution",
          usage: {
            input_tokens: 0,
            output_tokens: 0,
          },
        },
        false,
        "failed",
      ).usageStatus,
    ).toBe("unavailable");
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 4,
            output_tokens: 2,
          },
        },
        false,
        "interrupted",
      ),
    ).toMatchObject({ usageStatus: "partial", inputTokens: 4, outputTokens: 2 });
  });

  it.each(["failed", "interrupted", "completed"] as const)(
    "retains measured Claude steering usage as partial after %s without final usage",
    (status) => {
      expect(
        normalizeClaudeTurnTokenUsage(
          status === "completed" ? { subtype: "success" } : undefined,
          true,
          status,
          [
            { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20 },
            { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 3 },
          ],
        ),
      ).toEqual({
        usageStatus: "partial",
        usageScope: "main_agent",
        hasSubagents: true,
        inputTokens: 147,
        cachedInputTokens: 42,
        outputTokens: 23,
      });
    },
  );

  it.each([undefined, null, {}])(
    "keeps unavailable Claude usage unavailable without measured segments (%s)",
    (usage) => {
      expect(
        normalizeClaudeTurnTokenUsage({ subtype: "success", usage }, false, "completed")
          .usageStatus,
      ).toBe("unavailable");
    },
  );

  it("retains measured thinking tokens without a final result", () => {
    expect(
      normalizeClaudeTurnTokenUsage(undefined, false, "failed", [
        { input_tokens: 4, output_tokens: 3, output_tokens_details: { thinking_tokens: 2 } },
      ]),
    ).toMatchObject({
      usageStatus: "partial",
      inputTokens: 4,
      outputTokens: 3,
      reasoningTokens: 2,
    });
  });

  it.each([undefined, null])(
    "retains earlier cache counts when a steering segment reports %s",
    (cache) => {
      expect(
        normalizeClaudeTurnTokenUsage(undefined, false, "failed", [
          { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20 },
          { input_tokens: 5, cache_read_input_tokens: cache, output_tokens: 3 },
        ]),
      ).toMatchObject({
        usageStatus: "partial",
        inputTokens: 145,
        cachedInputTokens: 40,
        outputTokens: 23,
      });
    },
  );

  it.each(["cache_read_input_tokens", "cache_creation_input_tokens"])(
    "keeps Claude usage partial when the final %s is invalid",
    (field) => {
      expect(
        normalizeClaudeTurnTokenUsage(
          { subtype: "success", usage: { input_tokens: 5, output_tokens: 3, [field]: -1 } },
          false,
          "completed",
          [{ input_tokens: 100, output_tokens: 20, [field]: 40 }],
        ),
      ).toMatchObject({ usageStatus: "partial", inputTokens: 145, outputTokens: 23 });
    },
  );

  it("measures Claude ledger growth only from a known, nondecreasing baseline", () => {
    const ledger = (output: number) =>
      claudeModelLedger({ "claude-sonnet-4-6": { inputTokens: 100, outputTokens: output } });
    expect(claudeLedgerDelta(ledger(10), ledger(25))).toEqual({
      inputTokens: 0,
      outputTokens: 15,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    });
    expect(claudeLedgerDelta(ledger(25), ledger(10))).toBeUndefined();
    expect(claudeLedgerDelta(undefined, ledger(10))).toBeUndefined();
    expect(claudeModelLedger({})).toBeUndefined();
  });

  it("splits Claude's other usage into cache reads and writes from the ledger", () => {
    const entry = (input: number, read: number, write: number, output: number) => ({
      inputTokens: input,
      cacheReadInputTokens: read,
      cacheCreationInputTokens: write,
      outputTokens: output,
    });
    const before = claudeModelLedger({ sonnet: entry(10, 100, 20, 5) });
    const after = claudeModelLedger({
      sonnet: entry(70, 900, 120, 45),
      haiku: entry(5, 300, 40, 12),
    });
    const ledger = claudeLedgerDelta(before, after);
    expect(ledger).toEqual({
      inputTokens: 1_305,
      outputTokens: 52,
      cachedInputTokens: 1_100,
      cacheCreationTokens: 140,
    });
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 60,
            cache_read_input_tokens: 800,
            cache_creation_input_tokens: 100,
            output_tokens: 40,
          },
        },
        true,
        "completed",
        [],
        { ledger },
      ).otherUsage,
    ).toEqual({
      inputTokens: 345,
      outputTokens: 12,
      cachedInputTokens: 300,
      cacheCreationTokens: 40,
    });
  });

  it("leaves the cache split out when the ledger cannot cover the main result's", () => {
    const usage = {
      subtype: "success",
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 0,
        output_tokens: 4,
      },
    } as const;
    expect(
      normalizeClaudeTurnTokenUsage(usage, true, "completed", [], {
        ledger: {
          inputTokens: 600,
          outputTokens: 9,
          cachedInputTokens: 100,
          cacheCreationTokens: 0,
        },
      }).otherUsage,
    ).toEqual({ inputTokens: 90, outputTokens: 5 });
    expect(
      normalizeClaudeTurnTokenUsage(usage, true, "completed", [], {
        ledger: { inputTokens: 600, outputTokens: 9 },
      }).otherUsage,
    ).toEqual({ inputTokens: 90, outputTokens: 5 });
  });

  it("keeps a known cache split when a steered segment seed is empty", () => {
    const split = { inputTokens: 9, outputTokens: 2, cachedInputTokens: 4, cacheCreationTokens: 1 };
    expect(addClaudeLedgerUsage({ inputTokens: 0, outputTokens: 0 }, split)).toEqual(split);
    expect(addClaudeLedgerUsage({ inputTokens: 3, outputTokens: 1 }, split)).toEqual({
      inputTokens: 12,
      outputTokens: 3,
    });
  });

  it("adds Claude steering segments to the final measured result once", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 5, output_tokens: 3 } },
        false,
        "completed",
        [{ input_tokens: 4, output_tokens: 2 }],
      ),
    ).toMatchObject({ usageStatus: "complete", inputTokens: 9, outputTokens: 5 });
  });

  it("reports Codex generation timing from the first streamed output to settlement", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    beginCodexTurnTiming(state, "turn", 1_000);
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 40, 20)));
    markCodexTurnFirstToken(state, "turn", 1_500);
    // A later delta must not move the first-token stamp.
    markCodexTurnFirstToken(state, "turn", 1_900);
    expect(completeCodexTurnTokenUsage(state, "turn", true, undefined, 4_000).timing).toEqual({
      firstTokenMs: 500,
      generationMs: 2_500,
    });
  });

  it("reports no timing for a turn that never streamed model output", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    beginCodexTurnTiming(state, "turn", 1_000);
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 40, 20)));
    expect(
      completeCodexTurnTokenUsage(state, "turn", true, undefined, 4_000).timing,
    ).toBeUndefined();
  });

  it("carries Claude generation timing through to the settled turn usage", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 5, output_tokens: 30 } },
        false,
        "completed",
        [],
        { firstTokenMs: 800.4, generationMs: 2_000.6 },
      ).timing,
    ).toEqual({ firstTokenMs: 800, generationMs: 2_001 });
  });
});
