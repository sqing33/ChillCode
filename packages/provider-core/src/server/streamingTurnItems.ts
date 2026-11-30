import type {
  NodeId,
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

/** The turn item variants whose text the orchestrator buffers while `streaming` is true. */
export type StreamingTurnItem = Extract<OrchestrationV2TurnItem, { readonly streaming: boolean }>;

export const isStreamingTurnItem = (item: OrchestrationV2TurnItem): item is StreamingTurnItem =>
  (item.type === "assistant_message" ||
    item.type === "reasoning" ||
    item.type === "proposed_plan") &&
  "streaming" in item &&
  item.streaming === true;

/**
 * The settled snapshot of a streaming item. The orchestrator buffers a
 * `streaming: true` row and only persists it once a settled row follows, so a
 * turn that ends while a row still streams must publish one or its text is lost.
 */
export const settleStreamingTurnItem = (
  item: StreamingTurnItem,
  status: OrchestrationV2TurnItemStatus,
  at: DateTime.Utc,
): StreamingTurnItem => ({
  ...item,
  status,
  completedAt: at,
  updatedAt: at,
  streaming: false,
});

const nodeKindFor = (item: StreamingTurnItem): OrchestrationV2ExecutionNode["kind"] => {
  switch (item.type) {
    case "assistant_message":
      return "assistant_message";
    case "reasoning":
      return "reasoning";
    case "proposed_plan":
      return "plan";
  }
};

/**
 * The settled node a settled row rides on. A running `assistant_message` or
 * `reasoning` node is buffered alongside its row, so settling a turn has to
 * publish the node too or the row references a node that was never stored.
 */
export const settleStreamingTurnItemNode = (
  item: StreamingTurnItem,
  rootNodeId: NodeId,
  at: DateTime.Utc,
): OrchestrationV2ExecutionNode | null => {
  if (item.nodeId === null || item.nodeId === rootNodeId) return null;
  return {
    id: item.nodeId,
    threadId: item.threadId,
    runId: item.runId,
    parentNodeId: rootNodeId,
    rootNodeId,
    kind: nodeKindFor(item),
    status: "completed",
    countsForRun: false,
    providerThreadId: item.providerThreadId,
    providerTurnId: item.providerTurnId,
    nativeItemRef: item.nativeItemRef,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: item.startedAt,
    completedAt: at,
  };
};

/**
 * Tracks the rows a session is still streaming. Adapters feed every emitted turn
 * item through `remember` and settle the turn's leftovers when it ends.
 */
export const makeStreamingTurnItems = () => {
  const items = new Map<string, StreamingTurnItem>();
  return {
    remember: (item: OrchestrationV2TurnItem): void => {
      const key = String(item.id);
      // A row the provider settled itself no longer needs a settling snapshot.
      if (!isStreamingTurnItem(item)) {
        items.delete(key);
        return;
      }
      items.set(key, item);
    },
    /** Returns the turn's still-streaming rows and forgets them. */
    drainFor: (providerTurnId: string): ReadonlyArray<StreamingTurnItem> => {
      const drained: Array<StreamingTurnItem> = [];
      for (const [key, item] of items) {
        if (item.providerTurnId === null || String(item.providerTurnId) !== providerTurnId)
          continue;
        items.delete(key);
        drained.push(item);
      }
      return drained;
    },
  };
};
