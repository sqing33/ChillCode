import type { OrchestrationV2ProviderTurnTokenUsage, TurnTokenUsage } from "@t3tools/contracts";

/**
 * The app-server reports usage on the prompt stream, nested under `agent_message`:
 *
 * - `usage`, e.g.
 *   `{"total_tokens":44619,"context_window":512000,"input_tokens":44351,
 *     "output_tokens":12,"cache_read":256,"decode_duration_ms":217,
 *     "request_duration_ms":2569}`
 * - `context_usage`, e.g. `{"contextWindowTokens":512000,"usedTokens":44362,
 *     "totalCountSource":"PROVIDER_USAGE_ANCHORED"}`
 * - `context_usage_telemetry`, e.g.
 *   `{"localTokens":43550,"providerTokens":44607,"model":"MiniMax-M3.1-Flash"}`
 *
 * Without this the thread details panel has no context window and no token
 * totals: the context row is derived from `providerTurn.tokenUsage` and the
 * totals rows from `providerTurn.turnTokenUsage`.
 */

const finiteNonNegativeInteger = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
};

export interface MiniMaxUsageAccumulator {
  /** Reported by the provider; preferred over the local estimate. */
  providerTokens: number | undefined;
  /** The app-server's own estimate, used only when the provider reported nothing. */
  localTokens: number | undefined;
  contextWindow: number | undefined;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  cachedInputTokens: number | undefined;
  /** Time the model spent decoding, which is what output speed is measured over. */
  decodeDurationMs: number | undefined;
  /** Time the whole request took, so first-token latency is request minus decode. */
  requestDurationMs: number | undefined;
  /** The turn's last reported usage; the panel reads the newest one. */
  updatedAt: string | undefined;
}

export const emptyMiniMaxUsageAccumulator = (): MiniMaxUsageAccumulator => ({
  providerTokens: undefined,
  localTokens: undefined,
  contextWindow: undefined,
  inputTokens: undefined,
  outputTokens: undefined,
  cachedInputTokens: undefined,
  decodeDurationMs: undefined,
  requestDurationMs: undefined,
  updatedAt: undefined,
});

/**
 * Folds one stream frame into the accumulator. Later frames win per field, so a
 * turn that reports usage more than once keeps the freshest numbers.
 *
 * The prompt stream nests usage under `agent_message`; other emitters put it at
 * the top level, so both shapes are read.
 */
export const accumulateMiniMaxUsage = (
  accumulator: MiniMaxUsageAccumulator,
  frame: Record<string, unknown>,
  updatedAt: string,
): MiniMaxUsageAccumulator => {
  let next = accumulator;

  const message = asUsageRecord(frame["agent_message"]);
  const usage =
    asUsageRecord(frame["usage"]) ??
    (message === undefined ? undefined : asUsageRecord(message["usage"]));
  const contextUsage =
    asUsageRecord(frame["context_usage"]) ??
    (message === undefined ? undefined : asUsageRecord(message["context_usage"]));
  const telemetry =
    asUsageRecord(frame["context_usage_telemetry"]) ??
    (message === undefined ? undefined : asUsageRecord(message["context_usage_telemetry"]));
  if (usage === undefined && telemetry === undefined && contextUsage === undefined) return next;

  const merge = (patch: Partial<MiniMaxUsageAccumulator>): void => {
    next = { ...next, ...patch, updatedAt };
  };

  if (usage !== undefined) {
    const inputTokens = finiteNonNegativeInteger(usage["input_tokens"]);
    const outputTokens = finiteNonNegativeInteger(usage["output_tokens"]);
    const totalTokens = finiteNonNegativeInteger(usage["total_tokens"]);
    const cachedInputTokens = finiteNonNegativeInteger(usage["cache_read"]);
    const contextWindow = finiteNonNegativeInteger(usage["context_window"]);
    const decodeDurationMs = finiteNonNegativeInteger(usage["decode_duration_ms"]);
    const requestDurationMs = finiteNonNegativeInteger(usage["request_duration_ms"]);
    merge({
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(contextWindow === undefined || contextWindow <= 0 ? {} : { contextWindow }),
      ...(decodeDurationMs === undefined ? {} : { decodeDurationMs }),
      ...(requestDurationMs === undefined ? {} : { requestDurationMs }),
      // `total_tokens` counts the whole prompt, so it is the used-token figure.
      ...(totalTokens === undefined ? {} : { providerTokens: totalTokens }),
    });
  }

  if (telemetry !== undefined) {
    const providerTokens = finiteNonNegativeInteger(telemetry["providerTokens"]);
    const localTokens = finiteNonNegativeInteger(telemetry["localTokens"]);
    merge({
      ...(providerTokens === undefined ? {} : { providerTokens }),
      ...(localTokens === undefined ? {} : { localTokens }),
    });
  }

  // `context_usage` is the anchored figure (`totalCountSource:
  // PROVIDER_USAGE_ANCHORED`), so it is folded last and wins over both the
  // completion chunk's `total_tokens` and the telemetry's estimate.
  if (contextUsage !== undefined) {
    const usedTokens = finiteNonNegativeInteger(contextUsage["usedTokens"]);
    const contextWindowTokens = finiteNonNegativeInteger(contextUsage["contextWindowTokens"]);
    merge({
      ...(usedTokens === undefined ? {} : { providerTokens: usedTokens }),
      ...(contextWindowTokens === undefined || contextWindowTokens <= 0
        ? {}
        : { contextWindow: contextWindowTokens }),
    });
  }

  return next;
};

const asUsageRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * The turn's usage, or `null` when the app-server reported nothing. A turn that
 * never reported usage must not claim a zero-token window.
 */
export const toMiniMaxTurnTokenUsage = (
  accumulator: MiniMaxUsageAccumulator,
): OrchestrationV2ProviderTurnTokenUsage | null => {
  const usedTokens = accumulator.providerTokens ?? accumulator.localTokens;
  if (usedTokens === undefined || accumulator.updatedAt === undefined) return null;
  return {
    usedTokens,
    ...(accumulator.contextWindow === undefined ? {} : { maxTokens: accumulator.contextWindow }),
    ...(accumulator.inputTokens === undefined ? {} : { inputTokens: accumulator.inputTokens }),
    ...(accumulator.outputTokens === undefined ? {} : { outputTokens: accumulator.outputTokens }),
    ...(accumulator.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: accumulator.cachedInputTokens }),
    updatedAt: accumulator.updatedAt,
  };
};

/**
 * The per-turn totals the details panel sums. `providerTurn.tokenUsage` drives
 * the context row only; the input / cache / output / speed rows read this.
 */
export const toMiniMaxTurnTokenUsageTotals = (
  accumulator: MiniMaxUsageAccumulator,
): TurnTokenUsage | null => {
  const usedTokens = accumulator.providerTokens ?? accumulator.localTokens;
  if (usedTokens === undefined || accumulator.updatedAt === undefined) return null;

  const generationMs = accumulator.decodeDurationMs;
  const requestDurationMs = accumulator.requestDurationMs;
  // Everything before decoding is the wait for the first token.
  const firstTokenMs =
    generationMs === undefined || requestDurationMs === undefined
      ? undefined
      : Math.max(0, requestDurationMs - generationMs);
  const timing =
    generationMs === undefined || generationMs <= 0
      ? {}
      : {
          timing: {
            generationMs,
            ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
          },
        };

  const common = {
    usageScope: "main_agent",
    // The app-server reports the main agent's own counters only; it sends no
    // separate ledger for subagent or compaction work, so this stays false even
    // though MiniMax does run subagents.
    hasSubagents: false,
    ...(accumulator.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: accumulator.cachedInputTokens }),
    ...timing,
  } as const;

  if (accumulator.inputTokens === undefined || accumulator.outputTokens === undefined) {
    return {
      ...common,
      usageStatus: "partial",
      ...(accumulator.inputTokens === undefined ? {} : { inputTokens: accumulator.inputTokens }),
      ...(accumulator.outputTokens === undefined ? {} : { outputTokens: accumulator.outputTokens }),
    };
  }
  return {
    ...common,
    usageStatus: "complete",
    inputTokens: accumulator.inputTokens,
    outputTokens: accumulator.outputTokens,
  };
};
