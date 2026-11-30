// Projects ZCode's `session/event` stream onto T3's turn items. ZCode sends two
// shapes: streaming deltas keyed by `payload.kind` (text_delta, reasoning_delta,
// tool_call, …) and whole conversation items keyed by `payload.kind` (message,
// reasoning, toolCall, turnHeader). Both land here.
import {
  type OrchestrationV2PlanStep,
  type OrchestrationV2TurnItem,
  type TurnItemId,
  type NodeId,
  type MessageId,
  type RunId,
  type ProviderThreadId,
  type ProviderTurnId,
  type OrchestrationV2ProviderRef,
  type ThreadId,
  PlanId,
  ProviderDriverKind,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

import type { ZCodeSessionEvent } from "./protocol.ts";

export const ZCODE_PROVIDER = ProviderDriverKind.make("zcode");

export const zcodeNativeRef = (nativeId: string | null): OrchestrationV2ProviderRef => ({
  driver: ZCODE_PROVIDER,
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

/** ZCode's streaming delta kinds, from its `h2r` enum. */
export const ZCODE_DELTA_KINDS = [
  "start",
  "finish",
  "error",
  "text_start",
  "text_delta",
  "text_end",
  "reasoning_start",
  "reasoning_delta",
  "reasoning_end",
  "tool_input_start",
  "tool_input_delta",
  "tool_input_end",
  "tool_call",
] as const;

/** ZCode's tool-call item statuses, from its `fdn` schema. */
export const ZCODE_TOOL_STATUSES = [
  "inputStreaming",
  "pendingApproval",
  "running",
  "success",
  "error",
  "cancelled",
] as const;

export interface ZCodeProjectionContext {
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

const itemStatus = (state: unknown): OrchestrationV2TurnItem["status"] => {
  switch (state) {
    case "running":
    case "streaming":
    case "inputStreaming":
    case "started":
    case "scheduled":
    case "progress":
      return "running";
    case "pending":
    case "queued":
    case "pendingApproval":
      return "pending";
    case "failed":
    case "error":
    case "errored":
      return "failed";
    case "cancelled":
    case "canceled":
    case "interrupted":
    case "stopped":
      return "cancelled";
    case "completed":
    case "complete":
    case "success":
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
  summary: summary.length > 0 ? summary : "ZCode",
  ...(detail === undefined || detail.length === 0 ? {} : { detail }),
});

const baseItem = (
  context: ZCodeProjectionContext,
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
  nativeItemRef: zcodeNativeRef(nativeItemId),
  parentItemId: null,
  ordinal: context.ordinalFor(nativeItemId),
  status,
  title,
  startedAt: context.startedAtFor(nativeItemId),
  completedAt,
  updatedAt: context.now,
});

/** ZCode sends content as typed blocks; T3 shows their text. */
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

const todoSteps = (value: unknown): ReadonlyArray<OrchestrationV2PlanStep> => {
  const items = Array.isArray(value) ? value : [];
  return items.flatMap((entry, index) => {
    const item = asRecord(entry);
    const text =
      asString(item?.["title"]) ?? asString(item?.["text"]) ?? asString(item?.["content"]);
    if (text === undefined) return [];
    const raw = asString(item?.["status"]) ?? asString(item?.["state"]);
    const status: OrchestrationV2PlanStep["status"] =
      raw === "done" || raw === "completed"
        ? "completed"
        : raw === "in_progress" || raw === "running" || raw === "active"
          ? "running"
          : "pending";
    return [{ id: `todo-${index}`, text, status }];
  });
};

/** A tool's rendered output, which ZCode sends as text, blocks, or a preview. */
const toolOutputText = (payload: Record<string, unknown>): string | undefined =>
  asString(payload["outputPreview"]) ??
  contentText(payload["output"]) ??
  asString(payload["output"]) ??
  asString(asRecord(payload["error"])?.["message"]);

/**
 * Projects one `session/event`. The delta kinds stream a value; the item kinds
 * carry a whole row. Anything else is dropped rather than shown raw.
 */
export const projectZCodeEvent = (
  context: ZCodeProjectionContext,
  event: ZCodeSessionEvent,
): OrchestrationV2TurnItem | undefined => {
  const payload = asRecord(event.payload);
  if (payload === undefined) return undefined;
  const kind = asString(payload["kind"]) ?? event.type;
  if (kind === undefined) return undefined;
  const seq = event.seq ?? 0;

  switch (kind) {
    // Streaming deltas.
    case "text_delta":
    case "text_start":
    case "text_end": {
      const delta = asString(payload["delta"]);
      if (delta === undefined) return undefined;
      const nativeId =
        asString(payload["assistantMessageId"]) ?? asString(payload["partId"]) ?? `text-${seq}`;
      const done = payload["done"] === true || kind === "text_end";
      return {
        ...baseItem(
          context,
          `text:${nativeId}`,
          done ? "completed" : "running",
          null,
          done ? context.now : null,
        ),
        type: "assistant_message",
        messageId: context.messageId(`text:${nativeId}`),
        text: delta,
        streaming: !done,
      } satisfies OrchestrationV2TurnItem;
    }

    case "reasoning_delta":
    case "reasoning_start":
    case "reasoning_end": {
      const delta = asString(payload["delta"]);
      if (delta === undefined) return undefined;
      const nativeId =
        asString(payload["assistantMessageId"]) ??
        asString(payload["partId"]) ??
        `reasoning-${seq}`;
      const done = payload["done"] === true || kind === "reasoning_end";
      return {
        ...baseItem(
          context,
          `reasoning:${nativeId}`,
          done ? "completed" : "running",
          null,
          done ? context.now : null,
        ),
        type: "reasoning",
        text: delta,
        streaming: !done,
      } satisfies OrchestrationV2TurnItem;
    }

    case "tool_input_start":
    case "tool_input_delta":
    case "tool_input_end":
    case "tool_call": {
      const toolCallId = asString(payload["toolCallId"]) ?? `tool-${seq}`;
      const name = asString(payload["toolName"]) ?? "tool";
      const input = asRecord(payload["input"]) ?? {};
      const command = asString(input["command"]);
      const status: OrchestrationV2TurnItem["status"] =
        kind === "tool_call" ? "running" : "running";
      if (command !== undefined) {
        return {
          ...baseItem(context, `tool:${toolCallId}`, status, name, null),
          type: "command_execution",
          input: command,
        } satisfies OrchestrationV2TurnItem;
      }
      return {
        ...baseItem(context, `tool:${toolCallId}`, status, name, null),
        type: "notification",
        ...notification(status, name),
      } satisfies OrchestrationV2TurnItem;
    }

    case "finish":
      return undefined;

    case "error": {
      const message =
        asString(payload["errorMessage"]) ??
        asString(asRecord(payload["error"])?.["message"]) ??
        "ZCode reported an error.";
      return {
        ...baseItem(context, `error-${seq}`, "failed", null, context.now),
        type: "notification",
        ...notification("failed", message),
      } satisfies OrchestrationV2TurnItem;
    }

    // Whole conversation items.
    case "message":
    case "user_message":
    case "local_agent_message": {
      const nativeId =
        asString(payload["entityId"]) ?? asString(payload["messageId"]) ?? `m-${seq}`;
      const role = asString(payload["role"]);
      const text = asString(payload["text"]) ?? contentText(payload["content"]);
      if (text === undefined) return undefined;
      // A user message is the echoed prompt, which T3 already shows.
      if (role === "user" || kind === "user_message") return undefined;
      const status = itemStatus(payload["state"] ?? "complete");
      return {
        ...baseItem(
          context,
          `message:${nativeId}`,
          status,
          null,
          isStreaming(status) ? null : context.now,
        ),
        type: "assistant_message",
        messageId: context.messageId(`message:${nativeId}`),
        text,
        streaming: isStreaming(status),
      } satisfies OrchestrationV2TurnItem;
    }

    case "reasoning": {
      const nativeId = asString(payload["entityId"]) ?? `r-${seq}`;
      const text = asString(payload["text"]);
      if (text === undefined) return undefined;
      const status = itemStatus(payload["state"]);
      return {
        ...baseItem(
          context,
          `reasoning:${nativeId}`,
          status,
          null,
          isStreaming(status) ? null : context.now,
        ),
        type: "reasoning",
        text,
        streaming: isStreaming(status),
      } satisfies OrchestrationV2TurnItem;
    }

    case "toolCall": {
      const toolCallId = asString(payload["toolCallId"]) ?? `tool-${seq}`;
      const name = asString(payload["toolName"]) ?? "tool";
      const status = itemStatus(payload["status"]);
      const input = asRecord(payload["input"]) ?? {};
      const command = asString(input["command"]) ?? asString(payload["inputText"]);
      const output = toolOutputText(payload);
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
          ...(status === "failed" ? { outputIndicatesFailure: true } : {}),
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
        ...notification(status, name, output),
      } satisfies OrchestrationV2TurnItem;
    }

    case "tool.lifecycle": {
      const toolCallId = asString(payload["toolCallId"]) ?? `tool-${seq}`;
      const phase = asString(payload["phase"]);
      const status = itemStatus(phase);
      // A started or progressing tool is already shown by its own row.
      if (phase === "scheduled" || phase === "started" || phase === "progress") return undefined;
      const name = asString(payload["toolName"]) ?? "tool";
      const errorMessage = asString(payload["errorMessage"]);
      return {
        ...baseItem(context, `lifecycle:${toolCallId}`, status, name, context.now),
        type: "notification",
        ...notification(status, errorMessage ?? `${name} ${phase ?? "finished"}`),
      } satisfies OrchestrationV2TurnItem;
    }

    case "turnHeader":
    case "turn":
    case "turn.started":
    case "turn.admission":
      // The turn's own row is the adapter's turn, which it settles on terminal.
      return undefined;

    case "turn.terminal": {
      const status = asString(payload["status"]);
      if (status === "success") return undefined;
      const message =
        asString(payload["errorMessage"]) ?? `ZCode stopped this turn (${status ?? "unknown"}).`;
      return {
        ...baseItem(context, `turn-terminal-${seq}`, "failed", null, context.now),
        type: "notification",
        ...notification("failed", message),
      } satisfies OrchestrationV2TurnItem;
    }

    case "compaction.terminal": {
      const status = asString(payload["status"]);
      if (status === "completed") return undefined;
      return {
        ...baseItem(context, `compaction-${seq}`, "failed", null, context.now),
        type: "notification",
        ...notification("failed", "ZCode could not compact the conversation."),
      } satisfies OrchestrationV2TurnItem;
    }

    case "permission.lifecycle": {
      const phase = asString(payload["phase"]);
      // `requested` is the adapter's runtime request; only the outcome is a row.
      if (phase === "requested") return undefined;
      const decision = asString(payload["decision"]);
      const name = asString(payload["toolName"]) ?? "tool";
      return {
        ...baseItem(context, `permission-${seq}`, "completed", name, context.now),
        type: "notification",
        ...notification(
          phase === "denied" || decision === "deny" ? "failed" : "completed",
          `${name} ${phase === "denied" ? "denied" : "allowed"}`,
        ),
      } satisfies OrchestrationV2TurnItem;
    }

    case "usage.delta":
    case "stream.chunk":
    case "session_startup":
    case "process_start":
    case "mcp_tool":
    case "shared_context_import":
    case "plan_approval":
    case "subagent.lifecycle":
    case "workflow.lifecycle":
      // Usage belongs on the thread; the rest is telemetry the reader does not need.
      return undefined;

    case "todo":
    case "todos": {
      const steps = todoSteps(payload["items"] ?? payload["todos"] ?? payload);
      if (steps.length === 0) return undefined;
      return {
        ...baseItem(context, `todo-${seq}`, "running", null, null),
        type: "todo_list",
        planId: PlanId.make(`todo:${seq}`),
        steps: [...steps],
      } satisfies OrchestrationV2TurnItem;
    }

    default:
      return undefined;
  }
};

/** ZCode's `turn.terminal` status drives the wire turn's terminal status. */
export const zcodeTurnStatus = (
  status: unknown,
): "completed" | "interrupted" | "cancelled" | "failed" | "running" => {
  switch (status) {
    case "success":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    default:
      return "running";
  }
};
