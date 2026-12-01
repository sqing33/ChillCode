import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts";

/**
 * The app-server reports usage on the prompt stream. Two shapes carry it:
 *
 * - the completion chunk's `usage`, e.g.
 *   `{"total_tokens":44619,"context_window":512000,"input_tokens":44351,
 *     "output_tokens":12,"cache_read":256,...}`
 * - `context_usage_telemetry`, e.g.
 *   `{"localTokens":43550,"providerTokens":44607,"model":"MiniMax-M3.1-Flash"}`
 *
 * Without this the thread details panel has no context window and no token
 * totals, because `contextWindow` is derived from the turn's token usage.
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
  updatedAt: undefined,
});

/**
 * Folds one stream frame into the accumulator. Later frames win per field, so a
 * turn that reports usage more than once keeps the freshest numbers.
 */
export const accumulateMiniMaxUsage = (
  accumulator: MiniMaxUsageAccumulator,
  frame: Record<string, unknown>,
  updatedAt: string,
): MiniMaxUsageAccumulator => {
  let next = accumulator;

  const usage = asUsageRecord(frame["usage"]);
  const telemetry = asUsageRecord(frame["context_usage_telemetry"]);
  if (usage === undefined && telemetry === undefined) return next;

  const merge = (patch: Partial<MiniMaxUsageAccumulator>): void => {
    next = { ...next, ...patch, updatedAt };
  };

  if (usage !== undefined) {
    const inputTokens = finiteNonNegativeInteger(usage["input_tokens"]);
    const outputTokens = finiteNonNegativeInteger(usage["output_tokens"]);
    const totalTokens = finiteNonNegativeInteger(usage["total_tokens"]);
    const cachedInputTokens = finiteNonNegativeInteger(usage["cache_read"]);
    const contextWindow = finiteNonNegativeInteger(usage["context_window"]);
    merge({
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(contextWindow === undefined || contextWindow <= 0 ? {} : { contextWindow }),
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
