import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  decodeMiniMaxSessionUsage,
  miniMaxLedgerTurnTotals,
  toMiniMaxLedgerTurnTokenUsage,
  type MiniMaxSessionUsageRow,
} from "./sessionUsage.ts";

const SINCE = 1_800_000_000_000;

/** A real row, as `GET /session/:id/usage` reports it. */
const row = (overrides: Partial<MiniMaxSessionUsageRow> = {}): MiniMaxSessionUsageRow => ({
  session_id: "mvs_1",
  agent_name: "mavis",
  turn_id: "b97ffccd-67de-4a4e-8336-78a0090e54b6",
  model: "custom_provider:nas-mmx/MiniMax-M4",
  ts: SINCE + 1_000,
  input_tokens: 126,
  output_tokens: 3_124,
  reasoning_tokens: 0,
  cache_read_tokens: 166_148,
  cache_write_tokens: 0,
  ...overrides,
});

describe("miniMaxLedgerTurnTotals", () => {
  it("sums every call the turn made", () => {
    const totals = miniMaxLedgerTurnTotals(
      [
        row({
          ts: SINCE + 1_000,
          input_tokens: 126,
          output_tokens: 3_124,
          cache_read_tokens: 166_148,
        }),
        row({
          ts: SINCE + 9_000,
          input_tokens: 243,
          output_tokens: 285,
          cache_read_tokens: 165_620,
        }),
      ],
      SINCE,
    );
    expect(totals).toEqual({
      inputTokens: 126 + 166_148 + 243 + 165_620,
      cachedInputTokens: 166_148 + 165_620,
      cacheCreationTokens: 0,
      outputTokens: 3_124 + 285,
      reasoningTokens: 0,
      models: ["custom_provider:nas-mmx/MiniMax-M4"],
    });
  });

  it("leaves the earlier turns of the same session out", () => {
    const totals = miniMaxLedgerTurnTotals(
      [
        row({ ts: SINCE - 1, output_tokens: 999 }),
        row({ ts: SINCE, output_tokens: 12 }),
        row({ ts: SINCE + 5, output_tokens: 30 }),
      ],
      SINCE,
    );
    expect(totals?.outputTokens).toBe(42);
  });

  it("reports nothing when the ledger has no row for the turn", () => {
    expect(miniMaxLedgerTurnTotals([row({ ts: SINCE - 1 })], SINCE)).toBeNull();
    expect(miniMaxLedgerTurnTotals([], SINCE)).toBeNull();
    // A row without a timestamp cannot be placed in the turn's window.
    expect(miniMaxLedgerTurnTotals([row({ ts: undefined })], SINCE)).toBeNull();
  });

  it("keeps cache writes and reasoning tokens the stream never reports", () => {
    const totals = miniMaxLedgerTurnTotals(
      [
        row({
          input_tokens: 100,
          cache_read_tokens: 200,
          cache_write_tokens: 300,
          output_tokens: 400,
          reasoning_tokens: 150,
        }),
      ],
      SINCE,
    );
    expect(totals).toEqual({
      // Cache reads and writes are subsets of the billed input.
      inputTokens: 600,
      cachedInputTokens: 200,
      cacheCreationTokens: 300,
      outputTokens: 400,
      reasoningTokens: 150,
      models: ["custom_provider:nas-mmx/MiniMax-M4"],
    });
  });

  it("lists the turn's models once, in the order they ran", () => {
    const totals = miniMaxLedgerTurnTotals(
      [
        row({ model: "custom_provider:nas/MiniMax-M3" }),
        row({ model: "custom_provider:nas-mmx/MiniMax-M4" }),
        row({ model: "custom_provider:nas/MiniMax-M3" }),
        row({ model: null }),
        row({ model: "   " }),
      ],
      SINCE,
    );
    expect(totals?.models).toEqual([
      "custom_provider:nas/MiniMax-M3",
      "custom_provider:nas-mmx/MiniMax-M4",
    ]);
  });
});

describe("toMiniMaxLedgerTurnTokenUsage", () => {
  it("keeps the stream's timing and subagent flag", () => {
    const usage = toMiniMaxLedgerTurnTokenUsage(
      {
        inputTokens: 600,
        cachedInputTokens: 200,
        cacheCreationTokens: 300,
        outputTokens: 400,
        reasoningTokens: 150,
        models: ["custom_provider:nas-mmx/MiniMax-M4"],
      },
      {
        usageScope: "main_agent",
        usageStatus: "partial",
        hasSubagents: false,
        timing: { generationMs: 217, firstTokenMs: 2_352 },
      },
    );
    expect(usage).toEqual({
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 600,
      outputTokens: 400,
      cachedInputTokens: 200,
      cacheCreationTokens: 300,
      reasoningTokens: 150,
      hasSubagents: false,
      timing: { generationMs: 217, firstTokenMs: 2_352 },
      models: ["custom_provider:nas-mmx/MiniMax-M4"],
    });
  });

  it("stands on its own when the stream reported no usage", () => {
    const usage = toMiniMaxLedgerTurnTokenUsage(
      {
        inputTokens: 10,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 5,
        reasoningTokens: 0,
        models: [],
      },
      null,
    );
    expect(usage).toEqual({
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      hasSubagents: false,
    });
  });
});

describe("decodeMiniMaxSessionUsage", () => {
  it("reads the rows and ignores the fields the panel does not use", () => {
    const decoded = decodeMiniMaxSessionUsage({
      summary: { input_tokens: 110_350, total_tokens: 121_391, turns: 28 },
      rows: [
        {
          id: 15_941,
          session_id: "mvs_1",
          agent_name: "explore",
          framework_type: "pi-agent",
          turn_id: "turn_task_bg_bg_41b97a52",
          ts: SINCE + 1,
          input_tokens: 19_975,
          output_tokens: 128,
          reasoning_tokens: 0,
          cache_read_tokens: 188,
          cache_write_tokens: 0,
          cost_usd: 0,
          raw_json: '{"input":19975}',
        },
      ],
    });
    expect(Option.isSome(decoded)).toBe(true);
    const rows = Option.getOrThrow(decoded).rows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.input_tokens).toBe(19_975);
    expect(rows[0]?.ts).toBe(SINCE + 1);
  });

  it("accepts a body without rows", () => {
    const decoded = decodeMiniMaxSessionUsage({ summary: { turns: 0 } });
    expect(Option.getOrThrow(decoded).rows).toBeUndefined();
  });
});
