import type { ThreadUsageTotals } from "@t3tools/client-runtime/state/thread-usage-totals";

/** Compact token count, matching the context window row: 940, 1.2k, 47k, 1.24m. */
export function formatUsageTokens(value: number | null): string {
  // oxlint-disable-next-line t3code/no-em-dash-copy -- a dash marks unreported data, not copy.
  if (value === null || !Number.isFinite(value)) return "—";
  if (value < 1_000) return `${Math.round(value)}`;
  if (value < 10_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (value < 999_500) return `${Math.round(value / 1_000)}k`;
  return `${(value / 1_000_000).toFixed(2).replace(/0$/, "").replace(/\.0$/, "")}m`;
}

/** A share of billed input, to one decimal: 87.4%. Null when input is unknown or zero. */
export function formatCacheHitPercent(totals: ThreadUsageTotals): string | null {
  if (totals.inputTokens === null || totals.cachedInputTokens === null || totals.inputTokens <= 0) {
    return null;
  }
  return `${((totals.cachedInputTokens / totals.inputTokens) * 100).toFixed(1)}%`;
}

/**
 * Billed input minus the cache reads and writes the panel lists on their own rows, or null when
 * input is unknown. A provider that reports no cache counters leaves the whole input here.
 */
export function uncachedInputTokens(totals: ThreadUsageTotals): number | null {
  if (totals.inputTokens === null) return null;
  const cached = (totals.cachedInputTokens ?? 0) + (totals.cacheCreationTokens ?? 0);
  return Math.max(0, totals.inputTokens - cached);
}

/**
 * The subagent and compaction block's rows. Input excludes the cache reads and writes listed on
 * their own rows, as the main rows do; the cache rows are null when the provider cannot split them.
 */
export function otherUsageRows(totals: ThreadUsageTotals): {
  readonly input: number;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly output: number;
} | null {
  const other = totals.otherUsage;
  if (other === null) return null;
  const split = other.cachedInputTokens !== null && other.cacheCreationTokens !== null;
  const cached = (other.cachedInputTokens ?? 0) + (other.cacheCreationTokens ?? 0);
  return {
    input: split ? Math.max(0, other.inputTokens - cached) : other.inputTokens,
    cacheRead: other.cachedInputTokens,
    cacheWrite: other.cacheCreationTokens,
    output: other.outputTokens,
  };
}

/** Main agent plus subagents and compaction, with input including cache, to match an API bill. */
export function combinedUsageTotals(
  totals: ThreadUsageTotals,
): { readonly input: number; readonly output: number } | null {
  if (totals.otherUsage === null) return null;
  return {
    input: (totals.inputTokens ?? 0) + totals.otherUsage.inputTokens,
    output: (totals.outputTokens ?? 0) + totals.otherUsage.outputTokens,
  };
}

/** Output tokens per second, rounded: 138. Null when no turn reported generation time. */
export function formatTokensPerSecond(rate: number | null): string | null {
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return null;
  return `${Math.round(rate)}`;
}

/** Seconds to first token, to one decimal under 10s: 2.4s, 12s. */
export function formatFirstToken(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const seconds = ms / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

/** None of the totals a row needs were reported, so the row has nothing to say. */
export function hasAnyUsageTotals(totals: ThreadUsageTotals): boolean {
  return (
    totals.steps > 0 ||
    totals.inputTokens !== null ||
    totals.outputTokens !== null ||
    totals.outputTokensPerSecond !== null ||
    totals.toolCalls > 0
  );
}
