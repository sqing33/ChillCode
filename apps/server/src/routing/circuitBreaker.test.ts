import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { makeCircuitBreaker } from "./circuitBreaker.ts";

describe("circuit breaker", () => {
  it("stays closed until the failure threshold, then refuses traffic", () =>
    Effect.gen(function* () {
      const breaker = yield* makeCircuitBreaker({ failureThreshold: 2, cooldownMs: 60_000 });
      expect(yield* breaker.allows).toBe(true);
      yield* breaker.recordFailure;
      expect(yield* breaker.allows).toBe(true);
      yield* breaker.recordFailure;
      expect(yield* breaker.allows).toBe(false);
      expect((yield* breaker.snapshot).state).toBe("open");
    }).pipe(Effect.runPromise));

  it("closes again after a success", () =>
    Effect.gen(function* () {
      const breaker = yield* makeCircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 });
      yield* breaker.recordFailure;
      expect(yield* breaker.allows).toBe(false);
      yield* breaker.recordSuccess;
      expect(yield* breaker.allows).toBe(true);
      expect((yield* breaker.snapshot).consecutiveFailures).toBe(0);
    }).pipe(Effect.runPromise));

  it("lets a probe through once the cooldown has elapsed", () =>
    Effect.gen(function* () {
      const breaker = yield* makeCircuitBreaker({ failureThreshold: 1, cooldownMs: 0 });
      yield* breaker.recordFailure;
      expect(yield* breaker.allows).toBe(true);
    }).pipe(Effect.runPromise));
});
