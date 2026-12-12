export interface ClaudeTurnTimingState {
  lastInputAtMs: number;
  call: { readonly messageStartAtMs: number; contentStartAtMs: number | undefined } | undefined;
  readonly firstTokenSamplesMs: Array<number>;
  generationMs: number;
}

export function makeClaudeTurnTiming(turnStartedAtMs: number): ClaudeTurnTimingState {
  return {
    lastInputAtMs: turnStartedAtMs,
    call: undefined,
    firstTokenSamplesMs: [],
    generationMs: 0,
  };
}

/** A main-thread user or tool-result message: the CLI fires the next API request right after it. */
export function noteClaudeInput(state: ClaudeTurnTimingState, atMs: number): void {
  state.lastInputAtMs = atMs;
}

export function noteClaudeMessageStart(state: ClaudeTurnTimingState, atMs: number): void {
  closeCall(state, atMs);
  state.call = { messageStartAtMs: atMs, contentStartAtMs: undefined };
}

export function noteClaudeContentStart(state: ClaudeTurnTimingState, atMs: number): void {
  const call = state.call;
  if (call === undefined || call.contentStartAtMs !== undefined) return;
  call.contentStartAtMs = atMs;
  state.firstTokenSamplesMs.push(Math.max(0, call.messageStartAtMs - state.lastInputAtMs));
}

export function noteClaudeMessageStop(state: ClaudeTurnTimingState, atMs: number): void {
  closeCall(state, atMs);
}

function closeCall(state: ClaudeTurnTimingState, atMs: number): void {
  const call = state.call;
  state.call = undefined;
  if (call?.contentStartAtMs === undefined) return;
  state.generationMs += Math.max(0, atMs - call.contentStartAtMs);
}

function median(values: ReadonlyArray<number>): number {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Turn speed from per-call stamps: time to first token is the median across API calls, and
 * generation counts only streaming time, not tool execution or waits between calls.
 * A turn that never streamed model output reports no timing rather than a zero speed.
 */
export function claudeTurnTimingResult(
  state: ClaudeTurnTimingState,
  completedAtMs: number,
): { firstTokenMs?: number; generationMs?: number } {
  closeCall(state, completedAtMs);
  if (state.firstTokenSamplesMs.length === 0) return {};
  return {
    firstTokenMs: median(state.firstTokenSamplesMs),
    generationMs: state.generationMs,
  };
}
