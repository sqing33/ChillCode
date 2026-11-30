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
  decodeMiniMaxLifecycle,
  projectMiniMaxFrame,
  type MiniMaxProjectionContext,
} from "./projection.ts";

const NOW = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");

const context = (): MiniMaxProjectionContext => {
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

it("projects an assistant message chunk as a streaming message", () => {
  const item = projectMiniMaxFrame(context(), {
    type: 6,
    agent_message_chunk: {
      msg_id: "m1",
      turn_id: "t1",
      chunk_index: 0,
      role: "assistant",
      msg_content: "pong",
    },
  });
  expect(item?.type).toBe("assistant_message");
  expect(item?.type === "assistant_message" ? item.text : undefined).toBe("pong");
  expect(item?.type === "assistant_message" ? item.streaming : undefined).toBe(true);
});

it("drops a user message chunk, which T3 already shows", () => {
  const item = projectMiniMaxFrame(context(), {
    type: 6,
    agent_message_chunk: { msg_id: "m1", role: "user", msg_content: "say pong" },
  });
  expect(item).toBeUndefined();
});

it("projects a whole assistant message as settled", () => {
  const item = projectMiniMaxFrame(context(), {
    type: 2,
    agent_message: { msg_id: "m1", role: "assistant", msg_content: "pong", msg_type: 1 },
  });
  expect(item?.type).toBe("assistant_message");
  expect(item?.status).toBe("completed");
  expect(item?.completedAt).toEqual(NOW);
});

it("drops a whole user message", () => {
  const item = projectMiniMaxFrame(context(), {
    type: 2,
    agent_message: { msg_id: "m1", role: "user", msg_content: "say pong" },
  });
  expect(item).toBeUndefined();
});

it("reports a runtime status that carries a message", () => {
  const item = projectMiniMaxFrame(context(), {
    schema: "archon.runtime.event.v1",
    event_id: "evt_1",
    type: 3,
    payload: { status: 1 },
  });
  expect(item).toBeUndefined();

  const withMessage = projectMiniMaxFrame(context(), {
    type: 5,
    payload: { trace: { phase: "pi_agent_start", message: "Pi agent starting" } },
  });
  expect(withMessage).toBeUndefined();
});

it("leaves a finished session_status to the adapter's terminal", () => {
  const item = projectMiniMaxFrame(context(), {
    type: "session_status",
    session_status: { type: "finished" },
  });
  expect(item).toBeUndefined();
});

it("reports a failed session_status", () => {
  const item = projectMiniMaxFrame(context(), {
    type: "session_status",
    session_status: { type: "failed", message: "model unavailable" },
  });
  expect(item?.type).toBe("notification");
  expect(item?.type === "notification" ? item.summary : undefined).toBe("model unavailable");
});

it("drops presentation views and unknown numeric codes", () => {
  const ctx = context();
  expect(
    projectMiniMaxFrame(ctx, {
      type: "query_collapse_view",
      query_collapse_view: { query_key: "turn:t1", current_turn_id: "t1" },
    }),
  ).toBeUndefined();
  expect(projectMiniMaxFrame(ctx, { type: 10 })).toBeUndefined();
  expect(projectMiniMaxFrame(ctx, { type: 99 })).toBeUndefined();
});

it("decodes the /events lifecycle payload", () => {
  const lifecycle = decodeMiniMaxLifecycle({
    kind: "event",
    type: "session.finish",
    payload_json: JSON.stringify({
      sessionId: "mvs_1",
      agentName: "mavis",
      turnId: "turn_1",
      status: "finished",
    }),
  });
  expect(lifecycle.sessionId).toBe("mvs_1");
  expect(lifecycle.status).toBe("finished");
  expect(lifecycle.turnId).toBe("turn_1");
});

it("reads nothing from a lifecycle frame with no payload", () => {
  expect(decodeMiniMaxLifecycle({ kind: "heartbeat", timestamp: 1 })).toEqual({});
  expect(decodeMiniMaxLifecycle({ payload_json: "not json" })).toEqual({});
});

it("keeps one ordinal per native message across chunks", () => {
  const ctx = context();
  const first = projectMiniMaxFrame(ctx, {
    type: 6,
    agent_message_chunk: { msg_id: "m1", role: "assistant", msg_content: "po", chunk_index: 0 },
  });
  const second = projectMiniMaxFrame(ctx, {
    type: 6,
    agent_message_chunk: { msg_id: "m1", role: "assistant", msg_content: "ng", chunk_index: 1 },
  });
  expect(second?.ordinal).toBe(first?.ordinal);
  expect(second?.startedAt).toEqual(first?.startedAt);
});
