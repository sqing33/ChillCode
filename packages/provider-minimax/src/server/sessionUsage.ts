import type { TurnTokenUsage } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * MiniMax Code keeps its own token ledger, served as `GET /session/:id/usage`.
 * The prompt stream reports one completion chunk's counters, so a turn that ran
 * a tool loop reports its last call; the ledger records every call the session
 * made, plus cache writes and reasoning tokens the stream never carries.
 */

const counter = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
};

/** One recorded model call. `ts` is when the call happened, not when it was committed. */
export const MiniMaxSessionUsageRow = Schema.Struct({
  session_id: Schema.optional(Schema.String),
  agent_name: Schema.optional(Schema.String),
  turn_id: Schema.optional(Schema.String),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  ts: Schema.optional(Schema.Number),
  input_tokens: Schema.optional(Schema.Number),
  output_tokens: Schema.optional(Schema.Number),
  reasoning_tokens: Schema.optional(Schema.Number),
  cache_read_tokens: Schema.optional(Schema.Number),
  cache_write_tokens: Schema.optional(Schema.Number),
});
export type MiniMaxSessionUsageRow = typeof MiniMaxSessionUsageRow.Type;

export const MiniMaxSessionUsage = Schema.Struct({
  rows: Schema.optional(Schema.Array(MiniMaxSessionUsageRow)),
});
export const decodeMiniMaxSessionUsage = Schema.decodeUnknownOption(MiniMaxSessionUsage);

export interface MiniMaxLedgerTurnTotals {
  /** Billed input: the uncached prompt plus the cache reads and writes. */
  readonly inputTokens: number;
  /** Cache reads, a subset of `inputTokens`. */
  readonly cachedInputTokens: number;
  /** Cache writes, a subset of `inputTokens`. */
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  /** The models the turn's calls ran on, in first-seen order. */
  readonly models: ReadonlyArray<string>;
}

/**
 * Sums the ledger rows one turn produced. `sinceMs` is the turn's start: rows
 * carry the time of the call they record, which is what separates this turn's
 * calls from the earlier ones in the same session. `null` means the ledger has
 * nothing for the turn, so the caller keeps the stream's own counters.
 */
export const miniMaxLedgerTurnTotals = (
  rows: ReadonlyArray<MiniMaxSessionUsageRow>,
  sinceMs: number,
): MiniMaxLedgerTurnTotals | null => {
  const models = new Set<string>();
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let matched = 0;

  for (const row of rows) {
    const ts = row.ts;
    if (typeof ts !== "number" || !Number.isFinite(ts) || ts < sinceMs) continue;
    matched += 1;
    // The ledger's `input_tokens` counts the uncached prompt only, so the reads
    // and writes are folded in to keep both a subset of the billed input.
    const uncached = counter(row.input_tokens);
    const cacheRead = counter(row.cache_read_tokens);
    const cacheWrite = counter(row.cache_write_tokens);
    inputTokens += uncached + cacheRead + cacheWrite;
    cachedInputTokens += cacheRead;
    cacheCreationTokens += cacheWrite;
    outputTokens += counter(row.output_tokens);
    reasoningTokens += counter(row.reasoning_tokens);
    const model = row.model;
    if (typeof model === "string" && model.trim().length > 0) models.add(model.trim());
  }

  if (matched === 0) return null;
  return {
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    models: [...models],
  };
};

/**
 * The turn's totals rows from the ledger. The ledger records no durations, so
 * the stream's timing is kept; `hasSubagents` stays whatever the stream said,
 * because a subagent's calls are recorded under the subagent's own session.
 */
export const toMiniMaxLedgerTurnTokenUsage = (
  totals: MiniMaxLedgerTurnTotals,
  streamTotals: TurnTokenUsage | null,
): TurnTokenUsage => ({
  usageScope: "main_agent",
  usageStatus: "complete",
  inputTokens: totals.inputTokens,
  outputTokens: totals.outputTokens,
  cachedInputTokens: totals.cachedInputTokens,
  cacheCreationTokens: totals.cacheCreationTokens,
  reasoningTokens: totals.reasoningTokens,
  hasSubagents: streamTotals?.hasSubagents ?? false,
  ...(streamTotals?.timing === undefined ? {} : { timing: streamTotals.timing }),
  ...(totals.models.length === 0 ? {} : { models: [...totals.models] }),
});
