import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  field,
  projectionFor,
} from "../shared.ts";
import { KIMI_BASIC_TURN_ANSWER } from "./input.ts";

/**
 * A recorded Kimi turn must create a session, configure it, submit the prompt,
 * project the assistant's answer, and settle the turn. This proves the adapter
 * reads Kimi's own transcript operations rather than guessing at them.
 */
export function assertKimiBasicTurnOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const outbound = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" ? [entry.frame] : [],
  );
  const calls = outbound
    .map((frame) => field(frame, "http"))
    .filter((call): call is Record<string, unknown> => typeof call === "object" && call !== null);
  const paths = calls.map((call) => String(field(call, "path")));
  assert.include(paths, "/api/v1/sessions", "the adapter must create a Kimi session");
  assert.isTrue(
    paths.some((path) => path.endsWith("/profile")),
    "the adapter must configure the session it created",
  );
  assert.isTrue(
    paths.some((path) => path.endsWith("/prompts")),
    "the adapter must submit the prompt to Kimi",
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
    KIMI_BASIC_TURN_ANSWER,
    "the recorded assistant answer must reach the projection",
  );

  assert.isAtLeast(projection.providerTurns.length, 1, "the provider turn must be recorded");
  const turn = projection.providerTurns[0];
  assert.isNotNull(turn?.completedAt, "the provider turn must settle");
}
