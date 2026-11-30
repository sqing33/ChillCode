import { describe } from "@effect/vitest";

import { MiniMaxOrchestratorReplayHarness } from "../Adapters/MiniMaxAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("MiniMax Code replay fixtures", () => {
  itRunsReplayFixtures("minimaxCode", (input) =>
    runReplayFixture({ ...input, harness: MiniMaxOrchestratorReplayHarness }),
  );
});
