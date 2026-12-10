// Pi and its forks drive the same RPC protocol with different frame names and subagent tools.
// Everything the adapter needs to tell them apart lives here.
import type { OrchestrationV2Subagent } from "@t3tools/contracts";

import type { PiRuntime } from "../settings.ts";
import { piRecordField, piRecordNumber, piRecordString, type PiRpcRecord } from "./rpc.ts";

/** One member of a subagent-launching tool call, normalized for `emitSubagent`. */
export interface PiSubagentProjection {
  readonly key: string;
  readonly agent: string;
  readonly task: string;
  readonly model: string | null;
  readonly status: OrchestrationV2Subagent["status"];
  readonly progress?: string | undefined;
  readonly result: string | null;
  /** The child session's messages, when the subagent tool returned them. */
  readonly messages?: ReadonlyArray<unknown> | undefined;
  /** The runtime's child session name, when its transcript lives on disk rather than in the result. */
  readonly childSessionId?: string | undefined;
}

export interface PiRuntimeProfile {
  readonly id: PiRuntime;
  /** Frames that end an agent run and arm the settle probe. */
  readonly isSettledFrame: (record: PiRpcRecord) => boolean;
  /** Whether `get_state` still reports work that must finish before the turn settles. */
  readonly probeBlocksSettle: (data: unknown) => boolean;
  /** Whether a frame reports a prompt the runtime consumed without invoking the agent. */
  readonly promptWasCommandOnly: (record: PiRpcRecord) => boolean;
  readonly subagent: {
    readonly toolName: string;
    /** Members of one launch, read from a tool result or partial result. */
    readonly project: (details: unknown, completed: boolean) => ReadonlyArray<PiSubagentProjection>;
  };
  /** Friendly titles for tools whose raw name is all the UI would otherwise show. */
  readonly toolTitle: (toolName: string, args: unknown) => string | undefined;
  /** The runtime pushes its command catalog instead of answering a `get_commands` request. */
  readonly commandsFromPushedFrame: boolean;
  /** The runtime exits on Pi's project-trust flags instead of accepting them. */
  readonly acceptsProjectTrustArguments: boolean;
  /** The runtime has no `auth check --provider` command. */
  readonly supportsAuthCheck: boolean;
  /** Directory under the user's home holding this runtime's agent state. */
  readonly homeDirectoryName: string;
}

function recordArray(input: unknown, key: string): ReadonlyArray<unknown> {
  const value = piRecordField(input, key);
  return Array.isArray(value) ? value : [];
}

// Pi reports queue depth as `pendingMessageCount`; a fork that renamed it to `queuedMessageCount`
// must still block settlement, so both are read.
function probeReportsWork(data: unknown): boolean {
  return (
    piRecordField(data, "isStreaming") === true ||
    piRecordField(data, "isCompacting") === true ||
    (piRecordNumber(data, "pendingMessageCount") ??
      piRecordNumber(data, "queuedMessageCount") ??
      0) > 0
  );
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  return content
    .map((block) =>
      piRecordField(block, "type") === "text" ? (piRecordString(block, "text") ?? "") : "",
    )
    .join("");
}

function piSubagentOutput(result: unknown): string {
  const stopReason = piRecordString(result, "stopReason");
  const failed =
    (piRecordNumber(result, "exitCode") ?? 0) !== 0 ||
    stopReason === "error" ||
    stopReason === "aborted";
  if (failed) {
    const failure = piRecordString(result, "errorMessage") || piRecordString(result, "stderr");
    if (failure !== undefined && failure.length > 0) return failure;
  }
  const messages = recordArray(result, "messages");
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (piRecordString(message, "role") !== "assistant") continue;
    const text = contentText(piRecordField(message, "content"));
    if (text.length > 0) return text;
  }
  return "";
}

function piProfile(): PiRuntimeProfile {
  return {
    id: "pi",
    isSettledFrame: (record) => record["type"] === "agent_settled",
    probeBlocksSettle: probeReportsWork,
    promptWasCommandOnly: (record) =>
      piRecordString(piRecordField(record, "data"), "disposition") === "handled",
    subagent: {
      toolName: "subagent",
      project: (details, completed) => {
        const projections: Array<PiSubagentProjection> = [];
        for (const [index, result] of recordArray(details, "results").entries()) {
          const agent = piRecordString(result, "agent");
          const task = piRecordString(result, "task");
          if (agent === undefined || task === undefined) continue;
          const finished = completed || piRecordField(result, "finished") === true;
          const stopReason = piRecordString(result, "stopReason");
          const interrupted = finished && stopReason === "aborted";
          const failed =
            finished &&
            !interrupted &&
            ((piRecordNumber(result, "exitCode") ?? 0) !== 0 || stopReason === "error");
          const outputText = piSubagentOutput(result);
          const messages = recordArray(result, "messages");
          projections.push({
            key: `${piRecordNumber(result, "step") ?? index}`,
            agent,
            task,
            model: piRecordString(result, "model") ?? null,
            status: interrupted
              ? "interrupted"
              : failed
                ? "failed"
                : finished
                  ? "completed"
                  : "running",
            progress: !finished && outputText.length > 0 ? outputText.slice(0, 200) : undefined,
            result: finished && outputText.length > 0 ? outputText.slice(0, 10_000) : null,
            ...(messages.length === 0 ? {} : { messages }),
          });
        }
        return projections;
      },
    },
    toolTitle: () => undefined,
    commandsFromPushedFrame: false,
    acceptsProjectTrustArguments: true,
    supportsAuthCheck: true,
    homeDirectoryName: ".pi",
  };
}

function ompTaskStatus(status: string | undefined): OrchestrationV2Subagent["status"] {
  switch (status) {
    case "pending":
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "waiting":
    case "paused":
      return "waiting";
    case "failed":
    case "error":
      return "failed";
    case "aborted":
    case "cancelled":
    case "canceled":
    case "interrupted":
      return "interrupted";
    default:
      return "completed";
  }
}

function ompProfile(): PiRuntimeProfile {
  return {
    id: "omp",
    isSettledFrame: (record) => {
      switch (record["type"]) {
        case "agent_end":
          // `willRetry` precedes `auto_retry_*` and a further `agent_end`; settling there would
          // finalize the turn mid-retry.
          return record["willRetry"] !== true;
        case "session_settled":
          return true;
        default:
          return false;
      }
    },
    // omp wakes the session again when a background job finishes, so a turn that ends with one
    // still running must not settle: the wake's `agent_start` would land outside a turn.
    probeBlocksSettle: (data) =>
      probeReportsWork(data) || piRecordField(data, "hasPendingAsyncWork") === true,
    // omp answers the request itself with a bare success and reports the outcome on
    // `prompt_result`, which arrives after the response.
    promptWasCommandOnly: (record) =>
      (record["type"] === "response" &&
        piRecordString(piRecordField(record, "data"), "disposition") === "handled") ||
      (record["type"] === "prompt_result" && record["agentInvoked"] === false),
    subagent: {
      toolName: "task",
      project: (details) => {
        const projections: Array<PiSubagentProjection> = [];
        for (const [index, entry] of recordArray(details, "progress").entries()) {
          const agent = piRecordString(entry, "agent");
          if (agent === undefined) continue;
          const status = ompTaskStatus(piRecordString(entry, "status"));
          const finished = status !== "running" && status !== "pending" && status !== "waiting";
          const id = piRecordString(entry, "id");
          const recent = recordArray(entry, "recentOutput").flatMap((line) => {
            const text = typeof line === "string" ? line.trim() : "";
            return text.length === 0 ? [] : [text];
          });
          const output = recent.at(-1) ?? piRecordString(entry, "resultText") ?? "";
          const messages = recordArray(entry, "messages");
          projections.push({
            key: id ?? `${index}`,
            agent,
            task: piRecordString(entry, "assignment") ?? piRecordString(entry, "task") ?? "",
            model: piRecordString(entry, "resolvedModel") ?? null,
            status,
            ...(finished ? {} : { progress: output.slice(0, 200) }),
            result: finished && output.length > 0 ? output.slice(0, 10_000) : null,
            ...(messages.length === 0 ? {} : { messages }),
            ...(id === undefined ? {} : { childSessionId: id }),
          });
        }
        return projections;
      },
    },
    toolTitle: (toolName, args) => {
      switch (toolName) {
        case "task": {
          const names = recordArray(args, "tasks").flatMap((task) => {
            const name = piRecordString(task, "name") ?? piRecordString(task, "agent");
            return name === undefined ? [] : [name];
          });
          return names.length === 0 ? undefined : `Task: ${names.join(", ")}`;
        }
        case "wait":
          return "Wait for background work";
        case "todo":
          return "Update todo list";
        default:
          return undefined;
      }
    },
    commandsFromPushedFrame: true,
    acceptsProjectTrustArguments: false,
    supportsAuthCheck: false,
    homeDirectoryName: ".omp",
  };
}

export const PI_RUNTIME_PROFILES: Record<PiRuntime, PiRuntimeProfile> = {
  pi: piProfile(),
  omp: ompProfile(),
};
