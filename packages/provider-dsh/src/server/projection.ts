// Projects the DSH mobile host's session stream onto T3's turn items. Session
// events carry their delta in `data.chunk`; approvals and questions arrive as
// top-level frames the adapter turns into runtime requests.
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

import type { DshStreamFrame } from "./protocol.ts";

export const DSH_PROVIDER = ProviderDriverKind.make("dsh");

export const dshNativeRef = (nativeId: string | null): OrchestrationV2ProviderRef => ({
  driver: DSH_PROVIDER,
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

export interface DshProjectionContext {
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
  summary: summary.length > 0 ? summary : "DSH",
  ...(detail === undefined || detail.length === 0 ? {} : { detail }),
});

const baseItem = (
  context: DshProjectionContext,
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
  nativeItemRef: dshNativeRef(nativeItemId),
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

/** The chunk a session event carries, which is where the delta lives. */
export const frameChunk = (frame: DshStreamFrame): Record<string, unknown> | undefined => {
  const data = asRecord(frame.data);
  const chunk = asRecord(data?.["chunk"]);
  if (chunk !== undefined) return chunk;
  const payload = asRecord(frame.payload);
  return asRecord(payload?.["chunk"]);
};

/**
 * One projected row, or `undefined` when the frame carries nothing T3 shows.
 * Frames whose content lives outside `data.chunk` (approvals, questions, jobs,
 * heartbeats) are the adapter's or the client's, not a turn row.
 */
export const projectDshFrame = (
  context: DshProjectionContext,
  frame: DshStreamFrame,
): OrchestrationV2TurnItem | undefined => {
  const chunk = frameChunk(frame);
  if (chunk === undefined) return undefined;
  const kind = asString(chunk["type"]);
  if (kind === undefined) return undefined;
  const seq = frame.seq ?? 0;

  switch (kind) {
    case "text-delta":
    case "text-start":
    case "text-end": {
      const text = asString(chunk["text"]) ?? asString(chunk["delta"]);
      if (text === undefined) return undefined;
      const nativeId = asString(chunk["id"]) ?? asString(chunk["messageId"]) ?? `text-${seq}`;
      const done = kind === "text-end";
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
        text,
        streaming: !done,
      } satisfies OrchestrationV2TurnItem;
    }

    case "reasoning-delta":
    case "reasoning": {
      // The plugin drops reasoning before it leaves the host, but a host that
      // forwards it still gets a row rather than silence.
      const text = asString(chunk["text"]) ?? asString(chunk["delta"]);
      if (text === undefined) return undefined;
      const nativeId = asString(chunk["id"]) ?? `reasoning-${seq}`;
      return {
        ...baseItem(context, `reasoning:${nativeId}`, "running", null, null),
        type: "reasoning",
        text,
        streaming: true,
      } satisfies OrchestrationV2TurnItem;
    }

    case "tool-call":
    case "tool-call-delta": {
      const nativeId = asString(chunk["id"]) ?? asString(chunk["toolCallId"]) ?? `tool-${seq}`;
      const name = asString(chunk["toolName"]) ?? asString(chunk["name"]) ?? "tool";
      const input = asRecord(chunk["input"]) ?? asRecord(chunk["args"]) ?? {};
      const command = asString(input["command"]) ?? asString(chunk["command"]);
      if (command !== undefined) {
        return {
          ...baseItem(context, `tool:${nativeId}`, "running", name, null),
          type: "command_execution",
          input: command,
        } satisfies OrchestrationV2TurnItem;
      }
      return {
        ...baseItem(context, `tool:${nativeId}`, "running", name, null),
        type: "notification",
        ...notification("running", name),
      } satisfies OrchestrationV2TurnItem;
    }

    case "tool-result": {
      const nativeId = asString(chunk["id"]) ?? asString(chunk["toolCallId"]) ?? `tool-${seq}`;
      const name = asString(chunk["toolName"]) ?? asString(chunk["name"]) ?? "tool";
      const status: OrchestrationV2TurnItem["status"] =
        chunk["isError"] === true || asString(chunk["status"]) === "error" ? "failed" : "completed";
      const output =
        contentText(chunk["output"]) ?? asString(chunk["output"]) ?? asString(chunk["text"]);
      return {
        ...baseItem(context, `tool:${nativeId}`, status, name, context.now),
        type: "notification",
        ...notification(status, name, output),
      } satisfies OrchestrationV2TurnItem;
    }

    default:
      return undefined;
  }
};

/** DSH's turn state drives the wire turn's terminal status. */
export const dshTurnStatus = (
  state: unknown,
): "completed" | "interrupted" | "cancelled" | "failed" | "running" => {
  switch (state) {
    case "completed":
    case "idle":
    case "finished":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "cancelled":
    case "canceled":
    case "aborted":
    case "stopped":
      return "cancelled";
    default:
      return "running";
  }
};
