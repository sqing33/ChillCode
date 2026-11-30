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

import {
  makeKimiAppendAccumulator,
  projectKimiOp,
  type KimiProjectionContext,
} from "./projection.ts";

const NOW = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");

const context = (): KimiProjectionContext => {
  let next = 0;
  const ordinals = new Map<string, number>();
  const started = new Map<string, DateTime.Utc>();
  const appends = makeKimiAppendAccumulator();
  const frames = new Map<string, Record<string, unknown>>();
  return {
    instanceId: "kimi-test",
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: ProviderTurnId.make("turn-1"),
    now: NOW,
    turnItemId: (nativeItemId) => TurnItemId.make(`item:${nativeItemId}`),
    nodeId: (nativeItemId) => NodeId.make(`node:${nativeItemId}`),
    messageId: (nativeItemId) => MessageId.make(`message:${nativeItemId}`),
    // The adapter caches per native item, so a repeat op keeps its first ordinal.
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
    appends,
    frameFor: (frameId) => frames.get(frameId),
    rememberFrame: (frameId, frame) => {
      frames.set(frameId, frame);
    },
  };
};

/** Kimi's `transcriptOperationSchema` shapes, as the server sends them. */
const textFrame = (overrides: Record<string, unknown> = {}) => ({
  op: "frame.upsert",
  turnId: "t0",
  stepId: "t0.1",
  frame: { kind: "text", frameId: "f1", text: "Hello", role: "assistant", ...overrides },
});

it("projects an assistant text frame as a streaming message", () => {
  const item = projectKimiOp(context(), textFrame());
  expect(item?.type).toBe("assistant_message");
  expect(item?.type === "assistant_message" ? item.text : undefined).toBe("Hello");
  expect(item?.type === "assistant_message" ? item.streaming : undefined).toBe(true);
});

it("drops a user text frame, which T3 already shows as the message", () => {
  const item = projectKimiOp(context(), textFrame({ role: "user" }));
  expect(item).toBeUndefined();
});

it("projects a thinking frame as reasoning", () => {
  const item = projectKimiOp(context(), {
    op: "frame.upsert",
    turnId: "t0",
    stepId: "t0.1",
    frame: { kind: "thinking", frameId: "f2", text: "considering" },
  });
  expect(item?.type).toBe("reasoning");
  expect(item?.type === "reasoning" ? item.text : undefined).toBe("considering");
});

it("projects a tool frame carrying a command as a command execution", () => {
  const item = projectKimiOp(context(), {
    op: "frame.upsert",
    turnId: "t0",
    stepId: "t0.1",
    frame: {
      kind: "tool",
      frameId: "f3",
      toolCallId: "tc1",
      name: "Bash",
      state: "done",
      input: { command: "pnpm test" },
      output: "ok",
    },
  });
  expect(item?.type).toBe("command_execution");
  expect(item?.type === "command_execution" ? item.input : undefined).toBe("pnpm test");
  expect(item?.completedAt).toEqual(NOW);
});

it("keeps a running tool frame open", () => {
  const item = projectKimiOp(context(), {
    op: "frame.upsert",
    turnId: "t0",
    stepId: "t0.1",
    frame: {
      kind: "tool",
      frameId: "f3",
      toolCallId: "tc1",
      name: "Bash",
      state: "running",
      input: { command: "sleep 1" },
    },
  });
  expect(item?.status).toBe("running");
  expect(item?.completedAt).toBeNull();
});

it("marks a failed tool frame's output as indicating failure", () => {
  const item = projectKimiOp(context(), {
    op: "frame.upsert",
    turnId: "t0",
    stepId: "t0.1",
    frame: {
      kind: "tool",
      frameId: "f3",
      toolCallId: "tc1",
      name: "Bash",
      state: "error",
      input: { command: "false" },
      error: "exit 1",
    },
  });
  expect(item?.status).toBe("failed");
  expect(item?.type === "command_execution" ? item.outputIndicatesFailure : undefined).toBe(true);
});

it("projects a tool frame without a command as a notification row", () => {
  const item = projectKimiOp(context(), {
    op: "frame.upsert",
    turnId: "t0",
    stepId: "t0.1",
    frame: {
      kind: "tool",
      frameId: "f4",
      toolCallId: "tc2",
      name: "Read",
      state: "done",
      output: "3 lines",
    },
  });
  expect(item?.type).toBe("notification");
  expect(item?.title).toBe("Read");
});

it("projects a notice frame at its own level", () => {
  const item = projectKimiOp(context(), {
    op: "frame.upsert",
    turnId: "t0",
    stepId: "t0.1",
    frame: { kind: "notice", frameId: "f5", level: "error", message: "Model not set" },
  });
  expect(item?.type).toBe("notification");
  expect(item?.type === "notification" ? item.summary : undefined).toBe("Model not set");
  expect(item?.type === "notification" ? item.outcome : undefined).toBe("failed");
});

it("reports a failed step but stays quiet about a clean one", () => {
  const failed = projectKimiOp(context(), {
    op: "step.upsert",
    turnId: "t0",
    step: {
      kind: "step",
      stepId: "t0.1",
      turnId: "t0",
      ordinal: 1,
      state: "failed",
      endMessage: "boom",
    },
  });
  expect(failed?.type).toBe("notification");
  expect(failed?.type === "notification" ? failed.summary : undefined).toBe("boom");

  const clean = projectKimiOp(context(), {
    op: "step.upsert",
    turnId: "t0",
    step: { kind: "step", stepId: "t0.2", turnId: "t0", ordinal: 2, state: "completed" },
  });
  expect(clean).toBeUndefined();
});

it("reports a failed turn but leaves a clean one to the adapter's terminal", () => {
  const failed = projectKimiOp(context(), {
    op: "turn.upsert",
    turn: { kind: "turn", turnId: "t0", ordinal: 0, state: "failed", error: "Model not set" },
  });
  expect(failed?.type === "notification" ? failed.summary : undefined).toBe("Model not set");

  const clean = projectKimiOp(context(), {
    op: "turn.upsert",
    turn: { kind: "turn", turnId: "t0", ordinal: 0, state: "completed" },
  });
  expect(clean).toBeUndefined();
});

it("reports a prompt Kimi refused", () => {
  const item = projectKimiOp(context(), {
    op: "prompt.upsert",
    prompt: { promptId: "p1", status: "failed", createdAt: "2026-11-27T00:00:00.000Z" },
  });
  expect(item?.type).toBe("notification");
  expect(item?.status).toBe("failed");
});

it("stays quiet about a running prompt, which T3 already shows", () => {
  const item = projectKimiOp(context(), {
    op: "prompt.upsert",
    prompt: { promptId: "p1", status: "running", createdAt: "2026-11-27T00:00:00.000Z" },
  });
  expect(item).toBeUndefined();
});

it("drops undo markers, which are rewind bookkeeping", () => {
  const item = projectKimiOp(context(), {
    op: "marker.upsert",
    item: { kind: "marker", markerId: "live-m1", marker: "undo", payload: { messages: [] } },
  });
  expect(item).toBeUndefined();
});

it("leaves interactions, attachments and resets to the adapter", () => {
  const ctx = context();
  expect(projectKimiOp(ctx, { op: "interaction.upsert", interaction: {} })).toBeUndefined();
  expect(projectKimiOp(ctx, { op: "attachment.upsert", attachment: {} })).toBeUndefined();
  expect(projectKimiOp(ctx, { op: "reset", agentId: "main", snapshot: {} })).toBeUndefined();
  expect(projectKimiOp(ctx, { op: "items.remove", ids: ["x"] })).toBeUndefined();
  expect(projectKimiOp(ctx, { op: "append", target: {}, offset: 0, text: "x" })).toBeUndefined();
});

it("keeps one ordinal and start time per native item across repeats", () => {
  const ctx = context();
  const first = projectKimiOp(ctx, textFrame({ text: "a" }));
  const second = projectKimiOp(ctx, textFrame({ text: "ab" }));
  expect(second?.ordinal).toBe(first?.ordinal);
  expect(second?.startedAt).toEqual(first?.startedAt);
});
