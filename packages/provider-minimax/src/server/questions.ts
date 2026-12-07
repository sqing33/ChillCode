// MiniMax asks through its own questionnaire routes: a pending request lists the
// steps to show, and an answer names the option ids the user picked.
import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";

import { asRecord, asString } from "./projection.ts";

export interface MiniMaxQuestionOption {
  readonly id: string;
  readonly label: string;
  readonly description: string | undefined;
}

export interface MiniMaxQuestionStep {
  readonly id: string;
  readonly header: string | undefined;
  readonly question: string;
  readonly selectionMode: string | undefined;
  readonly options: ReadonlyArray<MiniMaxQuestionOption>;
  readonly allowOther: boolean;
  readonly required: boolean;
}

export interface MiniMaxQuestionnaire {
  readonly id: string;
  readonly schemaVersion: string;
  readonly title: string | undefined;
  readonly sessionId: string | undefined;
  readonly agentName: string | undefined;
  readonly status: string | undefined;
  readonly steps: ReadonlyArray<MiniMaxQuestionStep>;
}

/** Statuses that mean the request is no longer waiting for the user. */
const SETTLED_STATUSES = new Set(["answered", "dismissed", "expired", "cancelled", "rejected"]);

export const miniMaxQuestionnaireSettled = (status: string | undefined) =>
  status !== undefined && SETTLED_STATUSES.has(status);

const optionOf = (value: unknown): MiniMaxQuestionOption | undefined => {
  const record = asRecord(value);
  const id = asString(record?.["id"]);
  const label = asString(record?.["label"]);
  if (id === undefined || label === undefined) return undefined;
  return { id, label, description: asString(record?.["description"]) };
};

const stepOf = (value: unknown): MiniMaxQuestionStep | undefined => {
  const record = asRecord(value);
  const id = asString(record?.["id"]);
  const question = asString(record?.["question"]);
  if (id === undefined || question === undefined) return undefined;
  const options = record?.["options"];
  return {
    id,
    question,
    header: asString(record?.["header"]),
    selectionMode: asString(record?.["selection_mode"]),
    options: Array.isArray(options)
      ? options.flatMap((entry) => {
          const option = optionOf(entry);
          return option === undefined ? [] : [option];
        })
      : [],
    allowOther: record?.["allow_other"] === true,
    required: record?.["required"] !== false,
  };
};

const questionnaireOf = (value: unknown): MiniMaxQuestionnaire | undefined => {
  const record = asRecord(value);
  const id = asString(record?.["id"]);
  const schemaVersion = asString(record?.["schema_version"]);
  if (id === undefined || schemaVersion === undefined) return undefined;
  const requester = asRecord(record?.["requester"]);
  const steps = record?.["steps"];
  return {
    id,
    schemaVersion,
    title: asString(record?.["title"]),
    sessionId: asString(requester?.["session_id"]),
    agentName: asString(requester?.["agent_name"]),
    status: asString(record?.["status"]),
    steps: Array.isArray(steps)
      ? steps.flatMap((entry) => {
          const step = stepOf(entry);
          return step === undefined ? [] : [step];
        })
      : [],
  };
};

/** `GetPendingQuestionnaire` answers with the live request and any unanswered ones. */
export const decodeMiniMaxPendingQuestionnaires = (
  value: unknown,
): ReadonlyArray<MiniMaxQuestionnaire> => {
  const record = asRecord(value);
  const unanswered = record?.["unanswered_requests"];
  const candidates = [record?.["request"], ...(Array.isArray(unanswered) ? unanswered : [])];
  const seen = new Set<string>();
  return candidates.flatMap((entry) => {
    const questionnaire = questionnaireOf(entry);
    if (questionnaire === undefined || seen.has(questionnaire.id)) return [];
    seen.add(questionnaire.id);
    return [questionnaire];
  });
};

/** One card question per step; an option carries its MiniMax id as its value. */
export const miniMaxQuestions = (
  questionnaire: MiniMaxQuestionnaire,
): ReadonlyArray<OrchestrationV2UserInputQuestion> =>
  questionnaire.steps.map((step) => ({
    id: step.id,
    header: step.header ?? questionnaire.title ?? "MiniMax Code",
    question: step.question,
    options: step.options.map((option) => ({
      label: option.label,
      description: option.description ?? option.label,
      value: option.id,
    })),
    multiSelect: step.selectionMode === "multiple",
    allowCustomAnswer: step.allowOther || step.options.length === 0,
    required: step.required,
  }));

const answerValues = (raw: unknown): ReadonlyArray<string> => {
  const values = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  return values.flatMap((value) => (typeof value === "string" && value.length > 0 ? [value] : []));
};

/**
 * The reply MiniMax expects. A card answer names options by label or by the id
 * the option carries, and anything else is the user's own text.
 */
export const miniMaxQuestionnaireReply = (input: {
  readonly questionnaire: MiniMaxQuestionnaire;
  readonly answers: ProviderUserInputAnswers | undefined;
}): {
  readonly schema_version: string;
  readonly answers: ReadonlyArray<Record<string, unknown>>;
} => ({
  schema_version: input.questionnaire.schemaVersion,
  answers: input.questionnaire.steps.map((step) => {
    const values = answerValues(input.answers?.[step.id]);
    const optionFor = (value: string) =>
      step.options.find((option) => option.id === value || option.label === value);
    const selected = [...new Set(values.flatMap((value) => optionFor(value)?.id ?? []))];
    const otherText = values.filter((value) => optionFor(value) === undefined).join("\n");
    return {
      step_id: step.id,
      ...(selected.length > 0 ? { selected_option_ids: selected } : {}),
      ...(otherText.length > 0 ? { selected_other: true, other_text: otherText } : {}),
      ...(selected.length === 0 && otherText.length === 0 ? { skipped: true } : {}),
    };
  }),
});
