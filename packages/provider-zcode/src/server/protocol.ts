// ZCode's app-server protocol, read from the shipped `zcode.cjs`. The CLI and
// ZCode Desktop run the same bundle against ~/.zcode, so both see these sessions.
import * as Schema from "effect/Schema";

export const ZCODE_PROTOCOL_NAME = "ZCode Protocol";
export const ZCODE_PROTOCOL_VERSION = 1;

/** The workspace reference every session-scoped method takes. */
export const ZCodeWorkspace = Schema.Struct({
  workspaceKey: Schema.String,
  workspacePath: Schema.String,
});
export type ZCodeWorkspace = typeof ZCodeWorkspace.Type;

export const ZCodeSessionStatus = Schema.Literals(["idle", "running", "terminated"]);
export type ZCodeSessionStatus = typeof ZCodeSessionStatus.Type;

export const ZCodeSessionSummary = Schema.Struct({
  sessionId: Schema.String,
  title: Schema.optional(Schema.String),
  titleSource: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
  traceId: Schema.optional(Schema.String),
  sessionKind: Schema.optional(Schema.String),
  status: Schema.optional(ZCodeSessionStatus),
  createdAt: Schema.optional(Schema.Number),
  updatedAt: Schema.optional(Schema.Number),
  workspace: ZCodeWorkspace,
  model: Schema.optional(
    Schema.Struct({
      providerId: Schema.optional(Schema.String),
      modelId: Schema.optional(Schema.String),
    }),
  ),
});
export type ZCodeSessionSummary = typeof ZCodeSessionSummary.Type;

export const ZCodeSessionList = Schema.Struct({
  sessions: Schema.Array(ZCodeSessionSummary),
});
export const decodeZCodeSessionList = Schema.decodeUnknownOption(ZCodeSessionList);

/** The tool-call projection ZCode returns from `session/create` and `session/read`. */
export const ZCodeProjection = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
  turnCount: Schema.optional(Schema.Int),
  totalTokenCount: Schema.optional(Schema.Int),
  contextUsed: Schema.optional(Schema.Int),
  contextWindow: Schema.optional(Schema.Int),
  activeToolCalls: Schema.optional(Schema.Array(Schema.Unknown)),
  backgroundJobs: Schema.optional(Schema.Array(Schema.Unknown)),
  pendingPermissions: Schema.optional(Schema.Array(Schema.Unknown)),
});
export type ZCodeProjection = typeof ZCodeProjection.Type;

export const ZCodeCreateResult = Schema.Struct({
  session: ZCodeSessionSummary,
  projection: Schema.optional(ZCodeProjection),
  messages: Schema.optional(Schema.Array(Schema.Unknown)),
  protocol: Schema.optional(
    Schema.Struct({ name: Schema.optional(Schema.String), version: Schema.optional(Schema.Int) }),
  ),
  settings: Schema.optional(Schema.Unknown),
  runtime: Schema.optional(Schema.Unknown),
});
export type ZCodeCreateResult = typeof ZCodeCreateResult.Type;
export const decodeZCodeCreateResult = Schema.decodeUnknownOption(ZCodeCreateResult);

export const ZCodeReadResult = Schema.Struct({
  session: Schema.optional(ZCodeSessionSummary),
  projection: Schema.optional(ZCodeProjection),
  messages: Schema.optional(Schema.Array(Schema.Unknown)),
});
export const decodeZCodeReadResult = Schema.decodeUnknownOption(ZCodeReadResult);

/** ZCode's permission modes; each is enforced by the runtime itself. */
export const ZCODE_PERMISSION_MODES = ["build", "edit", "plan", "yolo", "guarded"] as const;
export type ZCodePermissionMode = (typeof ZCODE_PERMISSION_MODES)[number];

/**
 * The reply `session/requestRuntimePreferences` is validated against. The schema
 * is strict, so an unknown key fails the whole session; `nativeSearchEnhancementsEnabled`
 * is the only field without a default.
 */
export const ZCodeRuntimePreferences = Schema.Struct({
  nativeSearchEnhancementsEnabled: Schema.Boolean,
  toolSearchMode: Schema.optional(Schema.String),
  totalTokensReminderEnabled: Schema.optional(Schema.Boolean),
  agentAlwaysBackgroundEnabled: Schema.optional(Schema.Boolean),
  subagentRuntimeConfigEnabled: Schema.optional(Schema.Boolean),
  appControlEnabled: Schema.optional(Schema.Boolean),
  memoryEnabled: Schema.optional(Schema.Boolean),
  askUserQuestionAutoResolutionEnabled: Schema.optional(Schema.Boolean),
  integratedTerminalShell: Schema.optional(Schema.String),
  modelContextBudgetStrategy: Schema.optional(Schema.String),
  additionalDirectories: Schema.optional(Schema.Array(Schema.String)),
});
export type ZCodeRuntimePreferences = typeof ZCodeRuntimePreferences.Type;

/** The scopes ZCode asks preferences for. */
export const ZCodePreferenceScope = Schema.Literals(["runtime-materialization", "user-execution"]);

/** `session/lifecycle/changed` carries the runtime's real startup state. */
export const ZCodeLifecycleState = Schema.Literals([
  "unloaded",
  "starting",
  "ready",
  "stopping",
  "faulted",
]);
export type ZCodeLifecycleState = typeof ZCodeLifecycleState.Type;

export const ZCodeLifecycleNotification = Schema.Struct({
  sessionId: Schema.String,
  state: ZCodeLifecycleState,
  generation: Schema.optional(Schema.Int),
  revision: Schema.optional(Schema.Int),
  lastError: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        operation: Schema.optional(Schema.String),
        code: Schema.optional(Schema.String),
        message: Schema.optional(Schema.String),
      }),
    ),
  ),
});
export type ZCodeLifecycleNotification = typeof ZCodeLifecycleNotification.Type;
export const decodeZCodeLifecycle = Schema.decodeUnknownOption(ZCodeLifecycleNotification);

/** Client-bound requests ZCode sends that T3 must answer. */
export const ZCODE_CLIENT_REQUESTS = [
  "session/requestRuntimePreferences",
  "interaction/requestPermission",
  "interaction/requestUserInput",
  "interaction/requestOfficialMcpAuthHeaders",
  "interaction/requestCredentialCipher",
  "interaction/browserList",
  "interaction/browserExecute",
] as const;
export type ZCodeClientRequest = (typeof ZCODE_CLIENT_REQUESTS)[number];

export const ZCodePermissionRequest = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  toolName: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  risk: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(Schema.Unknown)),
});
export type ZCodePermissionRequest = typeof ZCodePermissionRequest.Type;
export const decodeZCodePermissionRequest = Schema.decodeUnknownOption(ZCodePermissionRequest);

export const ZCodeUserInputRequest = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  question: Schema.optional(Schema.String),
  header: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(Schema.Unknown)),
  multiSelect: Schema.optional(Schema.Boolean),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
});
export type ZCodeUserInputRequest = typeof ZCodeUserInputRequest.Type;
export const decodeZCodeUserInputRequest = Schema.decodeUnknownOption(ZCodeUserInputRequest);

/** `session/event` carries the runtime's durable event log. */
export const ZCodeSessionEvent = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  seq: Schema.optional(Schema.Int),
  type: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown),
});
export type ZCodeSessionEvent = typeof ZCodeSessionEvent.Type;
export const decodeZCodeSessionEvent = Schema.decodeUnknownOption(ZCodeSessionEvent);
