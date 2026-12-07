import { expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import {
  decodeMiniMaxEventPayload,
  decodeMiniMaxLifecycle,
  makeMiniMaxFrameProjector,
  type MiniMaxProjectionContext,
} from "./projection.ts";
import { decodeMiniMaxEvent } from "./protocol.ts";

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

/** The assistant text of the rows, in the order the frames produced them. */
const texts = (items: ReadonlyArray<OrchestrationV2TurnItem>): ReadonlyArray<string> =>
  items.flatMap((item) =>
    item.type === "assistant_message" || item.type === "reasoning" ? [item.text] : [],
  );

const chunk = (fields: Record<string, unknown>): Record<string, unknown> => ({
  type: 6,
  agent_message_chunk: { role: "assistant", ...fields },
});

const message = (fields: Record<string, unknown>): Record<string, unknown> => ({
  type: 2,
  agent_message: { role: "assistant", ...fields },
});

it("accumulates text deltas into one row", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const first = projector.project(ctx, chunk({ msg_id: "m1", chunk_index: 0, msg_content: "po" }));
  const second = projector.project(ctx, chunk({ msg_id: "m1", chunk_index: 1, msg_content: "ng" }));

  expect(texts(first)).toEqual(["po"]);
  expect(texts(second)).toEqual(["pong"]);
  expect(second[0]?.id).toBe(first[0]?.id);
  expect(second[0]?.type === "assistant_message" ? second[0].streaming : undefined).toBe(true);
});

it("projects thinking as a reasoning row and closes it when text starts", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const thinking = projector.project(
    ctx,
    chunk({ msg_id: "m1", thinking_content: "连上 NAS 看看 Lucky 的配置。" }),
  );
  expect(thinking).toHaveLength(1);
  expect(thinking[0]?.type).toBe("reasoning");
  expect(thinking[0]?.type === "reasoning" ? thinking[0].text : undefined).toBe(
    "连上 NAS 看看 Lucky 的配置。",
  );
  expect(thinking[0]?.type === "reasoning" ? thinking[0].streaming : undefined).toBe(true);

  const answer = projector.project(ctx, chunk({ msg_id: "m1", msg_content: "好了" }));
  // The reasoning row settles before the answer starts streaming.
  expect(answer.map((item) => item.type)).toEqual(["reasoning", "assistant_message"]);
  expect(answer[0]?.status).toBe("completed");
  expect(answer[0]?.type === "reasoning" ? answer[0].streaming : undefined).toBe(false);
});

it("replaces streamed deltas with the final message text", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  projector.project(ctx, chunk({ msg_id: "m1", msg_content: "po" }));
  const final = projector.project(ctx, message({ msg_id: "m1", msg_type: 1, msg_content: "pong" }));
  expect(texts(final)).toEqual(["pong"]);
  expect(final[0]?.status).toBe("completed");
  expect(final[0]?.completedAt).toEqual(NOW);
});

it("replaces streamed thinking with the final whole thinking", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  projector.project(ctx, chunk({ msg_id: "m1", thinking_content: "连上 NAS" }));
  const final = projector.project(
    ctx,
    message({ msg_id: "m1", msg_type: 2, thinking_content: "连上 NAS 看看 Lucky 的配置。" }),
  );
  expect(texts(final)).toEqual(["连上 NAS 看看 Lucky 的配置。"]);
  expect(final[0]?.type).toBe("reasoning");
  expect(final[0]?.status).toBe("completed");
});

it("keeps thinking, tool calls and the answer apart in one turn", () => {
  // The shape a live turn takes: a line of thinking, several commands, then the
  // answer. Each message carries its own msg_id, so the rows stay separate.
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const rows: string[] = [];
  const push = (frame: Record<string, unknown>): void => {
    for (const item of projector.project(ctx, frame)) {
      rows.push(
        item.type === "reasoning"
          ? `thinking:${item.text}`
          : item.type === "command_execution"
            ? `cmd:${item.input}:${item.status}`
            : `${item.type}:${item.title ?? ""}`,
      );
    }
  };

  push(chunk({ msg_id: "m1", thinking_content: "连上 NAS 看看 Lucky 的配置。" }));
  push(
    chunk({
      msg_id: "m2",
      tool_calls: [
        {
          tool_name: "bash",
          tool_call_id: "c1",
          tool_call_status: 1,
          tool_call_args: JSON.stringify({
            command: "ssh nas 'docker ps'",
            description: "查看容器",
          }),
        },
      ],
    }),
  );
  push(
    message({
      msg_id: "m2",
      msg_type: 2,
      tool_calls: [
        {
          tool_name: "bash",
          tool_call_id: "c1",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({
            command: "ssh nas 'docker ps'",
            description: "查看容器",
          }),
          tool_call_result_data: JSON.stringify({ content: [{ type: "text", text: "lucky" }] }),
        },
      ],
    }),
  );
  push(chunk({ msg_id: "m3", thinking_content: "现在看 102。" }));
  push(
    message({
      msg_id: "m4",
      msg_type: 2,
      msg_content: "配置写在 Lucky 的 SSH 规则里。",
    }),
  );

  expect(rows).toEqual([
    "thinking:连上 NAS 看看 Lucky 的配置。",
    "thinking:连上 NAS 看看 Lucky 的配置。", // settled when the command starts
    "cmd:ssh nas 'docker ps':running",
    "cmd:ssh nas 'docker ps':completed",
    "thinking:现在看 102。",
    "thinking:现在看 102。", // settled when the answer starts
    "assistant_message:",
  ]);
});

it("keeps the deltas when the final message repeats no text", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  projector.project(ctx, chunk({ msg_id: "m1", msg_content: "pong" }));
  const final = projector.project(ctx, message({ msg_id: "m1", msg_type: 1, msg_content: "" }));
  expect(final).toEqual([]);
  expect(texts(projector.close(ctx, "completed"))).toEqual(["pong"]);
});

it("projects a tool-only message, whose msg_content is empty", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const items = projector.project(
    ctx,
    message({
      msg_id: "m2",
      msg_type: 2,
      msg_content: "",
      thinking_content: "先看一下容器。",
      tool_calls: [
        {
          tool_name: "bash",
          tool_call_id: "call_1",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({
            command: "ssh nas 'docker ps'",
            description: "连接 NAS 查看容器",
          }),
          tool_call_result_data: JSON.stringify({
            content: [{ type: "text", text: "NAMES STATUS\nlucky running" }],
            details: { execution: { status: "succeeded", exitCode: 0 } },
          }),
        },
      ],
    }),
  );

  expect(items.map((item) => item.type)).toEqual(["reasoning", "command_execution"]);
  const tool = items[1];
  expect(tool?.type === "command_execution" ? tool.input : undefined).toBe("ssh nas 'docker ps'");
  expect(tool?.type === "command_execution" ? tool.output : undefined).toBe(
    "NAMES STATUS\nlucky running",
  );
  expect(tool?.type === "command_execution" ? tool.exitCode : undefined).toBe(0);
  expect(tool?.status).toBe("completed");
  // MiniMax's own description names the row.
  expect(tool?.title).toBe("连接 NAS 查看容器");
});

it("updates one tool row from running to completed", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const started = projector.project(
    ctx,
    chunk({
      msg_id: "m2",
      tool_calls: [
        {
          tool_name: "bash",
          tool_call_id: "call_1",
          tool_call_status: 1,
          tool_call_args: JSON.stringify({ command: "ls" }),
        },
      ],
    }),
  );
  expect(started).toHaveLength(1);
  expect(started[0]?.status).toBe("running");

  const finished = projector.project(
    ctx,
    message({
      msg_id: "m2",
      msg_type: 2,
      msg_content: "",
      tool_calls: [
        {
          tool_name: "bash",
          tool_call_id: "call_1",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({ command: "ls" }),
          tool_call_result_data: JSON.stringify({ content: [{ type: "text", text: "README.md" }] }),
        },
      ],
    }),
  );
  expect(finished[0]?.id).toBe(started[0]?.id);
  expect(finished[0]?.status).toBe("completed");
  expect(finished[0]?.type === "command_execution" ? finished[0].output : undefined).toBe(
    "README.md",
  );
});

it("projects a failed command with its failure output", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const items = projector.project(
    ctx,
    message({
      msg_id: "m3",
      msg_type: 2,
      tool_calls: [
        {
          tool_name: "bash",
          tool_call_id: "call_2",
          tool_call_status: 3,
          tool_call_args: JSON.stringify({ command: "tailscale ping 100.107.245.70" }),
          tool_call_result_data: JSON.stringify({
            content: [{ type: "text", text: "timeout" }],
            details: { execution: { status: "failed", exitCode: 1 } },
          }),
        },
      ],
    }),
  );
  const tool = items[0];
  expect(tool?.status).toBe("failed");
  expect(tool?.type === "command_execution" ? tool.exitCode : undefined).toBe(1);
  expect(tool?.type === "command_execution" ? tool.outputIndicatesFailure : undefined).toBe(true);
});

it("waits for the prepared frame instead of publishing each argument fragment", () => {
  // A live turn streams the arguments one fragment per chunk (`preparing`, 4)
  // and only reports the call once they are complete (`prepared`, 5).
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  for (const fragment of ['{"', "command", '":"', "echo", " hi", '"}']) {
    expect(
      projector.project(
        ctx,
        chunk({
          msg_id: "m1",
          chunk_index: 0,
          tool_calls: [
            {
              tool_name: "bash",
              tool_call_id: "call_1",
              tool_call_status: 4,
              tool_call_args_delta: fragment,
            },
          ],
        }),
      ),
    ).toEqual([]);
  }

  const prepared = projector.project(
    ctx,
    chunk({
      msg_id: "m1",
      chunk_index: 6,
      tool_calls: [{ tool_name: "bash", tool_call_id: "call_1", tool_call_status: 5 }],
    }),
  );
  expect(prepared).toHaveLength(1);
  expect(prepared[0]?.type).toBe("command_execution");
  expect(prepared[0]?.status).toBe("running");
  expect(prepared[0]?.type === "command_execution" ? prepared[0].input : undefined).toBe("echo hi");
});

it("reads the result a live completion chunk carries", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const items = projector.project(
    ctx,
    chunk({
      msg_id: "m1",
      chunk_index: 50,
      tool_calls: [
        {
          tool_name: "bash",
          tool_call_id: "d9fe5ce4",
          parent_tool_call_id: "call_parent",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({ command: "echo hi" }),
          tool_call_result_data: JSON.stringify({
            content: [{ type: "text", text: "hi\n" }],
            details: {
              execution: { status: "succeeded", reason: "exited", exitCode: 0 },
              description: "echo hi",
            },
          }),
        },
      ],
    }),
  );
  const tool = items[0];
  expect(tool?.type).toBe("command_execution");
  expect(tool?.type === "command_execution" ? tool.output : undefined).toBe("hi\n");
  expect(tool?.type === "command_execution" ? tool.exitCode : undefined).toBe(0);
  expect(tool?.status).toBe("completed");
});

it("keeps a programmatic parent call and its child apart", () => {
  // `run_code` executes a nested tool; the child carries parent_tool_call_id and
  // is a shell command, so it lands in its own row next to the parent.
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const items = projector.project(
    ctx,
    message({
      msg_id: "m1",
      msg_type: 2,
      msg_content: "",
      tool_calls: [
        {
          tool_name: "run_code",
          tool_call_id: "call_parent",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({ code: "await tools.bash({ command: 'echo hi' })" }),
          tool_call_result_data: JSON.stringify({
            content: [{ type: "text", text: '{"out":"hi"}' }],
          }),
        },
        {
          tool_name: "bash",
          tool_call_id: "call_child",
          parent_tool_call_id: "call_parent",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({ command: "echo hi" }),
          tool_call_result_data: JSON.stringify({ content: [{ type: "text", text: "hi\n" }] }),
        },
      ],
    }),
  );
  expect(items.map((item) => item.type)).toEqual(["dynamic_tool", "command_execution"]);
  expect(items[0]?.type === "dynamic_tool" ? items[0].toolName : undefined).toBe("run_code");
  expect(items[1]?.type === "command_execution" ? items[1].input : undefined).toBe("echo hi");
  expect(items[1]?.id).not.toBe(items[0]?.id);
});

it("maps the common tools onto their own rows", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const items = projector.project(
    ctx,
    message({
      msg_id: "m4",
      msg_type: 2,
      tool_calls: [
        {
          tool_name: "read",
          tool_call_id: "c1",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({ path: "/tmp/a.txt" }),
        },
        {
          tool_name: "edit",
          tool_call_id: "c2",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({ path: "/tmp/a.txt" }),
        },
        {
          tool_name: "grep",
          tool_call_id: "c3",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({ pattern: "lucky" }),
        },
        {
          tool_name: "mcp_invoke",
          tool_call_id: "c4",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({ tool_name: "x" }),
        },
      ],
    }),
  );
  expect(items.map((item) => item.type)).toEqual([
    "dynamic_tool",
    "file_change",
    "file_search",
    "dynamic_tool",
  ]);
  expect(items[1]?.type === "file_change" ? items[1].fileName : undefined).toBe("/tmp/a.txt");
  expect(items[2]?.type === "file_search" ? items[2].pattern : undefined).toBe("lucky");
  expect(items[3]?.type === "dynamic_tool" ? items[3].toolName : undefined).toBe("mcp_invoke");
});

it("settles a turn that ended mid-thinking", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  projector.project(ctx, chunk({ msg_id: "m1", thinking_content: "正在检查网络" }));
  const settled = projector.close(ctx, "interrupted");
  expect(settled.map((item) => item.type)).toEqual(["reasoning"]);
  expect(settled[0]?.status).toBe("interrupted");
  expect(settled[0]?.type === "reasoning" ? settled[0].streaming : undefined).toBe(false);
});

it("settles a tool call the turn ended on", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  projector.project(
    ctx,
    chunk({
      msg_id: "m2",
      tool_calls: [
        {
          tool_name: "bash",
          tool_call_id: "call_1",
          tool_call_status: 1,
          tool_call_args: JSON.stringify({ command: "sleep 100" }),
        },
      ],
    }),
  );
  const settled = projector.close(ctx, "interrupted");
  expect(settled).toHaveLength(1);
  expect(settled[0]?.status).toBe("interrupted");
  expect(settled[0]?.completedAt).toEqual(NOW);
});

it("leaves finished rows alone when the turn closes", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  projector.project(ctx, message({ msg_id: "m1", msg_type: 1, msg_content: "pong" }));
  expect(projector.close(ctx, "completed")).toEqual([]);
});

it("drops a user chunk and a system event", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  expect(
    projector.project(ctx, { type: 6, agent_message_chunk: { role: "user", msg_content: "hi" } }),
  ).toEqual([]);
  expect(
    projector.project(ctx, message({ msg_id: "m1", role: "user", msg_content: "hi" })),
  ).toEqual([]);
  expect(
    projector.project(ctx, message({ msg_id: "m9", msg_type: 3, msg_content: "runtime notice" })),
  ).toEqual([]);
});

it("drops a compaction message", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  expect(
    projector.project(
      ctx,
      message({ msg_id: "m1", kind: "compaction", thinking_content: "compressed summary" }),
    ),
  ).toEqual([]);
});

it("reports a failed session_status", () => {
  const projector = makeMiniMaxFrameProjector();
  const item = projector.project(context(), {
    type: "session_status",
    session_status: { type: "failed", message: "model unavailable" },
  });
  expect(item[0]?.type).toBe("notification");
  expect(item[0]?.type === "notification" ? item[0].summary : undefined).toBe("model unavailable");
});

it("leaves a finished session_status to the adapter's terminal", () => {
  const projector = makeMiniMaxFrameProjector();
  expect(
    projector.project(context(), {
      type: "session_status",
      session_status: { type: "finished" },
    }),
  ).toEqual([]);
});

it("drops presentation views, heartbeats and unknown codes", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  expect(
    projector.project(ctx, {
      type: "query_collapse_view",
      query_collapse_view: { query_key: "turn:t1", current_turn_id: "t1" },
    }),
  ).toEqual([]);
  expect(projector.project(ctx, { type: 10 })).toEqual([]);
  expect(projector.project(ctx, { type: 5, payload: { trace: { message: "x" } } })).toEqual([]);
  expect(projector.project(ctx, { type: 99 })).toEqual([]);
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

it("keeps a global event's payload through the event decoder", () => {
  const event = Option.getOrUndefined(
    decodeMiniMaxEvent({
      kind: "event",
      type: "turn.prompt_suggestion.generated",
      payload_json: JSON.stringify({ sessionId: "mvs_1", suggestion: "next" }),
    }),
  );
  expect(decodeMiniMaxEventPayload(event as unknown as Record<string, unknown>)).toEqual({
    sessionId: "mvs_1",
    suggestion: "next",
  });
});

it("keeps one ordinal per native row across chunks", () => {
  const projector = makeMiniMaxFrameProjector();
  const ctx = context();
  const first = projector.project(ctx, chunk({ msg_id: "m1", msg_content: "po" }));
  const second = projector.project(ctx, chunk({ msg_id: "m1", msg_content: "ng" }));
  expect(second[0]?.ordinal).toBe(first[0]?.ordinal);
  expect(second[0]?.startedAt).toEqual(first[0]?.startedAt);
});
