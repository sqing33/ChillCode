import { expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  decodeMiniMaxChildMessages,
  decodeMiniMaxSessionTree,
  isMiniMaxTaskSession,
  miniMaxChildPrompt,
  miniMaxChildResult,
  miniMaxSubagentSettled,
  miniMaxSubagentStatus,
  parseMiniMaxTaskOutcome,
  projectMiniMaxChildMessages,
  type MiniMaxChildIdentity,
  type MiniMaxChildScope,
} from "./subagents.ts";

const NOW = DateTime.makeUnsafe("2026-12-08T00:00:00.000Z");
const CHILD_THREAD_ID = ThreadId.make("thread-child");
const CHILD_ROOT_NODE_ID = NodeId.make("node-child-root");
const PARENT_THREAD_ID = ThreadId.make("thread-parent");

const scope = (): MiniMaxChildScope => ({
  childThreadId: CHILD_THREAD_ID,
  childRootNodeId: CHILD_ROOT_NODE_ID,
  parentThreadId: PARENT_THREAD_ID,
  providerThreadId: null,
});

const identity = (): MiniMaxChildIdentity => {
  let next = 0;
  const ordinals = new Map<string, number>();
  const started = new Map<string, DateTime.Utc>();
  return {
    turnItemId: (nativeItemId) => TurnItemId.make(`item:${nativeItemId}`),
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

const userMessage = (fields: Record<string, unknown>): Record<string, unknown> => ({
  role: "user",
  ...fields,
});

const assistantMessage = (fields: Record<string, unknown>): Record<string, unknown> => ({
  role: "assistant",
  ...fields,
});

it("reads a session tree's roots, children and cursor", () => {
  const tree = decodeMiniMaxSessionTree({
    sessions: [
      {
        session: { session_id: "root-1", agent_name: "mavis" },
        child_sessions: [
          {
            session_id: "child-1",
            agent_name: "worker",
            title: "Answer a number",
            session_kind: "task",
            status: { status_type: "running" },
          },
          { session_id: "child-2", session_kind: "peek" },
        ],
      },
      { session: { session_id: "root-2" } },
      { session: {} },
    ],
    next_cursor: "cursor-2",
  });

  expect(tree.nextCursor).toBe("cursor-2");
  expect(tree.nodes.map((node) => node.sessionId)).toEqual(["root-1", "root-2"]);
  expect(tree.nodes[0]?.children).toEqual([
    {
      sessionId: "child-1",
      agentName: "worker",
      title: "Answer a number",
      status: "running",
      sessionKind: "task",
      purpose: undefined,
    },
    {
      sessionId: "child-2",
      agentName: undefined,
      title: undefined,
      status: undefined,
      sessionKind: "peek",
      purpose: undefined,
    },
  ]);
});

it("reads nothing from a session tree that is not one", () => {
  expect(decodeMiniMaxSessionTree(undefined).nodes).toEqual([]);
  expect(decodeMiniMaxSessionTree({ sessions: "nope" }).nodes).toEqual([]);
  expect(decodeMiniMaxSessionTree({ sessions: [null, 3] }).nodes).toEqual([]);
});

it("reads a child the local runtime lists without a session kind", () => {
  const tree = decodeMiniMaxSessionTree({
    sessions: [
      {
        session: { session_id: "root-1", agent_name: "mavis" },
        children: [
          {
            session_id: "child-1",
            agent_name: "mavis",
            title: "Answer a number",
            purpose: "local-task:turn_1:call_1",
            status: { statusType: "running" },
          },
        ],
      },
    ],
    nextCursor: "cursor-2",
  });

  expect(tree.nextCursor).toBe("cursor-2");
  expect(tree.nodes[0]?.children).toEqual([
    {
      sessionId: "child-1",
      agentName: "mavis",
      title: "Answer a number",
      status: "running",
      sessionKind: undefined,
      purpose: "local-task:turn_1:call_1",
    },
  ]);
  expect(isMiniMaxTaskSession(tree.nodes[0]!.children[0]!)).toBe(true);
});

it("reads a child that is not a task as no task", () => {
  const tree = decodeMiniMaxSessionTree({
    sessions: [
      {
        session: { session_id: "root-1" },
        child_sessions: [
          { session_id: "peek-1", session_kind: "peek" },
          { session_id: "chat-1", session_kind: "conversation" },
          { session_id: "cron-1", session_kind: "cron", purpose: "cron:nightly" },
        ],
      },
    ],
  });

  expect(tree.nodes[0]?.children.map(isMiniMaxTaskSession)).toEqual([false, false, false]);
});

it("reads the task tool's report of the child it ran", () => {
  expect(
    parseMiniMaxTaskOutcome(
      `<task_result task_id="bg_1" session_id="child-1">
run_status: succeeded
requested_agent_name: mavis
final_text:
42
error_message: 
</task_result>`,
    ),
  ).toEqual({ sessionId: "child-1", status: "completed", result: "42" });
  expect(
    parseMiniMaxTaskOutcome(
      `<task_result task_id="bg_2" session_id="child-2">run_status: failed error_message: boom</task_result>`,
    ),
  ).toEqual({ sessionId: "child-2", status: "failed", result: null });
  expect(parseMiniMaxTaskOutcome("done")).toBeUndefined();
  expect(parseMiniMaxTaskOutcome(undefined)).toBeUndefined();
});

it("reads the message records the app-server lists", () => {
  expect(decodeMiniMaxChildMessages({ messages: [{ msg_id: "m1" }, null] })).toEqual([
    { msg_id: "m1" },
  ]);
  expect(decodeMiniMaxChildMessages({ messages: "nope" })).toEqual([]);
  expect(decodeMiniMaxChildMessages(undefined)).toEqual([]);
});

it("maps a session status onto a subagent status", () => {
  expect(miniMaxSubagentStatus("finished")).toBe("completed");
  expect(miniMaxSubagentStatus("failed")).toBe("failed");
  expect(miniMaxSubagentStatus("aborted")).toBe("cancelled");
  expect(miniMaxSubagentStatus("interrupted")).toBe("interrupted");
  expect(miniMaxSubagentStatus("running")).toBe("running");
  expect(miniMaxSubagentStatus(undefined)).toBe("running");
  expect(miniMaxSubagentSettled("completed")).toBe(true);
  expect(miniMaxSubagentSettled("running")).toBe(false);
});

it("reads a child's prompt and its own answer", () => {
  const messages = [
    userMessage({ msg_id: "m1", msg_content: "Answer a number" }),
    assistantMessage({ msg_id: "m2", msg_content: "thinking" }),
    assistantMessage({ msg_id: "m3", msg_content: "42" }),
  ];
  expect(miniMaxChildPrompt(messages)).toBe("Answer a number");
  expect(miniMaxChildResult(messages)).toBe("42");
  expect(miniMaxChildPrompt([assistantMessage({ msg_content: "42" })])).toBeUndefined();
});

it("projects a child's transcript into its own thread", () => {
  const rows = projectMiniMaxChildMessages({
    scope: scope(),
    identity: identity(),
    now: NOW,
    seen: new Map(),
    messages: [
      userMessage({ msg_id: "m1", msg_content: "Answer a number" }),
      assistantMessage({
        msg_id: "m2",
        thinking_content: "the user wants one number",
        tool_calls: [
          {
            tool_name: "read",
            tool_call_id: "call-1",
            tool_call_status: 2,
            tool_call_args: JSON.stringify({ path: "notes.txt" }),
            tool_call_result_data: JSON.stringify({ content: "42" }),
          },
        ],
        msg_content: "42",
      }),
    ],
  });

  expect(rows.messages.map((message) => [message.role, message.text, message.threadId])).toEqual([
    ["user", "Answer a number", CHILD_THREAD_ID],
    ["assistant", "42", CHILD_THREAD_ID],
  ]);
  const kinds = rows.items.map((item) => item.type);
  expect(kinds).toEqual(["user_message", "reasoning", "dynamic_tool", "assistant_message"]);
  for (const item of rows.items) {
    expect(item.threadId).toBe(CHILD_THREAD_ID);
    expect(item.runId).toBeNull();
    expect(item.nodeId).toBe(CHILD_ROOT_NODE_ID);
    expect(item.providerTurnId).toBeNull();
  }
  const tool = rows.items.find(
    (item): item is Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> =>
      item.type === "dynamic_tool",
  );
  expect(tool?.toolName).toBe("read");
  expect(tool?.input).toEqual({ path: "notes.txt" });
  expect(tool?.output).toBe("42");
});

it("publishes a child's rows only when they changed", () => {
  const seen = new Map<string, string>();
  const childScope = scope();
  const childIdentity = identity();
  const messages = [assistantMessage({ msg_id: "m2", msg_content: "4" })];

  const first = projectMiniMaxChildMessages({
    scope: childScope,
    identity: childIdentity,
    now: NOW,
    seen,
    messages,
  });
  expect(first.items).toHaveLength(1);

  const unchanged = projectMiniMaxChildMessages({
    scope: childScope,
    identity: childIdentity,
    now: NOW,
    seen,
    messages,
  });
  expect(unchanged.items).toEqual([]);
  expect(unchanged.messages).toEqual([]);

  const grown = projectMiniMaxChildMessages({
    scope: childScope,
    identity: childIdentity,
    now: NOW,
    seen,
    messages: [assistantMessage({ msg_id: "m2", msg_content: "42" })],
  });
  expect(grown.items).toHaveLength(1);
  expect(grown.items[0]?.id).toBe(first.items[0]?.id);
});

it("skips a child's runtime bookkeeping rows", () => {
  const rows = projectMiniMaxChildMessages({
    scope: scope(),
    identity: identity(),
    now: NOW,
    seen: new Map(),
    messages: [
      { role: "system", msg_id: "s1", msg_content: "system" },
      { role: "assistant", msg_id: "s2", msg_type: 3, msg_content: "event" },
      { role: "assistant", msg_id: "s3", kind: "compaction", msg_content: "compacted" },
      { role: "assistant", msg_id: "s4", msg_content_source: "system_error", msg_content: "boom" },
    ],
  });
  expect(rows.items).toEqual([]);
  expect(rows.messages).toEqual([]);
});
