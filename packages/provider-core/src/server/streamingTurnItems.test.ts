import { describe, expect, it } from "@effect/vitest";
import { NodeId, ProviderTurnId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  isStreamingTurnItem,
  makeStreamingTurnItems,
  settleStreamingTurnItem,
  settleStreamingTurnItemNode,
} from "./streamingTurnItems.ts";

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const rootNodeId = NodeId.make("node:root");

const assistantItem = (overrides: Record<string, unknown> = {}) =>
  ({
    id: TurnItemId.make("turn-item:1"),
    threadId: ThreadId.make("thread:1"),
    runId: null,
    nodeId: NodeId.make("node:item"),
    providerThreadId: null,
    providerTurnId: ProviderTurnId.make("provider-turn:1"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running",
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    type: "assistant_message",
    messageId: "message:1",
    text: "pong",
    streaming: true,
    ...overrides,
  }) as never;

describe("streamingTurnItems", () => {
  it("recognizes only the buffered row types", () => {
    expect(isStreamingTurnItem(assistantItem())).toBe(true);
    expect(isStreamingTurnItem(assistantItem({ streaming: false }))).toBe(false);
    expect(isStreamingTurnItem(assistantItem({ type: "command_execution", streaming: true }))).toBe(
      false,
    );
  });

  it("settles a row so the orchestrator stops buffering it", () => {
    const settled = settleStreamingTurnItem(assistantItem(), "completed", at);
    expect(settled.streaming).toBe(false);
    expect(settled.status).toBe("completed");
    expect(settled.completedAt).toBe(at);
  });

  it("publishes the node a settled row references", () => {
    const node = settleStreamingTurnItemNode(assistantItem(), rootNodeId, at);
    expect(node?.id).toBe("node:item");
    expect(node?.kind).toBe("assistant_message");
    expect(node?.status).toBe("completed");
    expect(settleStreamingTurnItemNode(assistantItem({ nodeId: null }), rootNodeId, at)).toBeNull();
    expect(
      settleStreamingTurnItemNode(assistantItem({ nodeId: rootNodeId }), rootNodeId, at),
    ).toBeNull();
  });

  it("drains only the rows of the turn that ended", () => {
    const items = makeStreamingTurnItems();
    items.remember(assistantItem());
    items.remember(
      assistantItem({
        id: TurnItemId.make("turn-item:2"),
        providerTurnId: ProviderTurnId.make("provider-turn:2"),
      }),
    );
    items.remember(assistantItem({ id: TurnItemId.make("turn-item:3"), streaming: false }));

    expect(items.drainFor("provider-turn:1").map((item) => String(item.id))).toEqual([
      "turn-item:1",
    ]);
    expect(items.drainFor("provider-turn:2")).toHaveLength(1);
    expect(items.drainFor("provider-turn:1")).toHaveLength(0);
  });
});
