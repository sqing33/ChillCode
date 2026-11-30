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

import { frameChunk, projectDshFrame, type DshProjectionContext } from "./projection.ts";

const NOW = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");

const context = (): DshProjectionContext => {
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

/** The plugin's real `/session/stream` frame shape. */
const chunkFrame = (chunk: Record<string, unknown>, seq = 1) => ({
  type: "session/event",
  sessionId: "sess-1",
  seq,
  time: 1,
  data: { chunk },
});

it("reads the chunk out of a session event", () => {
  const chunk = frameChunk(chunkFrame({ type: "text-delta", text: "hi" }));
  expect(chunk?.["type"]).toBe("text-delta");
});

it("projects a text-delta as a streaming assistant message", () => {
  const item = projectDshFrame(
    context(),
    chunkFrame({ type: "text-delta", id: "m1", text: "pong" }),
  );
  expect(item?.type).toBe("assistant_message");
  expect(item?.type === "assistant_message" ? item.text : undefined).toBe("pong");
  expect(item?.type === "assistant_message" ? item.streaming : undefined).toBe(true);
});

it("settles a text-end", () => {
  const item = projectDshFrame(context(), chunkFrame({ type: "text-end", id: "m1", text: "." }));
  expect(item?.status).toBe("completed");
  expect(item?.completedAt).toEqual(NOW);
});

it("projects a reasoning-delta when the host forwards one", () => {
  const item = projectDshFrame(
    context(),
    chunkFrame({ type: "reasoning-delta", id: "r1", text: "hmm" }),
  );
  expect(item?.type).toBe("reasoning");
});

it("projects a tool-call carrying a command as a command execution", () => {
  const item = projectDshFrame(
    context(),
    chunkFrame({
      type: "tool-call",
      id: "tc1",
      toolName: "Bash",
      input: { command: "ls -la" },
    }),
  );
  expect(item?.type).toBe("command_execution");
  expect(item?.type === "command_execution" ? item.input : undefined).toBe("ls -la");
  expect(item?.completedAt).toBeNull();
});

it("projects a tool-call without a command as a notification", () => {
  const item = projectDshFrame(
    context(),
    chunkFrame({ type: "tool-call-delta", id: "tc1", toolName: "Read" }),
  );
  expect(item?.type).toBe("notification");
  expect(item?.title).toBe("Read");
});

it("settles a tool-result and marks a failed one", () => {
  const ok = projectDshFrame(
    context(),
    chunkFrame({ type: "tool-result", id: "tc1", toolName: "Bash", output: "done" }),
  );
  expect(ok?.status).toBe("completed");
  expect(ok?.completedAt).toEqual(NOW);

  const failed = projectDshFrame(
    context(),
    chunkFrame({ type: "tool-result", id: "tc2", toolName: "Bash", isError: true, output: "boom" }),
  );
  expect(failed?.status).toBe("failed");
  expect(failed?.type === "notification" ? failed.outcome : undefined).toBe("failed");
});

it("drops frames whose content is not a chunk", () => {
  const ctx = context();
  // Heartbeats, jobs and projections carry no turn row.
  expect(projectDshFrame(ctx, { type: "session/heartbeat", sessionId: "sess-1" })).toBeUndefined();
  expect(
    projectDshFrame(ctx, { type: "session/jobs", sessionId: "sess-1", jobs: [] } as never),
  ).toBeUndefined();
  // Approvals and questions are the adapter's runtime requests.
  expect(projectDshFrame(ctx, { type: "approval/requested", sessionId: "sess-1" })).toBeUndefined();
  expect(projectDshFrame(ctx, { type: "question/requested", sessionId: "sess-1" })).toBeUndefined();
});

it("drops an unknown chunk type", () => {
  expect(projectDshFrame(context(), chunkFrame({ type: "something-new" }))).toBeUndefined();
});

it("keeps one ordinal per native item across deltas", () => {
  const ctx = context();
  const first = projectDshFrame(ctx, chunkFrame({ type: "text-delta", id: "m1", text: "po" }, 1));
  const second = projectDshFrame(ctx, chunkFrame({ type: "text-delta", id: "m1", text: "ng" }, 2));
  expect(second?.ordinal).toBe(first?.ordinal);
  expect(second?.startedAt).toEqual(first?.startedAt);
});
