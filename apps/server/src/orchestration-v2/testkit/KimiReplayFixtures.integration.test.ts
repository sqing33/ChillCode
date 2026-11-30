import { describe } from "@effect/vitest";

import { KimiOrchestratorReplayHarness } from "../Adapters/KimiAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("Kimi Code replay fixtures", () => {
  itRunsReplayFixtures("kimiCode", (input) =>
    runReplayFixture({ ...input, harness: KimiOrchestratorReplayHarness }),
  );
});
