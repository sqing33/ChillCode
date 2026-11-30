import { describe, expect, it } from "@effect/vitest";
import { MessageId, NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  dshNativeTurnFailure,
  dshNativeTurnStatus,
  projectDshSessionEvent,
  type DshNativeProjectionContext,
} from "./nativeProjection.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const ordinals = new Map<string, number>();

const context: DshNativeProjectionContext = {
  threadId: ThreadId.make("thread:1"),
  runId: RunId.make("run:1"),
  providerThreadId: "provider-thread:1" as never,
  providerTurnId: "provider-turn:1" as never,
  now,
  turnItemId: (nativeId) => TurnItemId.make(`item:${nativeId}`),
  nodeId: (nativeId) => NodeId.make(`node:${nativeId}`),
  messageId: (nativeId) => MessageId.make(`message:${nativeId}`),
  ordinalFor: (nativeId) => {
    const existing = ordinals.get(nativeId);
    if (existing !== undefined) return existing;
    const next = ordinals.size;
    ordinals.set(nativeId, next);
    return next;
  },
  startedAtFor: () => now,
};

describe("projectDshSessionEvent", () => {
  it("projects an assistant text delta as a streaming message", () => {
    const items = projectDshSessionEvent(context, {
      type: "assistant/attempt",
      seq: 1,
      data: { stream: [{ type: "chunk", chunk: { type: "text-delta", index: 0, text: "pong" } }] },
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.type).toBe("assistant_message");
    expect(items[0]?.type === "assistant_message" ? items[0].text : "").toBe("pong");
    expect(items[0]?.type === "assistant_message" ? items[0].streaming : false).toBe(true);
  });

  it("projects a reasoning delta", () => {
    const items = projectDshSessionEvent(context, {
      type: "assistant/attempt",
      data: { stream: [{ chunk: { type: "reasoning-delta", index: 1, text: "thinking" } }] },
    });
    expect(items[0]?.type).toBe("reasoning");
  });

  it("shows a tool call that carries a command as a command execution", () => {
    const items = projectDshSessionEvent(context, {
      type: "tool/call",
      data: { callId: "c1", name: "bash", arguments: { command: "echo hi" } },
    });
    expect(items[0]?.type).toBe("command_execution");
    expect(items[0]?.type === "command_execution" ? items[0].input : "").toBe("echo hi");
  });

  it("settles a tool result and marks a failed one", () => {
    const ok = projectDshSessionEvent(context, {
      type: "tool/result",
      data: { callId: "c1", name: "bash", message: { content: [{ type: "text", text: "hi" }] } },
    });
    expect(ok[0]?.status).toBe("completed");
    const failed = projectDshSessionEvent(context, {
      type: "tool/result",
      data: { callId: "c1", name: "bash", error: { message: "boom" } },
    });
    expect(failed[0]?.status).toBe("failed");
  });

  it("drops events that carry nothing T3 shows", () => {
    expect(projectDshSessionEvent(context, { type: "turn/start", data: { turn: 1 } })).toEqual([]);
    expect(projectDshSessionEvent(context, { type: "request/context" })).toEqual([]);
    expect(projectDshSessionEvent(context, {})).toEqual([]);
  });
});

describe("dshNativeTurnStatus", () => {
  it("reads the turn's terminal from turn/end", () => {
    expect(dshNativeTurnStatus({ data: { reason: { kind: "completed" } } })).toBe("completed");
    expect(dshNativeTurnStatus({ data: { reason: { kind: "error" } } })).toBe("failed");
    expect(dshNativeTurnStatus({ data: { reason: { kind: "interrupted" } } })).toBe("interrupted");
    expect(dshNativeTurnStatus({ data: {} })).toBe("running");
  });

  it("reports the failure a turn ended with", () => {
    const failure = dshNativeTurnFailure({
      data: { reason: { kind: "error", error: { message: "auth failed", code: "AUTH" } } },
    });
    expect(failure).toEqual({ message: "auth failed", code: "AUTH" });
    expect(dshNativeTurnFailure({ data: { reason: { kind: "completed" } } })).toBeUndefined();
  });
});
