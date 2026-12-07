// MiniMax Code's app-server exposes its desktop service over a stdio tunnel:
// `initialize` negotiates a transport version, then every business call is an
// HTTP-shaped frame carried by `desktopService/transport` notifications.
import * as Schema from "effect/Schema";

export const MINIMAX_TRANSPORT_METHOD = "desktopService/transport";
export const MINIMAX_PROTOCOL_VERSION = 1;
export const MINIMAX_TRANSPORT_PROTOCOL_VERSION = 2;
/** The prefix the app-server serves its desktop API under. */
export const MINIMAX_API_PREFIX = "/minimax-desktop/api/v1";

export const MiniMaxInitializeResult = Schema.Struct({
  protocolVersion: Schema.Number,
  serverInfo: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      title: Schema.optional(Schema.String),
      version: Schema.optional(Schema.String),
    }),
  ),
  workspaceDir: Schema.optional(Schema.String),
  hostIdentity: Schema.optional(
    Schema.Struct({
      authMode: Schema.optional(Schema.String),
      region: Schema.optional(Schema.String),
      version: Schema.optional(Schema.String),
    }),
  ),
  capabilities: Schema.optional(
    Schema.Struct({
      methods: Schema.optional(Schema.Array(Schema.String)),
      features: Schema.optional(Schema.Array(Schema.String)),
      transports: Schema.optional(Schema.Array(Schema.String)),
      /**
       * The tunnel's own negotiation result. T3 sends no `streamWindow`, so the
       * app-server streams without backpressure; `flowControl` records what it
       * would accept if that ever changes.
       */
      desktopService: Schema.optional(
        Schema.Struct({
          contract: Schema.optional(Schema.String),
          transportMethod: Schema.optional(Schema.String),
          transportProtocolVersion: Schema.optional(Schema.Number),
          flowControl: Schema.optional(Schema.Array(Schema.String)),
          defaultStreamWindow: Schema.optional(Schema.Number),
          maxStreamWindow: Schema.optional(Schema.Number),
          binaryPayloadEncoding: Schema.optional(Schema.String),
        }),
      ),
      auth: Schema.optional(
        Schema.Struct({
          mode: Schema.optional(Schema.String),
          deviceAuthorization: Schema.optional(Schema.Boolean),
          credentialTransfer: Schema.optional(Schema.Boolean),
        }),
      ),
      reconnect: Schema.optional(Schema.Struct({ history: Schema.optional(Schema.Boolean) })),
    }),
  ),
});
export type MiniMaxInitializeResult = typeof MiniMaxInitializeResult.Type;
export const decodeMiniMaxInitialize = Schema.decodeUnknownOption(MiniMaxInitializeResult);

/** A request frame the client sends through the tunnel. */
export interface MiniMaxRequestFrame {
  readonly type: "request";
  readonly id: string;
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

/** Response frames the server streams back, one notification per frame. */
export const MiniMaxResponseFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("response-start"),
    id: Schema.String,
    status: Schema.Number,
    headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("stream-chunk"),
    id: Schema.String,
    payload: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("stream-done"),
    id: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("stream-error"),
    id: Schema.String,
    error: Schema.optional(Schema.Unknown),
  }),
]);
export type MiniMaxResponseFrame = typeof MiniMaxResponseFrame.Type;
export const decodeMiniMaxResponseFrame = Schema.decodeUnknownOption(MiniMaxResponseFrame);

export const MiniMaxModel = Schema.Struct({
  provider_id: Schema.optional(Schema.String),
  model_id: Schema.String,
  display_name: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  supported_variants: Schema.optional(Schema.Array(Schema.String)),
  context_limit: Schema.optional(Schema.Int),
  max_output_tokens: Schema.optional(Schema.Int),
  selected: Schema.optional(Schema.Boolean),
  // The channel that serves this row. Different channels expose the same
  // `model_id`, so `model_id` alone cannot identify a row: the app-server
  // prepends its default channel when `provider_id` is missing, which routes
  // the turn to a channel that may not serve the model at all.
  provider_name: Schema.optional(Schema.String),
  model_config_id: Schema.optional(Schema.String),
  /**
   * The thinking levels this row accepts, and the one it runs at by default.
   * A row that offers none of the level names is not an effort row: the
   * app-server rejects an effort it does not list by failing the turn silently.
   */
  effort_options: Schema.optional(Schema.Array(Schema.String)),
  default_effort: Schema.optional(Schema.String),
  /** Context windows this row accepts; absent when the row has only one. */
  context_window_options: Schema.optional(Schema.Array(Schema.Int)),
  default_context_limit: Schema.optional(Schema.Int),
  thinking_config: Schema.optional(
    Schema.Struct({
      mode: Schema.optional(Schema.String),
    }),
  ),
  /** The effort the selected row currently runs at. */
  thinking: Schema.optional(
    Schema.Struct({
      effort: Schema.optional(Schema.String),
    }),
  ),
});
export type MiniMaxModel = typeof MiniMaxModel.Type;

export const MiniMaxModelsResult = Schema.Struct({
  models: Schema.Array(MiniMaxModel),
});
export const decodeMiniMaxModels = Schema.decodeUnknownOption(MiniMaxModelsResult);

export const MiniMaxSessionSummary = Schema.Struct({
  session_id: Schema.String,
  agent_name: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  archived: Schema.optional(Schema.Boolean),
  created_at: Schema.optional(Schema.Number),
  updated_at: Schema.optional(Schema.Number),
  model: Schema.optional(
    Schema.Struct({
      provider_id: Schema.optional(Schema.String),
      model_id: Schema.optional(Schema.String),
      variant: Schema.optional(Schema.String),
      context_limit: Schema.optional(Schema.Int),
    }),
  ),
});
export type MiniMaxSessionSummary = typeof MiniMaxSessionSummary.Type;

export const MiniMaxSessionSearchResult = Schema.Struct({
  sessions: Schema.Array(MiniMaxSessionSummary),
});
export const decodeMiniMaxSessionSearch = Schema.decodeUnknownOption(MiniMaxSessionSearchResult);

export const MiniMaxAgent = Schema.Struct({
  name: Schema.String,
  display_name: Schema.optional(Schema.String),
  /** `orchestrator` is the agent T3 talks to; other rows are its subagents. */
  agent_role: Schema.optional(Schema.String),
});
export type MiniMaxAgent = typeof MiniMaxAgent.Type;

export const MiniMaxAgentsResult = Schema.Struct({
  agents: Schema.Array(MiniMaxAgent),
});
export const decodeMiniMaxAgents = Schema.decodeUnknownOption(MiniMaxAgentsResult);

/** One row of `GET /permission/requests`, as the app-server reports it. */
export const MiniMaxPermissionRequest = Schema.Struct({
  request_id: Schema.String,
  agent_name: Schema.optional(Schema.String),
  session_id: Schema.optional(Schema.String),
  tool_name: Schema.optional(Schema.String),
  /** The rules this request would add, shown to the user as the request's details. */
  rule_contents: Schema.optional(Schema.Array(Schema.String)),
  tool_input: Schema.optional(Schema.Unknown),
  tool_description: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  /** False when the tool cannot be remembered, so "always" is not offered. */
  allow_always_supported: Schema.optional(Schema.Boolean),
  created_at: Schema.optional(Schema.Number),
});
export type MiniMaxPermissionRequest = typeof MiniMaxPermissionRequest.Type;

export const MiniMaxPermissionRequestsResult = Schema.Struct({
  requests: Schema.Array(MiniMaxPermissionRequest),
});
export const decodeMiniMaxPermissionRequests = Schema.decodeUnknownOption(
  MiniMaxPermissionRequestsResult,
);

/** The event stream MiniMax serves over SSE through the tunnel. */
export const MiniMaxEventKind = Schema.String;

export const MiniMaxEvent = Schema.Struct({
  kind: Schema.optional(MiniMaxEventKind),
  type: Schema.optional(Schema.String),
  session_id: Schema.optional(Schema.String),
  seq: Schema.optional(Schema.Int),
  timestamp: Schema.optional(Schema.Number),
  payload: Schema.optional(Schema.Unknown),
  data: Schema.optional(Schema.Unknown),
  /**
   * A global event's payload, as a JSON string. A struct drops keys it does not
   * declare, so this has to be here or every `/events` payload is lost.
   */
  payload_json: Schema.optional(Schema.String),
});
export type MiniMaxEvent = typeof MiniMaxEvent.Type;
export const decodeMiniMaxEvent = Schema.decodeUnknownOption(MiniMaxEvent);
