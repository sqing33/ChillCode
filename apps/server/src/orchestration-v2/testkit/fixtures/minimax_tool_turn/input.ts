import type { OrchestratorFixtureInput } from "../shared.ts";

/** The word the recorded tool-using turn answers with, so a replay can assert it. */
export const MINIMAX_TOOL_TURN_ANSWER = "OK";

/**
 * A turn that has to run a command: the answer alone carries nothing the adapter
 * could project, so the replay proves the tool call reached the transcript.
 */
export function minimaxToolTurnInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: "用 bash 运行 echo hi，然后只回复 OK，不要做别的。" }],
  };
}
