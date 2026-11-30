import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";
import { MINIMAX_BASIC_TURN_ANSWER } from "./input.ts";

/**
 * A recorded MiniMax turn must create a session, submit the prompt, project the
 * assistant's answer, and settle the turn. This proves the adapter reads the
 * app-server's own tunnel frames rather than guessing at them.
 */
export function assertMiniMaxBasicTurnOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1 });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);

  const assistantText = projection.turnItems
    .filter((item) => item.type === "assistant_message")
    .map((item) => (item.type === "assistant_message" ? item.text : ""))
    .join("");
  assert.include(
    assistantText,
    MINIMAX_BASIC_TURN_ANSWER,
    "the recorded assistant answer must reach the projection",
  );

  assert.isAtLeast(projection.providerTurns.length, 1, "the provider turn must be recorded");
  const turn = projection.providerTurns[0];
  assert.isNotNull(turn?.completedAt, "the provider turn must settle");
}
