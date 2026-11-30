import type { OrchestrationV2Run } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface ComposerRunTiming {
  /** Epoch ms the latest run began; the request time until the provider reports a start. */
  readonly startMs: number;
  /** Epoch ms it ended; null while the run is still open. */
  readonly endMs: number | null;
}

type TimedRun = Pick<
  OrchestrationV2Run,
  "ordinal" | "status" | "requestedAt" | "startedAt" | "completedAt"
>;

/**
 * The run the composer footer times: the highest-ordinal run that has not been rolled back. A
 * rollback restamps `completedAt` with the rollback time, so those runs are not work time.
 */
export function deriveComposerRunTiming(runs: ReadonlyArray<TimedRun>): ComposerRunTiming | null {
  let latest: TimedRun | null = null;
  for (const run of runs) {
    if (run.status === "rolled_back") continue;
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  if (latest === null) return null;
  const startMs = DateTime.toEpochMillis(latest.startedAt ?? latest.requestedAt);
  if (!Number.isFinite(startMs)) return null;
  if (latest.completedAt === null) return { startMs, endMs: null };
  const endMs = DateTime.toEpochMillis(latest.completedAt);
  return Number.isFinite(endMs) ? { startMs, endMs } : null;
}
