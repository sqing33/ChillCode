import { expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { projectZCodeEvent, type ZCodeProjectionContext } from "./projection.ts";

const NOW = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");

const context = (): ZCodeProjectionContext => {
  let next = 0;
  const ordinals = new Map<string, number>();
  const started = new Map<string, DateTime.Utc>();
  return {
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: ProviderTurnId.make("turn-1"),
    now: NOW,
    turnItemId: (nativeItemId) => TurnItemId.make(`item:${nativeItemId}`),
    nodeId: (nativeItemId) => NodeId.make(`node:${nativeItemId}`),
    messageId: (nativeItemId) => MessageId.make(`message:${nativeItemId}`),
    ordinalFor: (nativeItemId) => {
      const existing = ordinals.get(nativeItemId);
      if (existing !== undefined) return existing;
      const assigned = next++;
      ordinals.set(nativeItemId, assigned);
      return assigned;
    },
    startedAtFor: (nativeItemId) => {
      const existing = started.get(nativeItemId);
      if (existing !== undefined) return existing;
      started.set(nativeItemId, NOW);
      return NOW;
    },
  };
};

/** ZCode's real `session/event` shapes, as its app-server sends them. */
const event = (payload: Record<string, unknown>, seq = 1) => ({
  sessionId: "sess_1",
  seq,
  payload,
});

it("projects a text_delta as a streaming assistant message", () => {
  const item = projectZCodeEvent(
    context(),
    event({ kind: "text_delta", assistantMessageId: "msg_1", delta: "pong", done: false }),
  );
  expect(item?.type).toBe("assistant_message");
  expect(item?.type === "assistant_message" ? item.text : undefined).toBe("pong");
  expect(item?.type === "assistant_message" ? item.streaming : undefined).toBe(true);
});

it("settles a text_delta that reports done", () => {
  const item = projectZCodeEvent(
    context(),
    event({ kind: "text_delta", assistantMessageId: "msg_1", delta: ".", done: true }),
  );
  expect(item?.status).toBe("completed");
  expect(item?.completedAt).toEqual(NOW);
});

it("projects a reasoning_delta as reasoning", () => {
  const item = projectZCodeEvent(
    context(),
    event({ kind: "reasoning_delta", assistantMessageId: "msg_1", delta: "the user wants" }),
  );
  expect(item?.type).toBe("reasoning");
  expect(item?.type === "reasoning" ? item.text : undefined).toBe("the user wants");
});

it("projects a whole reasoning item", () => {
  const item = projectZCodeEvent(
    context(),
    event({ kind: "reasoning", entityId: "r1", text: "done thinking", state: "complete" }),
  );
  expect(item?.type).toBe("reasoning");
  expect(item?.status).toBe("completed");
});

it("projects a toolCall item carrying a command as a command execution", () => {
  const item = projectZCodeEvent(
    context(),
    event({
      kind: "toolCall",
      toolCallId: "tc1",
      toolName: "Bash",
      status: "success",
      inputText: "",
      input: { command: "pnpm test" },
      outputPreview: "ok",
    }),
  );
  expect(item?.type).toBe("command_execution");
  expect(item?.type === "command_execution" ? item.input : undefined).toBe("pnpm test");
  expect(item?.type === "command_execution" ? item.output : undefined).toBe("ok");
  expect(item?.completedAt).toEqual(NOW);
});

it("marks a failed toolCall's output as indicating failure", () => {
  const item = projectZCodeEvent(
    context(),
    event({
      kind: "toolCall",
      toolCallId: "tc1",
      toolName: "Bash",
      status: "error",
      inputText: "",
      input: { command: "false" },
      error: { code: "E", message: "exit 1" },
    }),
  );
  expect(item?.status).toBe("failed");
  expect(item?.type === "command_execution" ? item.outputIndicatesFailure : undefined).toBe(true);
});

it("keeps a tool awaiting approval pending", () => {
  const item = projectZCodeEvent(
    context(),
    event({
      kind: "toolCall",
      toolCallId: "tc1",
      toolName: "Bash",
      status: "pendingApproval",
      inputText: "rm -rf",
    }),
  );
  expect(item?.status).toBe("pending");
  expect(item?.completedAt).toBeNull();
});

it("stays quiet about a tool that only started", () => {
  const item = projectZCodeEvent(
    context(),
    event({ kind: "tool.lifecycle", phase: "started", toolCallId: "tc1", toolName: "Bash" }),
  );
  expect(item).toBeUndefined();
});

it("reports a failed tool lifecycle", () => {
  const item = projectZCodeEvent(
    context(),
    event({
      kind: "tool.lifecycle",
      phase: "failed",
      toolCallId: "tc1",
      toolName: "Bash",
      errorMessage: "spawn ENOENT",
    }),
  );
  expect(item?.type).toBe("notification");
  expect(item?.type === "notification" ? item.summary : undefined).toBe("spawn ENOENT");
});

it("reports a failed turn terminal but leaves success to the adapter", () => {
  const failed = projectZCodeEvent(
    context(),
    event({ kind: "turn.terminal", status: "failed", errorMessage: "model unavailable" }),
  );
  expect(failed?.type === "notification" ? failed.summary : undefined).toBe("model unavailable");

  const ok = projectZCodeEvent(context(), event({ kind: "turn.terminal", status: "success" }));
  expect(ok).toBeUndefined();
});

it("leaves a requested permission to the adapter's runtime request", () => {
  const requested = projectZCodeEvent(
    context(),
    event({
      kind: "permission.lifecycle",
      phase: "requested",
      toolCallId: "tc1",
      toolName: "Bash",
    }),
  );
  expect(requested).toBeUndefined();

  const denied = projectZCodeEvent(
    context(),
    event({
      kind: "permission.lifecycle",
      phase: "denied",
      toolCallId: "tc1",
      toolName: "Bash",
      decision: "deny",
    }),
  );
  expect(denied?.type === "notification" ? denied.outcome : undefined).toBe("failed");
});

it("drops a user message, which T3 already shows", () => {
  const item = projectZCodeEvent(
    context(),
    event({ kind: "user_message", entityId: "m1", text: "say pong" }),
  );
  expect(item).toBeUndefined();
});

it("drops usage and telemetry events", () => {
  const ctx = context();
  expect(
    projectZCodeEvent(
      ctx,
      event({
        kind: "usage.delta",
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ),
  ).toBeUndefined();
  expect(
    projectZCodeEvent(
      ctx,
      event({ kind: "stream.chunk", channel: "text", chunkLength: 4, firstChunk: true }),
    ),
  ).toBeUndefined();
  expect(projectZCodeEvent(ctx, event({ kind: "session_startup" }))).toBeUndefined();
});

it("drops events with no payload", () => {
  expect(projectZCodeEvent(context(), { seq: 1 })).toBeUndefined();
});
