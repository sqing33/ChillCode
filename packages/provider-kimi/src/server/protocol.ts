// Kimi Code's first-party server surface: the REST API and the transcript
// WebSocket its own web UI and desktop app speak. Both are served by
// `kimi web`, which the CLI and Kimi Code Desktop run against the same
// ~/.kimi-code home, so sessions are shared with either.
import * as Schema from "effect/Schema";

export const KIMI_DEFAULT_PORT = 58627;
export const KIMI_WS_PATH = "/api/v1/ws";

/** Every JSON response is wrapped in this envelope. */
export const KimiEnvelope = <A, I>(data: Schema.Codec<A, I>) =>
  Schema.Struct({
    code: Schema.Number,
    msg: Schema.String,
    data,
    request_id: Schema.optional(Schema.String),
  });

export const KimiServerInstance = Schema.Struct({
  server_id: Schema.String,
  pid: Schema.Int,
  host: Schema.String,
  port: Schema.Int,
  started_at: Schema.Number,
  heartbeat_at: Schema.Number,
  host_version: Schema.optional(Schema.String),
});
export type KimiServerInstance = typeof KimiServerInstance.Type;
export const decodeKimiServerInstance = Schema.decodeUnknownOption(KimiServerInstance);

export const KimiMeta = Schema.Struct({
  server_version: Schema.String,
  server_id: Schema.String,
  backend: Schema.optional(Schema.String),
  capabilities: Schema.optional(
    Schema.Struct({
      websocket: Schema.optional(Schema.Boolean),
      file_upload: Schema.optional(Schema.Boolean),
      fs_query: Schema.optional(Schema.Boolean),
      mcp: Schema.optional(Schema.Boolean),
      tasks: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type KimiMeta = typeof KimiMeta.Type;

export const KimiModel = Schema.Struct({
  provider: Schema.optional(Schema.String),
  model: Schema.String,
  display_name: Schema.optional(Schema.String),
  max_context_size: Schema.optional(Schema.Int),
  capabilities: Schema.optional(Schema.Array(Schema.String)),
  support_efforts: Schema.optional(Schema.Array(Schema.String)),
  default_effort: Schema.optional(Schema.String),
});
export type KimiModel = typeof KimiModel.Type;

export const KimiSessionSummary = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  created_at: Schema.optional(Schema.String),
  updated_at: Schema.optional(Schema.String),
  busy: Schema.optional(Schema.Boolean),
  main_turn_active: Schema.optional(Schema.Boolean),
  pending_interaction: Schema.optional(Schema.String),
  archived: Schema.optional(Schema.Boolean),
});
export type KimiSessionSummary = typeof KimiSessionSummary.Type;

export const KimiPromptContentBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("image"),
    // Kimi accepts a data URL or an uploaded file id.
    image: Schema.optional(Schema.String),
    file_id: Schema.optional(Schema.String),
    mime_type: Schema.optional(Schema.String),
  }),
]);
export type KimiPromptContentBlock = typeof KimiPromptContentBlock.Type;

export const KimiPromptReceipt = Schema.Struct({
  prompt_id: Schema.String,
  user_message_id: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
});
export type KimiPromptReceipt = typeof KimiPromptReceipt.Type;

/** `permission_mode` values Kimi enforces itself. */
export const KIMI_PERMISSION_MODES = ["manual", "yolo", "auto"] as const;
export type KimiPermissionMode = (typeof KIMI_PERMISSION_MODES)[number];

/** Transcript grades a subscription can ask for, cheapest first. */
export const KIMI_TRANSCRIPT_GRADES = ["off", "turn", "block", "delta"] as const;
export type KimiTranscriptGrade = (typeof KIMI_TRANSCRIPT_GRADES)[number];

export const KimiInteractionOutcome = Schema.Literals([
  "approved",
  "rejected",
  "cancelled",
  "answered",
  "dismissed",
]);
export type KimiInteractionOutcome = typeof KimiInteractionOutcome.Type;

/** One `transcript.ops` operation. Only the fields T3 projects are named. */
export const KimiTranscriptOp = Schema.Struct({
  op: Schema.String,
  seq: Schema.optional(Schema.Int),
  turnId: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.Unknown),
  turn: Schema.optional(Schema.Unknown),
  step: Schema.optional(Schema.Unknown),
  item: Schema.optional(Schema.Unknown),
});
export type KimiTranscriptOp = typeof KimiTranscriptOp.Type;

export const KimiTranscriptOpsPayload = Schema.Struct({
  type: Schema.optional(Schema.String),
  agent_id: Schema.optional(Schema.String),
  ops: Schema.Array(KimiTranscriptOp),
  seq: Schema.optional(Schema.Int),
});
export type KimiTranscriptOpsPayload = typeof KimiTranscriptOpsPayload.Type;

/** A frame off the transcript WebSocket. `payload` shape depends on `type`. */
export const KimiSocketFrame = Schema.Struct({
  type: Schema.String,
  id: Schema.optional(Schema.String),
  session_id: Schema.optional(Schema.String),
  agent_id: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown),
  // Control frames (agent/usage/todo/...) carry their fields at the top level.
  status: Schema.optional(Schema.String),
  code: Schema.optional(Schema.Number),
  msg: Schema.optional(Schema.String),
});
export type KimiSocketFrame = typeof KimiSocketFrame.Type;
/**
 * Socket frames arrive as JSON text, so the decoder parses first: passing the
 * raw string to a struct decoder silently rejects every frame.
 */
export const decodeKimiSocketFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(KimiSocketFrame),
);
