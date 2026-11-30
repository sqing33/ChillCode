import type { OrchestrationV2Run } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveComposerRunTiming } from "./composerRunDuration.logic";

const at = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, second));
const ms = (second: number) => DateTime.toEpochMillis(at(second));

function run(
  ordinal: number,
  input: {
    status: OrchestrationV2Run["status"];
    requestedAt?: DateTime.Utc;
    startedAt?: DateTime.Utc | null;
    completedAt?: DateTime.Utc | null;
  },
) {
  return {
    ordinal,
    status: input.status,
    requestedAt: input.requestedAt ?? at(0),
    startedAt: input.startedAt ?? null,
    completedAt: input.completedAt ?? null,
  };
}

describe("deriveComposerRunTiming", () => {
  it("times the latest run from its start to its completion", () => {
    const timing = deriveComposerRunTiming([
      run(1, { status: "completed", startedAt: at(0), completedAt: at(30) }),
      run(2, { status: "completed", startedAt: at(60), completedAt: at(90) }),
    ]);
    expect(timing).toEqual({ startMs: ms(60), endMs: ms(90) });
  });

  it("leaves an open run ticking", () => {
    expect(deriveComposerRunTiming([run(1, { status: "running", startedAt: at(5) })])).toEqual({
      startMs: ms(5),
      endMs: null,
    });
  });

  it("falls back to the request time while the provider has not started the run", () => {
    expect(
      deriveComposerRunTiming([
        run(1, { status: "starting", requestedAt: at(2), startedAt: null }),
      ]),
    ).toEqual({ startMs: ms(2), endMs: null });
  });

  it("skips a rolled back run, whose completion is the rollback time", () => {
    const timing = deriveComposerRunTiming([
      run(1, { status: "completed", startedAt: at(0), completedAt: at(30) }),
      run(2, { status: "rolled_back", startedAt: at(60), completedAt: at(600) }),
    ]);
    expect(timing).toEqual({ startMs: ms(0), endMs: ms(30) });
  });

  it("has nothing to show before the first run", () => {
    expect(deriveComposerRunTiming([])).toBeNull();
  });
});
