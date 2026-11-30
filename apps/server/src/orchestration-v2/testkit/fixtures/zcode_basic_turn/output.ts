import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";
import { ZCODE_BASIC_TURN_ANSWER } from "./input.ts";

/**
 * A recorded ZCode turn must create a session, submit the prompt, project the
 * assistant's answer, and settle the turn. This proves the adapter reads ZCode's
 * own `session/event` frames rather than guessing at them.
 */
export function assertZCodeBasicTurnOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const outbound = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" ? [entry.frame] : [],
  );
  const methods = outbound
    .map((frame) => (frame as { stdio?: { frame?: { method?: unknown } } }).stdio?.frame?.method)
    .filter((method): method is string => typeof method === "string");
  assert.isTrue(
    methods.some((method) => method.includes("create")),
    "the adapter must create a ZCode session",
  );

  assertBaseProjection({ result, transcript, runCount: 1 });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);

  const assistantText = projection.turnItems
    .filter((item) => item.type === "assistant_message")
    .map((item) => (item.type === "assistant_message" ? item.text : ""))
    .join("");
  assert.include(
    assistantText,
    ZCODE_BASIC_TURN_ANSWER,
    "the recorded assistant answer must reach the projection",
  );

  assert.isAtLeast(projection.providerTurns.length, 1, "the provider turn must be recorded");
  const turn = projection.providerTurns[0];
  assert.isNotNull(turn?.completedAt, "the provider turn must settle");
}
