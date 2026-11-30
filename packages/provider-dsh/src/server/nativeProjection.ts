// Projects the DSH host's own session events onto T3's turn items.
//
// Unlike the mobile plugin's stream, the host emits the session event log
// verbatim: `assistant/attempt` carries the model's stream records, tool calls
// and results are their own events, and `turn/end` settles the turn.
import {
  type OrchestrationV2TurnItem,
  type TurnItemId,
  type NodeId,
  type MessageId,
  type RunId,
  type ProviderThreadId,
  type ProviderTurnId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

import { asInt, asRecord, asString, dshNativeRef } from "./projection.ts";

export interface DshNativeProjectionContext {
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

const baseItem = (
  context: DshNativeProjectionContext,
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

/** The text a content-block list carries, joined. */
const blockText = (content: unknown): string | undefined => {
  if (typeof content === "string") return content.length > 0 ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap((entry) => {
    const block = asRecord(entry);
    const text = asString(block?.["text"]);
    return text === undefined ? [] : [text];
  });
  return parts.length === 0 ? undefined : parts.join("");
};

/**
 * One projected row for a session event, or `undefined` when the event carries
 * nothing T3 shows. Assistant content arrives as stream records inside
 * `assistant/attempt`, so every record in that array is projected.
 */
export const projectDshSessionEvent = (
  context: DshNativeProjectionContext,
  event: Record<string, unknown>,
): ReadonlyArray<OrchestrationV2TurnItem> => {
  const type = asString(event["type"]);
  if (type === undefined) return [];
  const data = asRecord(event["data"]) ?? {};
  const seq = asInt(event["seq"]) ?? 0;

  if (type === "assistant/attempt") {
    const stream = Array.isArray(data["stream"]) ? data["stream"] : [];
    return stream.flatMap((record, recordIndex): ReadonlyArray<OrchestrationV2TurnItem> => {
      const entry = asRecord(record);
      const chunk = asRecord(entry?.["chunk"]);
      if (chunk === undefined) return [];
      const kind = asString(chunk["type"]);
      const index = asInt(chunk["index"]) ?? recordIndex;

      if (kind === "text-delta") {
        const text = asString(chunk["text"]);
        if (text === undefined) return [];
        return [
          {
            ...baseItem(context, `text:${index}`, "running", null, null),
            type: "assistant_message",
            messageId: context.messageId(`text:${index}`),
            text,
            streaming: true,
          } satisfies OrchestrationV2TurnItem,
        ];
      }

      if (kind === "reasoning-delta") {
        const text = asString(chunk["text"]);
        if (text === undefined) return [];
        return [
          {
            ...baseItem(context, `reasoning:${index}`, "running", null, null),
            type: "reasoning",
            text,
            streaming: true,
          } satisfies OrchestrationV2TurnItem,
        ];
      }

      if (kind === "tool-call-delta") {
        // A delta only shows the call is under way; the settled row comes from
        // the `tool/call` event, which carries the whole argument object.
        return [];
      }

      if (kind === "finish") {
        // The stream's own terminal; the turn settles on `turn/end`.
        return [];
      }

      return [];
    });
  }

  if (type === "tool/call") {
    const callId = asString(data["callId"]) ?? `call-${seq}`;
    const name = asString(data["name"]) ?? "tool";
    const input = asRecord(data["arguments"]) ?? {};
    const command = asString(input["command"]);
    // A shell command becomes a command row; anything else is shown as a notice.
    if (command !== undefined) {
      return [
        {
          ...baseItem(context, `tool:${callId}`, "running", name, null),
          type: "command_execution",
          input: command,
        } satisfies OrchestrationV2TurnItem,
      ];
    }
    return [
      {
        ...baseItem(context, `tool:${callId}`, "running", name, null),
        type: "notification",
        source: { kind: "system" as const },
        outcome: "updated" as const,
        summary: name,
      } satisfies OrchestrationV2TurnItem,
    ];
  }

  if (type === "tool/result") {
    const callId = asString(data["callId"]) ?? `call-${seq}`;
    const name = asString(data["name"]) ?? "tool";
    const error = asRecord(data["error"]);
    const status: OrchestrationV2TurnItem["status"] = error === undefined ? "completed" : "failed";
    const output =
      blockText(asRecord(data["message"])?.["content"]) ??
      asString(error?.["message"]) ??
      undefined;
    return [
      {
        ...baseItem(context, `tool:${callId}`, status, name, context.now),
        type: "notification",
        source: { kind: "system" as const },
        outcome: status === "failed" ? ("failed" as const) : ("completed" as const),
        summary: name,
        ...(output === undefined ? {} : { detail: output }),
      } satisfies OrchestrationV2TurnItem,
    ];
  }

  if (type === "assistant/message") {
    // The settled assistant message; the streamed rows already carry its text.
    return [];
  }

  return [];
};

/** The turn's terminal status, read from `turn/end`. */
export const dshNativeTurnStatus = (
  event: Record<string, unknown>,
): "completed" | "failed" | "interrupted" | "cancelled" | "running" => {
  const reason = asRecord(asRecord(event["data"])?.["reason"]);
  switch (asString(reason?.["kind"])) {
    case "error":
      return "failed";
    case "interrupted":
    case "aborted":
      return "interrupted";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "completed":
    case "end":
      return "completed";
    default:
      return "running";
  }
};

/** The failure `turn/end` reports, when it ended with one. */
export const dshNativeTurnFailure = (
  event: Record<string, unknown>,
): { readonly message: string; readonly code?: string } | undefined => {
  const reason = asRecord(asRecord(event["data"])?.["reason"]);
  const error = asRecord(reason?.["error"]);
  if (error === undefined) return undefined;
  const message = asString(error["message"]) ?? "DSH stopped this turn because of an error.";
  const code = asString(error["code"]);
  return code === undefined ? { message } : { message, code };
};
