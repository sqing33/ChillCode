import { describe, expect, it } from "@effect/vitest";

import {
  accumulateMiniMaxUsage,
  emptyMiniMaxUsageAccumulator,
  toMiniMaxTurnTokenUsage,
  toMiniMaxTurnTokenUsageTotals,
} from "./usage.ts";

const AT = "2026-12-01T03:00:00.000Z";

/** The shape a real app-server completion chunk carries. */
const COMPLETION_USAGE = {
  total_tokens: 44619,
  context_window: 512000,
  input_tokens: 44351,
  output_tokens: 12,
  cache_read: 256,
  decode_duration_ms: 217,
  request_duration_ms: 2569,
};

/** The shape `context_usage_telemetry` carries. */
const TELEMETRY = {
  trigger: "terminal",
  turnId: "turn-1",
  model: "MiniMax-M3.1-Flash",
  localTokens: 43550,
  providerTokens: 44607,
};

/** A real `agent_message` frame, with usage nested one level down. */
const AGENT_MESSAGE = {
  msg_id: "79226ab9-05d5-45c5-83f7-9a936c088c5a",
  turn_id: "turn-1",
  role: "assistant",
  msg_type: 1,
  msg_content: "Hi!",
  finish_reason: "stop",
  usage: {
    total_tokens: 44360,
    context_window: 512000,
    input_tokens: 44154,
    output_tokens: 19,
    cache_read: 187,
    decode_duration_ms: 462,
    request_duration_ms: 2345,
  },
  context_usage: {
    contextWindowTokens: 512000,
    usedTokens: 44362,
    totalCountSource: "PROVIDER_USAGE_ANCHORED",
    components: [
      { kind: "SYSTEM_PROMPT", tokens: 2084 },
      { kind: "MESSAGES", tokens: 935 },
    ],
  },
  context_usage_telemetry: {
    trigger: "terminal",
    turnId: "turn-1",
    model: "MiniMax-M3.1-Flash",
    localTokens: 43550,
    providerTokens: 44360,
  },
};

describe("accumulateMiniMaxUsage", () => {
  it("reads the completion chunk's usage", () => {
    const usage = accumulateMiniMaxUsage(
      emptyMiniMaxUsageAccumulator(),
      { usage: COMPLETION_USAGE },
      AT,
    );
    expect(usage).toEqual({
      providerTokens: 44619,
      localTokens: undefined,
      contextWindow: 512000,
      inputTokens: 44351,
      outputTokens: 12,
      cachedInputTokens: 256,
      decodeDurationMs: 217,
      requestDurationMs: 2569,
      updatedAt: AT,
    });
  });

  it("reads usage nested under agent_message, the shape the prompt stream uses", () => {
    const usage = accumulateMiniMaxUsage(
      emptyMiniMaxUsageAccumulator(),
      { type: 2, agent_message: AGENT_MESSAGE },
      AT,
    );
    expect(usage.inputTokens).toBe(44154);
    expect(usage.outputTokens).toBe(19);
    expect(usage.cachedInputTokens).toBe(187);
    expect(usage.contextWindow).toBe(512000);
    // context_usage.usedTokens is the anchored figure and wins over total_tokens.
    expect(usage.providerTokens).toBe(44362);
    expect(usage.localTokens).toBe(43550);
  });

  it("reads context_usage_telemetry", () => {
    const usage = accumulateMiniMaxUsage(
      emptyMiniMaxUsageAccumulator(),
      { context_usage_telemetry: TELEMETRY },
      AT,
    );
    expect(usage.providerTokens).toBe(44607);
    expect(usage.localTokens).toBe(43550);
  });

  it("ignores frames that carry no usage", () => {
    const start = emptyMiniMaxUsageAccumulator();
    expect(accumulateMiniMaxUsage(start, { type: "content_delta" }, AT)).toBe(start);
  });

  it("keeps the freshest numbers when a turn reports usage twice", () => {
    const first = accumulateMiniMaxUsage(
      emptyMiniMaxUsageAccumulator(),
      { usage: { ...COMPLETION_USAGE, total_tokens: 100, input_tokens: 90 } },
      AT,
    );
    const second = accumulateMiniMaxUsage(
      first,
      { usage: { ...COMPLETION_USAGE, total_tokens: 200, input_tokens: 190 } },
      "2026-12-01T03:00:05.000Z",
    );
    expect(second.providerTokens).toBe(200);
    expect(second.inputTokens).toBe(190);
    expect(second.updatedAt).toBe("2026-12-01T03:00:05.000Z");
  });

  it("drops unusable numbers instead of reporting them", () => {
    const usage = accumulateMiniMaxUsage(
      emptyMiniMaxUsageAccumulator(),
      { usage: { total_tokens: -5, input_tokens: "many", output_tokens: Number.NaN } },
      AT,
    );
    expect(usage.providerTokens).toBeUndefined();
    expect(usage.inputTokens).toBeUndefined();
    expect(usage.outputTokens).toBeUndefined();
  });

  it("ignores a zero context window", () => {
    const usage = accumulateMiniMaxUsage(
      emptyMiniMaxUsageAccumulator(),
      { usage: { ...COMPLETION_USAGE, context_window: 0 } },
      AT,
    );
    expect(usage.contextWindow).toBeUndefined();
  });
});

describe("toMiniMaxTurnTokenUsage", () => {
  it("builds the turn usage the panel derives its context window from", () => {
    const usage = toMiniMaxTurnTokenUsage(
      accumulateMiniMaxUsage(emptyMiniMaxUsageAccumulator(), { usage: COMPLETION_USAGE }, AT),
    );
    expect(usage).toEqual({
      usedTokens: 44619,
      maxTokens: 512000,
      inputTokens: 44351,
      outputTokens: 12,
      cachedInputTokens: 256,
      updatedAt: AT,
    });
  });

  it("falls back to the local estimate when the provider reported nothing", () => {
    const usage = toMiniMaxTurnTokenUsage(
      accumulateMiniMaxUsage(
        emptyMiniMaxUsageAccumulator(),
        { context_usage_telemetry: TELEMETRY },
        AT,
      ),
    );
    // providerTokens wins when present.
    expect(usage?.usedTokens).toBe(44607);

    const localOnly = toMiniMaxTurnTokenUsage({
      ...emptyMiniMaxUsageAccumulator(),
      localTokens: 43550,
      updatedAt: AT,
    });
    expect(localOnly?.usedTokens).toBe(43550);
  });

  it("reports nothing for a turn that never reported usage", () => {
    expect(toMiniMaxTurnTokenUsage(emptyMiniMaxUsageAccumulator())).toBeNull();
  });
});

describe("toMiniMaxTurnTokenUsageTotals", () => {
  it("fills the rows the details panel sums", () => {
    const totals = toMiniMaxTurnTokenUsageTotals(
      accumulateMiniMaxUsage(
        emptyMiniMaxUsageAccumulator(),
        { type: 2, agent_message: AGENT_MESSAGE },
        AT,
      ),
    );
    expect(totals).toEqual({
      usageScope: "main_agent",
      hasSubagents: false,
      cachedInputTokens: 187,
      timing: { generationMs: 462, firstTokenMs: 1883 },
      usageStatus: "complete",
      // `input_tokens` is uncached only, so billed input adds the 187 cache reads.
      inputTokens: 44341,
      outputTokens: 19,
    });
  });

  it("counts cache reads inside billed input, so a cache read never exceeds it", () => {
    const totals = toMiniMaxTurnTokenUsageTotals(
      accumulateMiniMaxUsage(
        emptyMiniMaxUsageAccumulator(),
        {
          usage: {
            total_tokens: 106_618,
            input_tokens: 750,
            output_tokens: 12,
            cache_read: 105_856,
          },
        },
        AT,
      ),
    );
    expect(totals?.cachedInputTokens).toBe(105_856);
    expect(totals?.inputTokens).toBe(106_606);
  });

  it("stays partial when a token count is missing", () => {
    const totals = toMiniMaxTurnTokenUsageTotals(
      accumulateMiniMaxUsage(
        emptyMiniMaxUsageAccumulator(),
        { usage: { total_tokens: 100, input_tokens: 90 } },
        AT,
      ),
    );
    expect(totals?.usageStatus).toBe("partial");
    expect(totals?.inputTokens).toBe(90);
    expect(totals?.outputTokens).toBeUndefined();
  });

  it("omits timing when no duration was reported", () => {
    const totals = toMiniMaxTurnTokenUsageTotals(
      accumulateMiniMaxUsage(
        emptyMiniMaxUsageAccumulator(),
        { usage: { total_tokens: 100, input_tokens: 90, output_tokens: 10 } },
        AT,
      ),
    );
    expect(totals).not.toHaveProperty("timing");
  });

  it("reports nothing for a turn that never reported usage", () => {
    expect(toMiniMaxTurnTokenUsageTotals(emptyMiniMaxUsageAccumulator())).toBeNull();
  });
});
