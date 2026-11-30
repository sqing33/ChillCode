// Projects Kimi's `transcript.ops` stream onto T3's turn items. The shapes here
// follow Kimi's own `transcriptOperationSchema`: content lives in `frame.upsert`
// frames (text / thinking / tool / notice), while turns, steps, prompts,
// interactions and markers arrive as their own operations.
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

export const KIMI_PROVIDER = ProviderDriverKind.make("kimiCode");

export const kimiNativeRef = (nativeId: string | null): OrchestrationV2ProviderRef => ({
  driver: KIMI_PROVIDER,
  nativeId,
  strength: "strong",
});

/** Kimi's agent id for the thread's own agent; children carry their own ids. */
export const KIMI_MAIN_AGENT = "main";

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

export const asInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Kimi's `turnStateSchema` and `stepStateSchema` values. */
const KIMI_TURN_STATES = ["queued", "running", "completed", "failed", "cancelled"] as const;
const KIMI_STEP_STATES = ["running", "completed", "interrupted", "failed"] as const;
const KIMI_TOOL_STATES = ["running", "done", "error"] as const;
const KIMI_PROMPT_STATES = [
  "running",
  "queued",
  "blocked",
  "completed",
  "failed",
  "aborted",
] as const;

export const kimiTurnStates = KIMI_TURN_STATES;
export const kimiStepStates = KIMI_STEP_STATES;
export const kimiToolStates = KIMI_TOOL_STATES;
export const kimiPromptStates = KIMI_PROMPT_STATES;

/**
 * Accumulated `append` text per frame id. Kimi sends a frame's text as an empty
 * `frame.upsert` plus one `append` per chunk, so a projection must join them.
 */
export interface KimiAppendAccumulator {
  readonly text: (frameId: string) => string;
  readonly append: (frameId: string, offset: number, text: string) => void;
}

export const makeKimiAppendAccumulator = (): KimiAppendAccumulator => {
  const buffers = new Map<string, string>();
  return {
    text: (frameId) => buffers.get(frameId) ?? "",
    append: (frameId, offset, text) => {
      const current = buffers.get(frameId) ?? "";
      // `offset` is the position the chunk belongs at; a gap is filled in order.
      buffers.set(frameId, current.slice(0, offset) + text + current.slice(offset + text.length));
    },
  };
};

export interface KimiProjectionContext {
  readonly instanceId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly now: DateTime.Utc;
  readonly turnItemId: (nativeItemId: string) => TurnItemId;
  readonly nodeId: (nativeItemId: string) => NodeId;
  readonly messageId: (nativeItemId: string) => MessageId;
  /** Ordinal assignment is per turn and stable across repeated ops for one item. */
  readonly ordinalFor: (nativeItemId: string) => number;
  readonly startedAtFor: (nativeItemId: string) => DateTime.Utc;
  /** Joins the `append` chunks that carry a frame's text. */
  readonly appends: KimiAppendAccumulator;
  /** The last frame projected for an id, so an `append` can re-project it. */
  readonly frameFor?: (frameId: string) => Record<string, unknown> | undefined;
  readonly rememberFrame?: (frameId: string, frame: Record<string, unknown>) => void;
}

const itemStatus = (state: unknown): OrchestrationV2TurnItem["status"] => {
  switch (state) {
    case "running":
      return "running";
    case "queued":
    case "blocked":
      return "pending";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "aborted":
    case "interrupted":
      return "cancelled";
    case "completed":
    case "done":
      return "completed";
    default:
      return "running";
  }
};

const isStreaming = (status: OrchestrationV2TurnItem["status"]) =>
  status === "running" || status === "pending";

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
  summary: summary.length > 0 ? summary : "Kimi Code",
  ...(detail === undefined || detail.length === 0 ? {} : { detail }),
});

const baseItem = (
  context: KimiProjectionContext,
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
  nativeItemRef: kimiNativeRef(nativeItemId),
  parentItemId: null,
  ordinal: context.ordinalFor(nativeItemId),
  status,
  title,
  startedAt: context.startedAtFor(nativeItemId),
  completedAt,
  updatedAt: context.now,
});

/** Kimi sends content as typed blocks; T3 shows their text. */
export const contentText = (content: unknown): string | undefined => {
  if (typeof content === "string") return content.length > 0 ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap((entry) => {
    const block = asRecord(entry);
    const text = asString(block?.["text"]);
    return text === undefined ? [] : [text];
  });
  return parts.length === 0 ? undefined : parts.join("");
};

/** A tool frame's rendered output, which Kimi may send as text or blocks. */
const toolOutputText = (output: unknown): string | undefined =>
  asString(output) ?? contentText(output);

/**
 * Projects one `frame.upsert` operation. Frames carry all assistant-visible
 * content, so this is where text, reasoning, tool calls and notices land.
 */
const projectFrame = (
  context: KimiProjectionContext,
  frame: Record<string, unknown>,
): OrchestrationV2TurnItem | undefined => {
  const frameId = asString(frame["frameId"]);
  if (frameId === undefined) return undefined;
  context.rememberFrame?.(frameId, frame);
  const kind = asString(frame["kind"]);

  if (kind === "text") {
    const role = asString(frame["role"]);
    const own = asString(frame["text"]) ?? "";
    const text = own.length > 0 ? own : context.appends.text(frameId);
    if (text.length === 0) return undefined;
    // A user text frame is the echoed prompt, which T3 already shows as the message.
    if (role === "user") return undefined;
    return {
      ...baseItem(context, `frame:${frameId}`, "running", null, null),
      type: "assistant_message",
      messageId: context.messageId(`frame:${frameId}`),
      text,
      streaming: true,
    } satisfies OrchestrationV2TurnItem;
  }

  if (kind === "thinking") {
    const own = asString(frame["text"]) ?? "";
    const text = own.length > 0 ? own : context.appends.text(frameId);
    if (text.length === 0) return undefined;
    return {
      ...baseItem(context, `frame:${frameId}`, "running", null, null),
      type: "reasoning",
      text,
      streaming: true,
    } satisfies OrchestrationV2TurnItem;
  }

  if (kind === "tool") {
    const status = itemStatus(frame["state"]);
    const name = asString(frame["name"]) ?? "tool";
    const toolCallId = asString(frame["toolCallId"]) ?? frameId;
    const input = asRecord(frame["input"]) ?? {};
    const command = asString(input["command"]) ?? asString(frame["inputText"]);
    const output = toolOutputText(frame["output"]);
    const error = asString(frame["error"]);
    if (command !== undefined) {
      return {
        ...baseItem(
          context,
          `tool:${toolCallId}`,
          status,
          name,
          isStreaming(status) ? null : context.now,
        ),
        type: "command_execution",
        input: command,
        ...(output === undefined ? {} : { output }),
        ...(error === undefined ? {} : { outputIndicatesFailure: true }),
      } satisfies OrchestrationV2TurnItem;
    }
    return {
      ...baseItem(
        context,
        `tool:${toolCallId}`,
        status,
        name,
        isStreaming(status) ? null : context.now,
      ),
      type: "notification",
      ...notification(status, name, output ?? error),
    } satisfies OrchestrationV2TurnItem;
  }

  if (kind === "notice") {
    const message = asString(frame["message"]);
    if (message === undefined) return undefined;
    const level = asString(frame["level"]);
    const status: OrchestrationV2TurnItem["status"] = level === "error" ? "failed" : "completed";
    return {
      ...baseItem(context, `frame:${frameId}`, status, null, context.now),
      type: "notification",
      ...notification(status, message, asString(frame["source"])),
    } satisfies OrchestrationV2TurnItem;
  }

  return undefined;
};

/**
 * One projected row, or `undefined` when the operation carries nothing T3 shows.
 * Unknown operations are dropped rather than surfaced as raw rows.
 */
export const projectKimiOp = (
  context: KimiProjectionContext,
  op: { readonly op: string } & Record<string, unknown>,
): OrchestrationV2TurnItem | undefined => {
  switch (op["op"]) {
    case "frame.upsert": {
      const frame = asRecord(op["frame"]);
      return frame === undefined ? undefined : projectFrame(context, frame);
    }

    case "append": {
      const target = asRecord(op["target"]);
      const frameId = asString(target?.["frameId"]);
      const text = asString(op["text"]);
      const offset = asInt(op["offset"]);
      if (frameId === undefined || text === undefined || offset === undefined) return undefined;
      context.appends.append(frameId, offset, text);
      // The frame's own row is re-projected so the reader sees the joined text.
      const frame = context.frameFor?.(frameId);
      return frame === undefined ? undefined : projectFrame(context, frame);
    }

    case "step.upsert": {
      const step = asRecord(op["step"]);
      const stepId = asString(step?.["stepId"]) ?? asString(op["turnId"]);
      if (stepId === undefined) return undefined;
      const status = itemStatus(step?.["state"]);
      const endMessage = asString(step?.["endMessage"]);
      const endReason = asString(step?.["endReason"]);
      // A step that ended cleanly is bookkeeping; only failures and
      // interruptions say something the reader needs.
      if (status === "completed" && endMessage === undefined) return undefined;
      if (status === "running") return undefined;
      return {
        ...baseItem(context, `step:${stepId}`, status, null, context.now),
        type: "notification",
        ...notification(status, endMessage ?? endReason ?? "Kimi Code step"),
      } satisfies OrchestrationV2TurnItem;
    }

    case "turn.upsert": {
      const turn = asRecord(op["turn"]);
      const turnId = asString(turn?.["turnId"]);
      if (turnId === undefined) return undefined;
      const status = itemStatus(turn?.["state"]);
      if (status === "running" || status === "pending") return undefined;
      const error = asString(turn?.["error"]);
      // A completed turn is the turn terminal, which the adapter settles on.
      if (status === "completed" && error === undefined) return undefined;
      return {
        ...baseItem(context, `turn:${turnId}`, status, null, context.now),
        type: "notification",
        ...notification(status, error ?? "Kimi Code turn"),
      } satisfies OrchestrationV2TurnItem;
    }

    case "prompt.upsert": {
      const prompt = asRecord(op["prompt"]);
      const promptId = asString(prompt?.["promptId"]);
      if (promptId === undefined) return undefined;
      const status = itemStatus(prompt?.["status"]);
      // The prompt's own row is the user's message, which T3 already shows.
      if (status !== "failed" && status !== "cancelled") return undefined;
      return {
        ...baseItem(context, `prompt:${promptId}`, status, null, context.now),
        type: "notification",
        ...notification(status, "Kimi Code did not accept this message"),
      } satisfies OrchestrationV2TurnItem;
    }

    case "marker.upsert": {
      const marker = asRecord(op["item"]);
      const markerId = asString(marker?.["markerId"]);
      if (markerId === undefined) return undefined;
      const payload = asRecord(marker?.["payload"]);
      const message = asString(payload?.["message"]);
      // `undo` markers are rewind bookkeeping, not user-visible rows.
      if (message === undefined || asString(marker?.["marker"]) === "undo") return undefined;
      const level = asString(payload?.["level"]);
      const status: OrchestrationV2TurnItem["status"] = level === "error" ? "failed" : "completed";
      return {
        ...baseItem(context, `marker:${markerId}`, status, null, context.now),
        type: "notification",
        ...notification(status, message),
      } satisfies OrchestrationV2TurnItem;
    }

    default:
      // `reset`, `interaction.upsert`, `attachment.upsert` and `items.remove` are
      // handled by the adapter (session state, runtime requests, attachments).
      return undefined;
  }
};

/** Kimi's `turnStateSchema` drives the wire turn's terminal status. */
export const kimiTurnStatus = (
  state: unknown,
): "completed" | "interrupted" | "cancelled" | "failed" | "running" => {
  switch (state) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "running";
  }
};
