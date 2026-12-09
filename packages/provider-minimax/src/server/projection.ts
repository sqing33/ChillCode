// Projects MiniMax's runtime stream onto T3's turn items. `SendMessage` frames
// are numeric runtime events or named views, and one assistant message carries
// `msg_content`, `thinking_content` and `tool_calls` as peers, so the projection
// accumulates deltas per message and keeps one row per tool call id.
import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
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
 * `type` is a number on runtime events and a string on the named views.
 */
export const MINIMAX_EVENT_TYPES = {
  /** A whole agent message (the echoed user turn, or a completed reply). */
  agentMessage: 2,
  /** A runtime status transition; the payload's `status` says which. */
  runtimeStatus: 3,
  /** An assistant chunk: text, thinking or tool calls. */
  agentMessageChunk: 6,
} as const;

/**
 * `msg_type` on an agent message. A tool-only message is `toolCall` and usually
 * carries an empty `msg_content`; a `systemEvent` is runtime bookkeeping.
 */
export const MINIMAX_MESSAGE_KIND = {
  content: 1,
  toolCall: 2,
  systemEvent: 3,
} as const;

/** The terminal statuses a turn can settle its leftovers with. */
export type MiniMaxTerminalStatus = "completed" | "failed" | "cancelled" | "interrupted";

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

const decodeUnknownJson = (value: string): unknown => {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
};

/**
 * `tool_call_status` on a tool call, straight from the app-server: the argument
 * fragments arrive while `preparing`, and the call starts once `prepared`.
 */
const MINIMAX_TOOL_STATUS = {
  started: 1,
  completed: 2,
  failed: 3,
  preparing: 4,
  prepared: 5,
} as const;

/** `tool_call_status`: 1 running, 2 completed, 3 failed, 4 preparing, 5 prepared. */
export const toolCallStatus = (value: unknown): OrchestrationV2TurnItemStatus => {
  const status = typeof value === "number" ? value : Number(value);
  switch (status) {
    case MINIMAX_TOOL_STATUS.completed:
      return "completed";
    case MINIMAX_TOOL_STATUS.failed:
      return "failed";
    default:
      return "running";
  }
};

/** Which turn item a named tool projects to. */
const toolShape = (name: string): "command" | "read" | "edit" | "search" | "web" | "other" => {
  switch (name.toLowerCase()) {
    case "bash":
    case "shell":
    case "terminal":
    case "exec":
      return "command";
    case "read":
    case "read_file":
      return "read";
    case "write":
    case "write_file":
    case "edit":
    case "edit_file":
    case "apply_patch":
    case "patch":
      return "edit";
    case "grep":
    case "glob":
    case "search":
      return "search";
    case "web_search":
    case "web_fetch":
    case "fetch":
      return "web";
    default:
      return "other";
  }
};

const filePathFrom = (args: Record<string, unknown> | undefined): string | undefined =>
  asString(args?.["path"]) ??
  asString(args?.["file_path"]) ??
  asString(args?.["filePath"]) ??
  asString(args?.["file"]);

/** Arguments as the row shows them: the parsed object when it parses. */
export const argsValue = (raw: string): unknown => {
  const parsed = decodeUnknownJson(raw);
  return parsed === undefined ? raw : parsed;
};

export const toolCallsOf = (
  message: Record<string, unknown>,
): ReadonlyArray<Record<string, unknown>> => {
  const calls = message["tool_calls"];
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((entry) => {
    const call = asRecord(entry);
    return call === undefined ? [] : [call];
  });
};

export interface MiniMaxFrameProjector {
  /**
   * Projects one frame. A chunk can carry text, thinking and tool calls at once,
   * so this answers with every row the frame produced, in reading order.
   */
  readonly project: (
    context: MiniMaxProjectionContext,
    frame: Record<string, unknown>,
  ) => ReadonlyArray<OrchestrationV2TurnItem>;
  /**
   * Settles the rows a finished turn would otherwise leave streaming: text still
   * open, and tool calls that never reported an outcome.
   */
  readonly close: (
    context: MiniMaxProjectionContext,
    status: MiniMaxTerminalStatus,
  ) => ReadonlyArray<OrchestrationV2TurnItem>;
}

/**
 * One projector per provider turn. MiniMax streams a message in order — thinking,
 * then either text or tool calls — so at most one text row is open at a time.
 */
export const makeMiniMaxFrameProjector = (): MiniMaxFrameProjector => {
  /** Assistant text per message, accumulated while streaming. */
  const texts = new Map<string, string>();
  /** Reasoning per message, on the same rules. */
  const reasoning = new Map<string, string>();
  /** The text row still receiving deltas, if any. */
  let open: { readonly kind: "reasoning" | "assistant"; readonly key: string } | undefined;
  /** `tool_call_args_delta` fragments, replayed once the call reports its args. */
  const toolArgs = new Map<string, string>();
  /** Tool rows by native id, so `close` can settle the ones that never finished. */
  const tools = new Map<string, OrchestrationV2TurnItem>();
  /** Fallback ids for tool calls that arrive without a `tool_call_id`. */
  let anonymousTools = 0;

  const textItem = (
    context: MiniMaxProjectionContext,
    kind: "reasoning" | "assistant",
    key: string,
    text: string,
    status: OrchestrationV2TurnItemStatus,
    streaming: boolean,
  ): OrchestrationV2TurnItem => {
    // The text row keeps the id of its message, so a settled snapshot replaces
    // the streamed one instead of appending a second row.
    const nativeItemId = kind === "reasoning" ? `reasoning:${key}` : `message:${key}`;
    const base = baseItem(context, nativeItemId, status, null, streaming ? null : context.now);
    if (kind === "reasoning") {
      return { ...base, type: "reasoning", text, streaming };
    }
    return {
      ...base,
      type: "assistant_message",
      messageId: context.messageId(nativeItemId),
      text,
      streaming,
    };
  };

  const closeOpen = (
    context: MiniMaxProjectionContext,
    status: OrchestrationV2TurnItemStatus,
    emit: (item: OrchestrationV2TurnItem) => void,
  ): void => {
    const current = open;
    if (current === undefined) return;
    open = undefined;
    const text = current.kind === "reasoning" ? reasoning.get(current.key) : texts.get(current.key);
    if (text === undefined || text.length === 0) return;
    emit(textItem(context, current.kind, current.key, text, status, false));
  };

  const appendText = (
    context: MiniMaxProjectionContext,
    kind: "reasoning" | "assistant",
    key: string,
    delta: string,
    emit: (item: OrchestrationV2TurnItem) => void,
  ): void => {
    if (open !== undefined && (open.kind !== kind || open.key !== key)) {
      // Thinking and text never interleave inside one message, so a switch ends
      // the previous row rather than merging two voices into one.
      closeOpen(context, "completed", emit);
    }
    const store = kind === "reasoning" ? reasoning : texts;
    const next = `${store.get(key) ?? ""}${delta}`;
    store.set(key, next);
    open = { kind, key };
    emit(textItem(context, kind, key, next, "running", true));
  };

  const replaceText = (
    context: MiniMaxProjectionContext,
    kind: "reasoning" | "assistant",
    key: string,
    full: string,
    emit: (item: OrchestrationV2TurnItem) => void,
  ): void => {
    if (full.length === 0) return;
    if (open !== undefined && (open.kind !== kind || open.key !== key)) {
      closeOpen(context, "completed", emit);
    }
    const store = kind === "reasoning" ? reasoning : texts;
    // The final message repeats the whole text, so it replaces the deltas
    // instead of doubling them.
    store.set(key, full);
    if (open !== undefined) open = undefined;
    emit(textItem(context, kind, key, full, "completed", false));
  };

  const projectToolCall = (
    context: MiniMaxProjectionContext,
    call: Record<string, unknown>,
    emit: (item: OrchestrationV2TurnItem) => void,
  ): void => {
    const name = asString(call["tool_name"]) ?? "Tool";
    const callId = asString(call["tool_call_id"]);
    const nativeItemId = `tool:${callId ?? `${name}:${anonymousTools++}`}`;
    // `tool_call_args` is the whole argument object; the delta carries the tail
    // that arrived after it, so a stream that only sends deltas needs both.
    const fragments = asString(call["tool_call_args_delta"]);
    if (fragments !== undefined) {
      toolArgs.set(nativeItemId, `${toolArgs.get(nativeItemId) ?? ""}${fragments}`);
    }
    // Preparing: the app-server streams the arguments one fragment per chunk, so
    // the row waits for the prepared frame instead of republishing on every piece.
    if (asInt(call["tool_call_status"]) === MINIMAX_TOOL_STATUS.preparing) return;
    const argsText = asString(call["tool_call_args"]) ?? toolArgs.get(nativeItemId);
    if (argsText === undefined) return;

    const args = asRecord(decodeUnknownJson(argsText));
    const status = toolCallStatus(call["tool_call_status"]);
    const resultText = asString(call["tool_call_result_data"]);
    const result = resultText === undefined ? undefined : asRecord(decodeUnknownJson(resultText));
    const output =
      contentText(result?.["content"]) ??
      asString(result?.["error"]) ??
      asString(result?.["message"]);
    const execution = asRecord(asRecord(result?.["details"])?.["execution"]);
    const exitCode = asInt(execution?.["exitCode"]);
    // MiniMax labels a call with the description the model wrote for it, which
    // reads better in the transcript than the bare tool name.
    const title = asString(args?.["description"]) ?? null;
    // A tool call ends the text batch that preceded it; MiniMax never continues
    // the same message after the call.
    closeOpen(context, "completed", emit);
    const base = baseItem(
      context,
      nativeItemId,
      status,
      title,
      status === "running" ? null : context.now,
    );
    const shape = toolShape(name);

    let item: OrchestrationV2TurnItem;
    switch (shape) {
      case "command":
        item = {
          ...base,
          type: "command_execution",
          input: asString(args?.["command"]) ?? argsText,
          ...(output === undefined ? {} : { output }),
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(status === "failed" ? { outputIndicatesFailure: true } : {}),
        };
        break;
      case "edit":
        item = { ...base, type: "file_change", fileName: filePathFrom(args) ?? name };
        break;
      case "read":
        item = {
          ...base,
          type: "dynamic_tool",
          toolName: "Read",
          input: argsValue(argsText),
          ...(output === undefined ? {} : { output }),
        };
        break;
      case "search": {
        const pattern = asString(args?.["pattern"]) ?? asString(args?.["query"]);
        item = {
          ...base,
          type: "file_search",
          ...(pattern === undefined ? {} : { pattern }),
        };
        break;
      }
      case "web": {
        const query = asString(args?.["query"]) ?? asString(args?.["url"]);
        item = {
          ...base,
          type: "web_search",
          ...(query === undefined ? {} : { patterns: [query] }),
        };
        break;
      }
      default:
        item = {
          ...base,
          type: "dynamic_tool",
          toolName: name,
          input: argsValue(argsText),
          ...(output === undefined ? {} : { output }),
        };
    }

    tools.set(nativeItemId, item);
    emit(item);
  };

  const projectAgentMessage = (
    context: MiniMaxProjectionContext,
    message: Record<string, unknown>,
    role: string | undefined,
    emit: (item: OrchestrationV2TurnItem) => void,
  ): void => {
    // A user message is the echoed prompt, which T3 already shows; a system
    // event is runtime bookkeeping rather than a reply.
    if (role === "user") return;
    if (asInt(message["msg_type"]) === MINIMAX_MESSAGE_KIND.systemEvent) return;
    if (asString(message["kind"]) === "compaction") return;
    const key = asString(message["msg_id"]) ?? "message";
    const thinking = asString(message["thinking_content"]);
    if (thinking !== undefined) replaceText(context, "reasoning", key, thinking, emit);
    for (const call of toolCallsOf(message)) projectToolCall(context, call, emit);
    // `msg_content_source: "system_error"` marks an error text the turn's own
    // failure row already reports.
    if (message["msg_content_source"] === "system_error") return;
    const text = asString(message["msg_content"]) ?? contentText(message["msg_content"]);
    if (text !== undefined) replaceText(context, "assistant", key, text, emit);
  };

  const projectAgentMessageChunk = (
    context: MiniMaxProjectionContext,
    chunk: Record<string, unknown>,
    role: string | undefined,
    emit: (item: OrchestrationV2TurnItem) => void,
  ): void => {
    if (role === "user" || role === "system") return;
    if (asString(chunk["kind"]) === "compaction") return;
    const key =
      asString(chunk["msg_id"]) ??
      `chunk-${asInt(chunk["chunk_index"]) ?? context.ordinalFor("message:anonymous")}`;
    // Thinking, text and tool calls arrive as separate deltas on one message.
    const thinking = asString(chunk["thinking_content"]);
    if (thinking !== undefined) appendText(context, "reasoning", key, thinking, emit);
    for (const call of toolCallsOf(chunk)) projectToolCall(context, call, emit);
    const text = asString(chunk["msg_content"]);
    if (text !== undefined) appendText(context, "assistant", key, text, emit);
  };

  return {
    project: (context, frame) => {
      const items: Array<OrchestrationV2TurnItem> = [];
      const emit = (item: OrchestrationV2TurnItem): void => {
        items.push(item);
      };
      const type = frame["type"];

      // A named view rather than a numeric runtime event.
      if (typeof type === "string") {
        if (type === "session_status") {
          const status = asRecord(frame["session_status"]);
          const kind = asString(status?.["type"]);
          // The adapter settles the turn on this frame; a failure also gets a row.
          if (kind !== "failed" && kind !== "error") return items;
          items.push({
            ...baseItem(context, "session-status", "failed", null, context.now),
            type: "notification",
            ...notification(
              "failed",
              asString(status?.["message"]) ?? "MiniMax Code stopped this turn.",
            ),
          } satisfies OrchestrationV2TurnItem);
        }
        // Collapse views and other named frames are presentation state, not rows.
        return items;
      }

      if (type === MINIMAX_EVENT_TYPES.agentMessageChunk) {
        const chunk = asRecord(frame["agent_message_chunk"]);
        if (chunk !== undefined) {
          projectAgentMessageChunk(context, chunk, asString(chunk["role"]), emit);
        }
        return items;
      }

      if (type === MINIMAX_EVENT_TYPES.agentMessage) {
        const message = asRecord(frame["agent_message"]);
        if (message !== undefined) {
          projectAgentMessage(context, message, asString(message["role"]), emit);
        }
        return items;
      }

      if (type === MINIMAX_EVENT_TYPES.runtimeStatus) {
        const payload = asRecord(frame["payload"]) ?? {};
        const message =
          asString(payload["message"]) ?? asString(asRecord(payload["trace"])?.["message"]);
        // A status transition with no message is bookkeeping.
        if (message === undefined) return items;
        items.push({
          ...baseItem(
            context,
            `status-${asString(frame["event_id"]) ?? "x"}`,
            "running",
            null,
            null,
          ),
          type: "notification",
          ...notification("running", message),
        } satisfies OrchestrationV2TurnItem);
        return items;
      }

      // Other numeric codes (traces, heartbeats) carry no reader-visible row here.
      return items;
    },

    close: (context, status) => {
      const items: Array<OrchestrationV2TurnItem> = [];
      const emit = (item: OrchestrationV2TurnItem): void => {
        items.push(item);
      };
      closeOpen(context, status, emit);
      for (const [nativeItemId, item] of tools) {
        if (item.status !== "running") continue;
        tools.delete(nativeItemId);
        // A tool the turn ended on never reported an outcome; the transcript
        // still lists it, so it settles as interrupted rather than spinning.
        const toolStatus: OrchestrationV2TurnItemStatus =
          status === "completed" ? "interrupted" : status;
        emit({ ...item, status: toolStatus, completedAt: context.now, updatedAt: context.now });
      }
      return items;
    },
  };
};

/** A `/events` frame's payload, which the app-server sends as a JSON string. */
export const decodeMiniMaxEventPayload = (
  frame: Record<string, unknown>,
): Record<string, unknown> | undefined => {
  const raw = frame["payload_json"];
  if (typeof raw !== "string") return undefined;
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
};

/** The `/events` lifecycle frame, whose payload is a JSON string. */
export const decodeMiniMaxLifecycle = (
  frame: Record<string, unknown>,
): {
  readonly sessionId?: string;
  readonly status?: string;
  readonly turnId?: string;
  /** The app-server's own words for a failure; `session.error` carries it here. */
  readonly error?: string;
} => {
  const payload = decodeMiniMaxEventPayload(frame);
  if (payload === undefined) return {};
  const sessionId = asString(payload["sessionId"]);
  const status = asString(payload["status"]);
  const turnId = asString(payload["turnId"]);
  const error = asString(payload["error"]) ?? asString(payload["message"]);
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(status === undefined ? {} : { status }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(error === undefined ? {} : { error }),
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
