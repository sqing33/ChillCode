import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";
import { MINIMAX_TOOL_TURN_ANSWER } from "./input.ts";

/**
 * A recorded tool-using MiniMax turn must project the command the agent ran as a
 * row of its own, next to the answer. Before the adapter read `tool_calls`, such
 * a turn reached the transcript as the answer alone.
 */
export function assertMiniMaxToolTurnOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1 });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);

  const toolRows = projection.turnItems.filter(
    (item) => item.type === "command_execution" || item.type === "dynamic_tool",
  );
  assert.isAtLeast(toolRows.length, 1, "the recorded tool call must reach the projection");
  assert.isAtLeast(
    toolRows.filter((item) => item.status === "completed").length,
    1,
    "a tool row must settle with the result the recording reported",
  );

  const command = projection.turnItems.find((item) => item.type === "command_execution");
  assert.isDefined(command, "the shell call must project as a command row");
  assert.equal(
    command.type === "command_execution" ? command.input : undefined,
    "echo hi",
    "the command row carries the command the agent ran",
  );

  // The recording's first chunk is thinking, which used to be dropped entirely.
  const reasoning = projection.turnItems.find((item) => item.type === "reasoning");
  assert.isDefined(reasoning, "the recorded thinking must reach the projection");
  assert.isAtLeast(
    reasoning.type === "reasoning" ? reasoning.text.length : 0,
    1,
    "the reasoning row carries the thinking text",
  );

  const assistantText = projection.turnItems
    .filter((item) => item.type === "assistant_message")
    .map((item) => (item.type === "assistant_message" ? item.text : ""))
    .join("");
  assert.include(
    assistantText,
    MINIMAX_TOOL_TURN_ANSWER,
    "the recorded assistant answer must reach the projection",
  );

  const turn = projection.providerTurns[0];
  assert.isNotNull(turn?.completedAt, "the provider turn must settle");
}
