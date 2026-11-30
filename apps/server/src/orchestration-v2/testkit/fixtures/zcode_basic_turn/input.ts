import type { OrchestratorFixtureInput } from "../shared.ts";

/** The word the recorded ZCode turn answers with, so a replay can assert it. */
export const ZCODE_BASIC_TURN_ANSWER = "pong";

export function zcodeBasicTurnInput(): OrchestratorFixtureInput {
  return {
    steps: [
      {
        type: "message",
        text: `Reply with exactly one word: ${ZCODE_BASIC_TURN_ANSWER}`,
      },
    ],
  };
}
