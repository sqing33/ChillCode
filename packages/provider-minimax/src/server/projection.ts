// Projects MiniMax's runtime stream onto T3's turn items. `SendMessage` answers
// with an SSE stream whose frames are either a numeric runtime-event type or a
// named view (`session_status`, `query_collapse_view`); `/events` carries the
// session lifecycle with a JSON-encoded payload.
import {
  type OrchestrationV2TurnItem,
  type TurnItemId,
  type NodeId,
  type MessageId,
  type RunId,
  type ProviderThreadId,
  type ProviderTurnId,
  type OrchestrationV2ProviderRef,
  type ThreadId,
  ProviderDriverKind,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

export const MINIMAX_PROVIDER = ProviderDriverKind.make("minimaxCode");

export const minimaxNativeRef = (nativeId: string | null): OrchestrationV2ProviderRef => ({
  driver: MINIMAX_PROVIDER,
  nativeId,
  strength: "strong",
});

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

export const asInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * MiniMax's runtime-event type codes, read from the frames its app-server sends.
 * Only the codes that carry reader-visible content are named.
 */
export const MINIMAX_EVENT_TYPES = {
  /** A whole agent message (the echoed user turn, or a completed reply). */
  agentMessage: 2,
  /** A runtime status transition; the payload's `status` says which. */
  runtimeStatus: 3,
  /** An assistant text chunk. */
  agentMessageChunk: 6,
} as const;

export interface MiniMaxProjectionContext {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly now: DateTime.Utc;
  readonly turnItemId: (nativeItemId: string) => TurnItemId;
  readonly nodeId: (nativeItemId: string) => NodeId;
  readonly messageId: (nativeItemId: string) => MessageId;
  readonly ordinalFor: (nativeItemId: string) => number;
  readonly startedAtFor: (nativeItemId: string) => DateTime.Utc;
}

const notification = (
  status: OrchestrationV2TurnItem["status"],
  summary: string,
  detail?: string,
) => ({
  source: { kind: "system" as const },
  outcome:
    status === "failed"
      ? ("failed" as const)
      : status === "cancelled"
        ? ("cancelled" as const)
        : status === "completed"
          ? ("completed" as const)
          : ("updated" as const),
  summary: summary.length > 0 ? summary : "MiniMax Code",
  ...(detail === undefined || detail.length === 0 ? {} : { detail }),
});

const baseItem = (
  context: MiniMaxProjectionContext,
  nativeItemId: string,
  status: OrchestrationV2TurnItem["status"],
  title: string | null,
  completedAt: DateTime.Utc | null,
) => ({
  id: context.turnItemId(nativeItemId),
  threadId: context.threadId,
  runId: context.runId,
  nodeId: context.nodeId(nativeItemId),
  providerThreadId: context.providerThreadId,
  providerTurnId: context.providerTurnId,
  nativeItemRef: minimaxNativeRef(nativeItemId),
  parentItemId: null,
  ordinal: context.ordinalFor(nativeItemId),
  status,
  title,
  startedAt: context.startedAtFor(nativeItemId),
  completedAt,
  updatedAt: context.now,
});

export const contentText = (content: unknown): string | undefined => {
  if (typeof content === "string") return content.length > 0 ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap((entry) => {
    const block = asRecord(entry);
    const text = asString(block?.["text"]) ?? asString(block?.["content"]);
    return text === undefined ? [] : [text];
  });
  return parts.length === 0 ? undefined : parts.join("");
};

/**
 * One projected row, or `undefined` when the frame carries nothing T3 shows.
 * `frame` is one decoded SSE `data:` payload.
 */
export const projectMiniMaxFrame = (
  context: MiniMaxProjectionContext,
  frame: Record<string, unknown>,
): OrchestrationV2TurnItem | undefined => {
  const type = frame["type"];

  // A named view rather than a numeric runtime event.
  if (typeof type === "string") {
    if (type === "session_status") {
      const status = asRecord(frame["session_status"]);
      const kind = asString(status?.["type"]);
      // The adapter settles the turn on this frame; a failure also gets a row.
      if (kind !== "failed" && kind !== "error") return undefined;
      return {
        ...baseItem(context, `session-status`, "failed", null, context.now),
        type: "notification",
        ...notification(
          "failed",
          asString(status?.["message"]) ?? "MiniMax Code stopped this turn.",
        ),
      } satisfies OrchestrationV2TurnItem;
    }
    // Collapse views and other named frames are presentation state, not rows.
    return undefined;
  }

  if (type === MINIMAX_EVENT_TYPES.agentMessageChunk) {
    const chunk = asRecord(frame["agent_message_chunk"]);
    const text = asString(chunk?.["msg_content"]);
    if (text === undefined) return undefined;
    const role = asString(chunk?.["role"]);
    // A user chunk is the echoed prompt, which T3 already shows.
    if (role === "user") return undefined;
    const nativeId = asString(chunk?.["msg_id"]) ?? `chunk-${asInt(chunk?.["chunk_index"]) ?? 0}`;
    return {
      ...baseItem(context, `message:${nativeId}`, "running", null, null),
      type: "assistant_message",
      messageId: context.messageId(`message:${nativeId}`),
      text,
      streaming: true,
    } satisfies OrchestrationV2TurnItem;
  }

  if (type === MINIMAX_EVENT_TYPES.agentMessage) {
    const message = asRecord(frame["agent_message"]);
    const text = asString(message?.["msg_content"]) ?? contentText(message?.["msg_content"]);
    if (text === undefined) return undefined;
    const role = asString(message?.["role"]);
    if (role === "user") return undefined;
    const nativeId = asString(message?.["msg_id"]) ?? "message";
    return {
      ...baseItem(context, `message:${nativeId}`, "completed", null, context.now),
      type: "assistant_message",
      messageId: context.messageId(`message:${nativeId}`),
      text,
      streaming: false,
    } satisfies OrchestrationV2TurnItem;
  }

  if (type === MINIMAX_EVENT_TYPES.runtimeStatus) {
    const payload = asRecord(frame["payload"]) ?? {};
    const message =
      asString(payload["message"]) ?? asString(asRecord(payload["trace"])?.["message"]);
    // A status transition with no message is bookkeeping.
    if (message === undefined) return undefined;
    return {
      ...baseItem(context, `status-${asString(frame["event_id"]) ?? "x"}`, "running", null, null),
      type: "notification",
      ...notification("running", message),
    } satisfies OrchestrationV2TurnItem;
  }

  // Other numeric codes (tool activity, traces) carry no reader-visible row here.
  return undefined;
};

/** The `/events` lifecycle frame, whose payload is a JSON string. */
export const decodeMiniMaxLifecycle = (
  frame: Record<string, unknown>,
): { readonly sessionId?: string; readonly status?: string; readonly turnId?: string } => {
  const raw = frame["payload_json"];
  if (typeof raw !== "string") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  const payload = asRecord(parsed);
  if (payload === undefined) return {};
  return {
    ...(asString(payload["sessionId"]) === undefined
      ? {}
      : { sessionId: asString(payload["sessionId"])! }),
    ...(asString(payload["status"]) === undefined ? {} : { status: asString(payload["status"])! }),
    ...(asString(payload["turnId"]) === undefined ? {} : { turnId: asString(payload["turnId"])! }),
  };
};

/** MiniMax's session status drives the wire turn's terminal status. */
export const minimaxTurnStatus = (
  status: unknown,
): "completed" | "interrupted" | "cancelled" | "failed" | "running" => {
  switch (status) {
    case "finished":
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "aborted":
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    default:
      return "running";
  }
};
