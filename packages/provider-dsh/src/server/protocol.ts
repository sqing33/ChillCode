// DSH's `/api/mobile/v1` surface, served by the `dsh-mobile-plugin` headless
// host. The plugin composes the same dsh-base + dsh-web-app bundles the desktop
// app runs, against the same ~/.dsh home, so sessions are shared with both.
import * as Schema from "effect/Schema";

export const DSH_API_PREFIX = "/api/mobile/v1";
/** The plugin's documented default LAN port; 0 lets the OS pick one. */
export const DSH_DEFAULT_PORT = 51887;

export const DshHealth = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  service: Schema.optional(Schema.String),
  instanceId: Schema.optional(Schema.String),
  apiVersion: Schema.optional(Schema.String),
});
export type DshHealth = typeof DshHealth.Type;
export const decodeDshHealth = Schema.decodeUnknownOption(DshHealth);

export const DshStatus = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  instanceId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  apiVersion: Schema.optional(Schema.String),
});
export type DshStatus = typeof DshStatus.Type;
export const decodeDshStatus = Schema.decodeUnknownOption(DshStatus);

/** `/llm/models` groups models by provider. */
export const DshModel = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  contextWindow: Schema.optional(Schema.Int),
});
export type DshModel = typeof DshModel.Type;

export const DshModelGroup = Schema.Struct({
  provider: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  models: Schema.optional(Schema.Array(DshModel)),
});
export type DshModelGroup = typeof DshModelGroup.Type;

export const DshModelsResult = Schema.Struct({
  groups: Schema.optional(Schema.Array(DshModelGroup)),
});
export const decodeDshModels = Schema.decodeUnknownOption(DshModelsResult);

export const DshSessionSummary = Schema.Struct({
  sessionId: Schema.String,
  title: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  running: Schema.optional(Schema.Boolean),
  completed: Schema.optional(Schema.Boolean),
  blank: Schema.optional(Schema.Boolean),
  updatedAt: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
});
export type DshSessionSummary = typeof DshSessionSummary.Type;

export const DshSessionsResult = Schema.Struct({
  items: Schema.optional(Schema.Array(DshSessionSummary)),
});
export const decodeDshSessions = Schema.decodeUnknownOption(DshSessionsResult);

export const DshCreateSessionResult = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  session: Schema.optional(DshSessionSummary),
});
export const decodeDshCreateSession = Schema.decodeUnknownOption(DshCreateSessionResult);

export const DshMessage = Schema.Struct({
  id: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  content: Schema.optional(Schema.Unknown),
});
export type DshMessage = typeof DshMessage.Type;

export const DshMessagesResult = Schema.Struct({
  items: Schema.optional(Schema.Array(DshMessage)),
  messages: Schema.optional(Schema.Array(DshMessage)),
});
export const decodeDshMessages = Schema.decodeUnknownOption(DshMessagesResult);

/**
 * One `/session/stream` frame. Session events carry their增量 in
 * `data.chunk`; approvals and questions are top-level frames with an `rpcId`.
 */
export const DshStreamFrame = Schema.Struct({
  type: Schema.String,
  sessionId: Schema.optional(Schema.String),
  rpcId: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  seq: Schema.optional(Schema.Int),
  time: Schema.optional(Schema.Number),
  data: Schema.optional(Schema.Unknown),
  payload: Schema.optional(Schema.Unknown),
});
export type DshStreamFrame = typeof DshStreamFrame.Type;
export const decodeDshStreamFrame = Schema.decodeUnknownOption(DshStreamFrame);

/** The chunk kinds the plugin forwards; reasoning never leaves the host. */
export const DSH_CHUNK_TYPES = [
  "text-delta",
  "text-start",
  "text-end",
  "tool-call",
  "tool-call-delta",
  "tool-result",
  "reasoning-delta",
] as const;

/** Top-level frames that carry an answerable request. */
export const DSH_REQUEST_FRAMES = [
  "approval/requested",
  "approval/asked",
  "question/requested",
] as const;
export const DSH_RESOLVED_FRAMES = [
  "approval/resolved",
  "approval/decided",
  "question/resolved",
] as const;

export const DshApprovalFrame = Schema.Struct({
  type: Schema.String,
  sessionId: Schema.optional(Schema.String),
  rpcId: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  approvalId: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  toolName: Schema.optional(Schema.String),
  toolCallId: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  risk: Schema.optional(Schema.String),
  decision: Schema.optional(Schema.String),
});
export type DshApprovalFrame = typeof DshApprovalFrame.Type;
export const decodeDshApprovalFrame = Schema.decodeUnknownOption(DshApprovalFrame);

export const DshQuestionFrame = Schema.Struct({
  type: Schema.String,
  sessionId: Schema.optional(Schema.String),
  rpcId: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  requestId: Schema.optional(Schema.String),
  question: Schema.optional(Schema.String),
  header: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(Schema.Unknown)),
  multiSelect: Schema.optional(Schema.Boolean),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
});
export type DshQuestionFrame = typeof DshQuestionFrame.Type;
export const decodeDshQuestionFrame = Schema.decodeUnknownOption(DshQuestionFrame);

/** `/sync/inbox` replays the answerable requests a client has not seen. */
export const DshInboxRecord = Schema.Struct({
  type: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  rpcId: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  approvalId: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown),
});
export type DshInboxRecord = typeof DshInboxRecord.Type;

export const DshInboxResult = Schema.Struct({
  records: Schema.optional(Schema.Array(DshInboxRecord)),
});
export const decodeDshInbox = Schema.decodeUnknownOption(DshInboxResult);
