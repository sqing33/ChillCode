import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

export type BreakerState = "closed" | "open" | "half-open";

export interface BreakerConfig {
  /** Consecutive failures that trip the breaker. */
  readonly failureThreshold: number;
  /** How long the breaker stays open before one probe is allowed through. */
  readonly cooldownMs: number;
}

export interface BreakerSnapshot {
  readonly state: BreakerState;
  readonly consecutiveFailures: number;
  readonly openedAtMs: number | undefined;
}

const DEFAULT_CONFIG: BreakerConfig = { failureThreshold: 3, cooldownMs: 30_000 };

export interface CircuitBreaker {
  readonly snapshot: Effect.Effect<BreakerSnapshot>;
  /** False while the breaker is open and its cooldown has not elapsed. */
  readonly allows: Effect.Effect<boolean>;
  readonly recordSuccess: Effect.Effect<void>;
  readonly recordFailure: Effect.Effect<void>;
}

/**
 * One breaker per channel. A tripped breaker stops sending a channel traffic until its cooldown
 * elapses, then lets a single probe through; a success closes it, a failure re-opens it.
 */
export const makeCircuitBreaker = Effect.fn("CircuitBreaker.make")(function* (
  config: BreakerConfig = DEFAULT_CONFIG,
): Effect.fn.Return<CircuitBreaker> {
  const state = yield* Ref.make<BreakerSnapshot>({
    state: "closed",
    consecutiveFailures: 0,
    openedAtMs: undefined,
  });

  const allows = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    if (current.state !== "open") return true;
    const now = yield* Clock.currentTimeMillis;
    return current.openedAtMs !== undefined && now - current.openedAtMs >= config.cooldownMs;
  });

  const recordSuccess = Ref.update(state, () => ({
    state: "closed" as const,
    consecutiveFailures: 0,
    openedAtMs: undefined,
  }));

  const recordFailure = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(state, (current) => {
      const failures = current.consecutiveFailures + 1;
      const tripped = current.state === "half-open" || failures >= config.failureThreshold;
      return {
        state: tripped ? ("open" as const) : current.state,
        consecutiveFailures: failures,
        openedAtMs: tripped ? now : current.openedAtMs,
      };
    });
  });

  return { snapshot: Ref.get(state), allows, recordSuccess, recordFailure };
});
