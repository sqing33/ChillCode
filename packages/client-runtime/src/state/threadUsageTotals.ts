import {
  isToolLifecycleItemType,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type TurnTokenUsage,
} from "@t3tools/contracts";

import type { ThreadStructureTurnItem } from "./models.ts";

/**
 * Model work the main agent's own counters leave out: native subagents plus context compaction,
 * as the provider's process-wide ledger records them. The cache counts are parts of
 * `inputTokens` and null when any contributing turn could not split them.
 */
export interface ThreadOtherUsage {
  readonly inputTokens: number;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly outputTokens: number;
}

/**
 * A thread's token and activity totals, as dsh-context counts them: one turn per run the
 * user sent, one step per model request. A counter is null when the providers reported
 * nothing for it, so a surface shows "—" rather than a zero that reads as "none used".
 */
export interface ThreadUsageTotals {
  /** Runs that were not rolled back. */
  readonly turns: number;
  /** Provider turns on the thread's provider threads: one model request each. */
  readonly steps: number;
  /** Billed input tokens, which include cache reads and cache writes. */
  readonly inputTokens: number | null;
  /** Cache reads, a subset of `inputTokens`. */
  readonly cachedInputTokens: number | null;
  /** Cache writes, a subset of `inputTokens`. */
  readonly cacheCreationTokens: number | null;
  /** Output tokens, which include reasoning. */
  readonly outputTokens: number | null;
  /** Reasoning tokens, a subset of `outputTokens`. */
  readonly reasoningOutputTokens: number | null;
  /** Output tokens per second of generation, or null when no turn reported timing. */
  readonly outputTokensPerSecond: number | null;
  /** Median request-to-first-token across timed turns, or null when none reported it. */
  readonly firstTokenMs: number | null;
  /** Tool calls the thread made. */
  readonly toolCalls: number;
  /** Subagents the thread spawned. */
  readonly subagents: number;
  /** Subagent and compaction usage beyond the counters above, or null when none was reported. */
  readonly otherUsage: ThreadOtherUsage | null;
}

/** A speed above this is a broken measurement (a clock jump), not a fast model. */
const MAX_CREDIBLE_TOKENS_PER_SECOND = 1000;

function sumKnown(values: ReadonlyArray<number | undefined>): number | null {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
}

function median(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle]!;
  return sorted.length % 2 === 1 ? upper : Math.round((sorted[middle - 1]! + upper) / 2);
}

/** Root turns only: a provider's native subagent turn belongs to its own thread's ledger. */
function rootProviderTurns(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  providerThreadIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationV2ProviderTurn> {
  return turns.filter(
    (turn) =>
      turn.promptDropped !== true &&
      (turn.providerThreadId === null || providerThreadIds.has(turn.providerThreadId)),
  );
}

function sumOtherUsage(usages: ReadonlyArray<TurnTokenUsage>): ThreadOtherUsage | null {
  const others = usages.flatMap((usage) =>
    usage.otherUsage === undefined ? [] : [usage.otherUsage],
  );
  const inputTokens = others.reduce((sum, other) => sum + other.inputTokens, 0);
  const outputTokens = others.reduce((sum, other) => sum + other.outputTokens, 0);
  if (inputTokens + outputTokens <= 0) return null;
  const splitKnown = others.every(
    (other) => other.cachedInputTokens !== undefined && other.cacheCreationTokens !== undefined,
  );
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: splitKnown
      ? others.reduce((sum, other) => sum + (other.cachedInputTokens ?? 0), 0)
      : null,
    cacheCreationTokens: splitKnown
      ? others.reduce((sum, other) => sum + (other.cacheCreationTokens ?? 0), 0)
      : null,
  };
}

function countedRuns(runs: ReadonlyArray<OrchestrationV2Run>): ReadonlyArray<OrchestrationV2Run> {
  return runs.filter((run) => run.status !== "rolled_back");
}

/** Turn-item types that are one tool invocation each. */
function isToolCallItem(item: ThreadStructureTurnItem): boolean {
  if (item.type === "dynamic_tool") return true;
  return item.type !== "subagent" && isToolLifecycleItemType(item.type);
}

export function deriveThreadUsageTotals(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerThreads: ReadonlyArray<{ readonly id: string }>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly visibleTurnItems: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>;
  readonly subagents: ReadonlyArray<unknown>;
}): ThreadUsageTotals {
  const providerThreadIds = new Set(input.providerThreads.map((thread) => thread.id));
  const turns = rootProviderTurns(input.providerTurns, providerThreadIds);
  const usages = turns
    .map((turn) => turn.turnTokenUsage)
    .filter((usage): usage is TurnTokenUsage => usage !== undefined);

  // Speed is output tokens over generation time, summed across turns rather than averaged,
  // so one long turn does not weigh the same as a short one.
  let timedOutputTokens = 0;
  let timedGenerationMs = 0;
  const firstTokenSamples: number[] = [];
  for (const usage of usages) {
    const timing = usage.timing;
    if (timing?.generationMs === undefined || timing.generationMs <= 0) continue;
    const output = usage.outputTokens ?? 0;
    const rate = output / (timing.generationMs / 1000);
    if (rate > MAX_CREDIBLE_TOKENS_PER_SECOND) continue;
    timedOutputTokens += output;
    timedGenerationMs += timing.generationMs;
    if (timing.firstTokenMs !== undefined) firstTokenSamples.push(timing.firstTokenMs);
  }

  return {
    turns: countedRuns(input.runs).length,
    steps: turns.length,
    inputTokens: sumKnown(usages.map((usage) => usage.inputTokens)),
    cachedInputTokens: sumKnown(usages.map((usage) => usage.cachedInputTokens)),
    cacheCreationTokens: sumKnown(usages.map((usage) => usage.cacheCreationTokens)),
    outputTokens: sumKnown(usages.map((usage) => usage.outputTokens)),
    reasoningOutputTokens: sumKnown(usages.map((usage) => usage.reasoningTokens)),
    outputTokensPerSecond:
      timedGenerationMs > 0 ? timedOutputTokens / (timedGenerationMs / 1000) : null,
    firstTokenMs: median(firstTokenSamples),
    toolCalls: input.visibleTurnItems.filter(({ item }) => isToolCallItem(item)).length,
    subagents: input.subagents.length,
    otherUsage: sumOtherUsage(usages),
  };
}

/** Cache reads as a share of billed input, or null when input is unknown or zero. */
export function cacheHitPercent(totals: ThreadUsageTotals): number | null {
  if (totals.inputTokens === null || totals.cachedInputTokens === null) return null;
  if (totals.inputTokens <= 0) return null;
  return (totals.cachedInputTokens / totals.inputTokens) * 100;
}
