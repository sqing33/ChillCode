import { expect, it } from "@effect/vitest";

import {
  decodeMiniMaxPendingQuestionnaires,
  miniMaxQuestionnaireReply,
  miniMaxQuestionnaireSettled,
  miniMaxQuestions,
  type MiniMaxQuestionnaire,
} from "./questions.ts";

const questionnaire = {
  schema_version: "1",
  id: "questionnaire-1",
  title: "Pick a title",
  requester: { session_id: "native-session-1", agent_name: "mavis" },
  presentation: {
    replace_composer: false,
    show_progress: true,
    allow_back_navigation: false,
  },
  steps: [
    {
      id: "step-1",
      header: "Commit title",
      question: "Which title?",
      selection_mode: "single",
      allow_other: true,
      other_placeholder: "Something else",
      required: true,
      options: [
        { id: "opt-1", label: "feat: subagents" },
        { id: "opt-2", label: "fix: questions", description: "the other one" },
      ],
    },
    {
      id: "step-2",
      question: "Anything to add?",
      selection_mode: "multiple",
      allow_other: false,
      other_placeholder: "",
      required: false,
    },
  ],
} as const;

const decoded = (): MiniMaxQuestionnaire => {
  const result = decodeMiniMaxPendingQuestionnaires({ request: questionnaire });
  const first = result[0];
  if (first === undefined) throw new Error("the fixture did not decode");
  return first;
};

it("reads the pending request and the unanswered ones once each", () => {
  const result = decodeMiniMaxPendingQuestionnaires({
    request: questionnaire,
    unanswered_requests: [questionnaire, { ...questionnaire, id: "questionnaire-2" }],
  });
  expect(result.map((entry) => entry.id)).toEqual(["questionnaire-1", "questionnaire-2"]);
  expect(result[0]?.sessionId).toBe("native-session-1");
  expect(result[0]?.agentName).toBe("mavis");
  expect(result[0]?.schemaVersion).toBe("1");
});

it("reads nothing from a pending answer that is not one", () => {
  expect(decodeMiniMaxPendingQuestionnaires(undefined)).toEqual([]);
  expect(decodeMiniMaxPendingQuestionnaires({ request: { id: "x" } })).toEqual([]);
  expect(decodeMiniMaxPendingQuestionnaires({ request: { steps: [] } })).toEqual([]);
});

it("maps a step onto a card question, carrying the option id as its value", () => {
  const questions = miniMaxQuestions(decoded());
  expect(questions).toHaveLength(2);
  expect(questions[0]).toEqual({
    id: "step-1",
    header: "Commit title",
    question: "Which title?",
    options: [
      { label: "feat: subagents", description: "feat: subagents", value: "opt-1" },
      { label: "fix: questions", description: "the other one", value: "opt-2" },
    ],
    multiSelect: false,
    allowCustomAnswer: true,
    required: true,
  });
  expect(questions[1]).toMatchObject({
    id: "step-2",
    header: "Pick a title",
    options: [],
    multiSelect: true,
    allowCustomAnswer: true,
    required: false,
  });
});

it("answers a step by option label or by the id the option carries", () => {
  expect(
    miniMaxQuestionnaireReply({
      questionnaire: decoded(),
      answers: { "step-1": ["opt-1", "opt-1", "fix: questions"] },
    }).answers[0],
  ).toEqual({ step_id: "step-1", selected_option_ids: ["opt-1", "opt-2"] });
});

it("sends text the options do not name as the step's own answer", () => {
  expect(
    miniMaxQuestionnaireReply({
      questionnaire: decoded(),
      answers: { "step-1": "something else entirely" },
    }).answers[0],
  ).toEqual({
    step_id: "step-1",
    selected_other: true,
    other_text: "something else entirely",
  });
});

it("marks a step nobody answered as skipped", () => {
  expect(miniMaxQuestionnaireReply({ questionnaire: decoded(), answers: {} }).answers).toEqual([
    { step_id: "step-1", skipped: true },
    { step_id: "step-2", skipped: true },
  ]);
  expect(
    miniMaxQuestionnaireReply({ questionnaire: decoded(), answers: undefined }).answers[0],
  ).toEqual({ step_id: "step-1", skipped: true });
});

it("knows which request statuses are no longer waiting", () => {
  expect(miniMaxQuestionnaireSettled("answered")).toBe(true);
  expect(miniMaxQuestionnaireSettled("dismissed")).toBe(true);
  expect(miniMaxQuestionnaireSettled("pending")).toBe(false);
  expect(miniMaxQuestionnaireSettled(undefined)).toBe(false);
});
