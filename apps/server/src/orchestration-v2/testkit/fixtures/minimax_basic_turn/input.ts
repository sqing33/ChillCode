import type { OrchestratorFixtureInput } from "../shared.ts";

/** The word the recorded MiniMax turn answers with, so a replay can assert it. */
export const MINIMAX_BASIC_TURN_ANSWER = "pong";

export function minimaxBasicTurnInput(): OrchestratorFixtureInput {
  return {
    steps: [
      {
        type: "message",
        text: `Reply with exactly one word: ${MINIMAX_BASIC_TURN_ANSWER}`,
      },
    ],
  };
}
