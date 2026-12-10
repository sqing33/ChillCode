// Projects MiniMax's subagent sessions onto T3's provider-native subagents. A
// delegated agent runs in a session of its own, so its rows live in a child
// thread and belong to no run: a child that outlives its turn keeps reporting.
import {
  type MessageId,
  type NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

import { makeSubagentConversationArtifacts } from "@t3tools/provider-core/server/subagentProjection";

import {
  MINIMAX_MESSAGE_KIND,
  argsValue,
  asInt,
  asRecord,
  asString,
  contentText,
  minimaxNativeRef,
  minimaxTurnStatus,
  toolCallStatus,
  toolCallsOf,
} from "./projection.ts";

/** Where a child's rows live: its own thread, under its own root node. */
export interface MiniMaxChildScope {
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: NodeId;
  readonly parentThreadId: ThreadId;
  readonly providerThreadId: ProviderThreadId | null;
}

/** Stable ids and ordinals for one child's rows, derived by the adapter. */
export interface MiniMaxChildIdentity {
  readonly turnItemId: (nativeItemId: string) => TurnItemId;
  readonly messageId: (nativeItemId: string) => MessageId;
  readonly ordinalFor: (nativeItemId: string) => number;
  readonly startedAtFor: (nativeItemId: string) => DateTime.Utc;
}

export interface MiniMaxChildRows {
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
}

/** A child session as the app-server's session tree reports it. */
export interface MiniMaxChildSession {
  readonly sessionId: string;
  readonly agentName: string | undefined;
  readonly title: string | undefined;
  /** `status.status_type`, whose vocabulary the app-server owns. */
  readonly status: string | undefined;
  readonly sessionKind: string | undefined;
  readonly purpose: string | undefined;
}

export interface MiniMaxSessionTreeNode {
  readonly sessionId: string;
  readonly children: ReadonlyArray<MiniMaxChildSession>;
}

/** What the `task` tool reports about the child it ran. */
export interface MiniMaxTaskOutcome {
  readonly sessionId: string;
  readonly status: OrchestrationV2Subagent["status"];
  readonly result: string | null;
}

const childSessionOf = (value: unknown): MiniMaxChildSession | undefined => {
  const record = asRecord(value);
  const sessionId = asString(record?.["session_id"]) ?? asString(record?.["sessionId"]);
  if (sessionId === undefined) return undefined;
  const status = asRecord(record?.["status"]);
  return {
    sessionId,
    agentName: asString(record?.["agent_name"]) ?? asString(record?.["agentName"]),
    title: asString(record?.["title"]),
    status: asString(status?.["status_type"]) ?? asString(status?.["statusType"]),
    sessionKind: asString(record?.["session_kind"]) ?? asString(record?.["sessionKind"]),
    purpose: asString(record?.["purpose"]),
  };
};

/**
 * The purposes the app-server gives the sessions it opens for a task. A child
 * session carries one of them, and the tree's summary may not carry the
 * session kind at all.
 */
const MINIMAX_TASK_PURPOSE_PREFIXES = ["local-task:", "local-background-task:", "team-plan:"];

/** Whether a child session is the session a delegated task ran in. */
export const isMiniMaxTaskSession = (session: MiniMaxChildSession): boolean =>
  session.sessionKind === "task" ||
  MINIMAX_TASK_PURPOSE_PREFIXES.some((prefix) => session.purpose?.startsWith(prefix) === true);

const miniMaxTaskRunStatus = (runStatus: string | undefined): OrchestrationV2Subagent["status"] => {
  switch (runStatus) {
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "canceled":
    case "stopped":
      return "cancelled";
    case "interrupted":
    case "aborted":
      return "interrupted";
    default:
      // A result that names a session means the run ended.
      return "completed";
  }
};

/**
 * The `task` tool returns the child session it ran and how that run ended. A
 * finished task session parks as `idle`, so this is the only signal that says
 * the child is done.
 */
export const parseMiniMaxTaskOutcome = (output: unknown): MiniMaxTaskOutcome | undefined => {
  if (typeof output !== "string") return undefined;
  const sessionId = /session_id="([^"]+)"/.exec(output)?.[1];
  if (sessionId === undefined) return undefined;
  const runStatus = /run_status:\s*([a-z_]+)/.exec(output)?.[1];
  const finalText = /final_text:\s*([\s\S]*?)(?:\n\s*error_message:|$)/.exec(output)?.[1]?.trim();
  return {
    sessionId,
    status: miniMaxTaskRunStatus(runStatus),
    result: finalText === undefined || finalText.length === 0 ? null : finalText,
  };
};

/**
 * `GetSessionTree` answers with roots that carry their children, so the caller
 * finds its own session and reads `child_sessions` from that node.
 */
export const decodeMiniMaxSessionTree = (
  value: unknown,
): {
  readonly nodes: ReadonlyArray<MiniMaxSessionTreeNode>;
  readonly nextCursor: string | undefined;
} => {
  const record = asRecord(value);
  const sessions = record?.["sessions"];
  const nodes = Array.isArray(sessions)
    ? sessions.flatMap((entry) => {
        const node = asRecord(entry);
        const session = asRecord(node?.["session"]);
        const sessionId = asString(session?.["session_id"]) ?? asString(session?.["sessionId"]);
        if (sessionId === undefined) return [];
        // The app-server's tree names them `child_sessions`; the local runtime
        // that serves it names them `children`.
        const children = node?.["child_sessions"] ?? node?.["children"];
        return [
          {
            sessionId,
            children: Array.isArray(children)
              ? children.flatMap((child) => {
                  const decoded = childSessionOf(child);
                  return decoded === undefined ? [] : [decoded];
                })
              : [],
          },
        ];
      })
    : [];
  return {
    nodes,
    nextCursor: asString(record?.["next_cursor"]) ?? asString(record?.["nextCursor"]),
  };
};

/** `GetMessages` answers with the same message records the prompt stream sends. */
export const decodeMiniMaxChildMessages = (
  value: unknown,
): ReadonlyArray<Record<string, unknown>> => {
  const messages = asRecord(value)?.["messages"];
  if (!Array.isArray(messages)) return [];
  return messages.flatMap((entry) => {
    const message = asRecord(entry);
    return message === undefined ? [] : [message];
  });
};

/** A subagent's status is its session's status; the app-server owns both. */
export const miniMaxSubagentStatus = (status: unknown): OrchestrationV2Subagent["status"] => {
  switch (minimaxTurnStatus(status)) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    default:
      return "running";
  }
};

const settled = (status: OrchestrationV2Subagent["status"]) =>
  status !== "running" && status !== "pending" && status !== "waiting" && status !== "idle";

export const miniMaxSubagentSettled = settled;

/** The prompt a child session was started with: its first user message. */
export const miniMaxChildPrompt = (
  messages: ReadonlyArray<Record<string, unknown>>,
): string | undefined => {
  for (const message of messages) {
    if (asString(message["role"]) !== "user") continue;
    const text = asString(message["msg_content"]) ?? contentText(message["msg_content"]);
    if (text !== undefined) return text;
  }
  return undefined;
};

/** The child's own answer: the last assistant text it produced. */
export const miniMaxChildResult = (
  messages: ReadonlyArray<Record<string, unknown>>,
): string | undefined => {
  let result: string | undefined;
  for (const message of messages) {
    if (asString(message["role"]) === "user") continue;
    if (message["msg_content_source"] === "system_error") continue;
    const text = asString(message["msg_content"]) ?? contentText(message["msg_content"]);
    if (text !== undefined) result = text;
  }
  return result;
};

/**
 * Projects a child's messages into its own thread. A snapshot repeats the whole
 * session on every read, so a row is published only when its content changed;
 * `seen` carries those fingerprints from one read to the next.
 */
export const projectMiniMaxChildMessages = (input: {
  readonly scope: MiniMaxChildScope;
  readonly identity: MiniMaxChildIdentity;
  readonly messages: ReadonlyArray<Record<string, unknown>>;
  readonly now: DateTime.Utc;
  readonly seen: Map<string, string>;
}): MiniMaxChildRows => {
  const messages: Array<OrchestrationV2ConversationMessage> = [];
  const items: Array<OrchestrationV2TurnItem> = [];
  const changed = (nativeItemId: string, fingerprint: string) => {
    if (input.seen.get(nativeItemId) === fingerprint) return false;
    input.seen.set(nativeItemId, fingerprint);
    return true;
  };
  const base = (
    nativeItemId: string,
    status: OrchestrationV2TurnItem["status"],
    title: string | null,
  ) => ({
    id: input.identity.turnItemId(nativeItemId),
    threadId: input.scope.childThreadId,
    runId: null,
    nodeId: input.scope.childRootNodeId,
    providerThreadId: input.scope.providerThreadId,
    providerTurnId: null,
    nativeItemRef: minimaxNativeRef(nativeItemId),
    parentItemId: null,
    ordinal: input.identity.ordinalFor(nativeItemId),
    status,
    title,
    startedAt: input.identity.startedAtFor(nativeItemId),
    completedAt: status === "running" || status === "pending" ? null : input.now,
    updatedAt: input.now,
  });

  input.messages.forEach((message, index) => {
    const role = asString(message["role"]);
    if (role === "system") return;
    if (asInt(message["msg_type"]) === MINIMAX_MESSAGE_KIND.systemEvent) return;
    if (asString(message["kind"]) === "compaction") return;
    const key = asString(message["msg_id"]) ?? `index:${index}`;

    const thinking = asString(message["thinking_content"]);
    if (thinking !== undefined && changed(`reasoning:${key}`, thinking)) {
      items.push({
        ...base(`reasoning:${key}`, "completed", null),
        type: "reasoning",
        text: thinking,
        streaming: false,
      });
    }

    toolCallsOf(message).forEach((call, callIndex) => {
      const name = asString(call["tool_name"]) ?? "Tool";
      const callId = asString(call["tool_call_id"]) ?? `${name}:${callIndex}`;
      const nativeItemId = `tool:${key}:${callId}`;
      const status = toolCallStatus(call["tool_call_status"]);
      const argsText = asString(call["tool_call_args"]);
      const resultText = asString(call["tool_call_result_data"]);
      const result = resultText === undefined ? undefined : asRecord(argsValue(resultText));
      const output =
        result === undefined
          ? undefined
          : (contentText(result["content"]) ??
            asString(result["error"]) ??
            asString(result["message"]));
      const fingerprint = [name, status, argsText ?? "", output ?? ""].join("\u0000");
      if (!changed(nativeItemId, fingerprint)) return;
      const description = asString(asRecord(argsValue(argsText ?? ""))?.["description"]);
      items.push({
        ...base(nativeItemId, status, description ?? name),
        type: "dynamic_tool",
        toolName: name,
        input: argsText === undefined ? null : argsValue(argsText),
        ...(output === undefined ? {} : { output }),
      });
    });

    // `msg_content_source: "system_error"` marks an error text the failure row reports.
    if (message["msg_content_source"] === "system_error") return;
    const text = asString(message["msg_content"]) ?? contentText(message["msg_content"]);
    if (text === undefined) return;
    const nativeItemId = `message:${key}`;
    if (!changed(nativeItemId, `${role ?? "assistant"}:${text}`)) return;
    const artifacts = makeSubagentConversationArtifacts({
      messageId: input.identity.messageId(nativeItemId),
      ...(role === "user" ? { senderThreadId: input.scope.parentThreadId } : {}),
      turnItemId: input.identity.turnItemId(nativeItemId),
      threadId: input.scope.childThreadId,
      rootNodeId: input.scope.childRootNodeId,
      providerThreadId: input.scope.providerThreadId,
      providerTurnId: null,
      nativeItemRef: minimaxNativeRef(nativeItemId),
      role: role === "user" ? "user" : "assistant",
      text,
      ordinal: input.identity.ordinalFor(nativeItemId),
      now: input.now,
    });
    messages.push(artifacts.message);
    items.push(artifacts.turnItem);
  });

  return { messages, items };
};
