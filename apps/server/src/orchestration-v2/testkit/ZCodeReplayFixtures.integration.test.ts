import { describe } from "@effect/vitest";

import { ZCodeOrchestratorReplayHarness } from "../Adapters/ZCodeAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("ZCode replay fixtures", () => {
  itRunsReplayFixtures("zcode", (input) =>
    runReplayFixture({ ...input, harness: ZCodeOrchestratorReplayHarness }),
  );
});
