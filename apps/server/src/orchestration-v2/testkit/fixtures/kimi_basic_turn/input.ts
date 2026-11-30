import type { OrchestratorFixtureInput } from "../shared.ts";

/** The word the recorded Kimi turn answers with, so a replay can assert it. */
export const KIMI_BASIC_TURN_ANSWER = "pong";

export function kimiBasicTurnInput(): OrchestratorFixtureInput {
  return {
    steps: [
      {
        type: "message",
        text: `Reply with exactly one word: ${KIMI_BASIC_TURN_ANSWER}`,
      },
    ],
  };
}
