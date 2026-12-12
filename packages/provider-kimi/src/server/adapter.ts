// Kimi Code orchestration adapter. It drives Kimi's own server: sessions and
// prompts over REST, and the whole transcript over the subscribe_v2 WebSocket,
// so tool calls, reasoning, approvals and usage arrive as Kimi records them.
import { delegateModePrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import { ChildProcessSpawner } from "effect/process";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type RuntimeRequestId,
  type ThreadId,
  ProviderDriverKind,
} from "@t3tools/contracts";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type {
  ProviderAdapterDriver,
  ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  makeStreamingTurnItems,
  settleStreamingTurnItem,
  settleStreamingTurnItemNode,
} from "@t3tools/provider-core/server/streamingTurnItems";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import { KimiSettings } from "../settings.ts";
import { KIMI_DEFAULT_MODEL_SLUG } from "./status.ts";
import { decodeKimiPromptEnvelope, decodeKimiSessionEnvelope, makeKimiServer } from "./server.ts";
import {
  asInt as kimiInt,
  asRecord as kimiRecord,
  asString as kimiString,
  contentText as kimiContentText,
  KIMI_MAIN_AGENT,
  KIMI_PROVIDER,
  kimiNativeRef,
  kimiTurnStatus,
  makeKimiAppendAccumulator,
  projectKimiOp,
  type KimiProjectionContext,
} from "./projection.ts";
import type { KimiSocketFrame } from "./protocol.ts";

/**
 * Kimi enforces its own permission modes and exposes every transcript op, so T3
 * declares what the protocol can actually do rather than what ACP would allow.
 */
export const KimiProviderCapabilitiesV2 = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: true,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: true,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: true,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: true,
    // Kimi rewinds with `undo` markers, but T3 cannot drive that from a checkpoint yet.
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;

const KimiTranscriptOp = Schema.StructWithRest(Schema.Struct({ op: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
const KimiTranscriptOpsPayload = Schema.Struct({
  type: Schema.optional(Schema.String),
  agent_id: Schema.optional(Schema.String),
  ops: Schema.Array(KimiTranscriptOp),
  seq: Schema.optional(Schema.Int),
});
const decodeTranscriptOps = Schema.decodeUnknownOption(KimiTranscriptOpsPayload);

/** Kimi's `interactionSchema`, which arrives as an `interaction.upsert` op. */
const KimiInteraction = Schema.Struct({
  interactionId: Schema.String,
  interactionKind: Schema.Literals(["approval", "question"]),
  toolCallId: Schema.optional(Schema.String),
  state: Schema.Literals(["pending", "approved", "rejected", "cancelled", "answered", "dismissed"]),
  request: Schema.optional(Schema.Unknown),
  response: Schema.optional(Schema.Unknown),
});
type KimiInteraction = typeof KimiInteraction.Type;
const decodeKimiInteraction = Schema.decodeUnknownOption(KimiInteraction);

/**
 * Whether a held frame carries a turn's terminal state. Such a frame belongs to
 * a turn that already ended and must not settle the turn that is starting.
 */
const holdsTerminalTurnState = (frame: KimiSocketFrame): boolean => {
  if (frame.type !== "transcript.ops") return false;
  const decoded = Option.getOrUndefined(decodeTranscriptOps(frame.payload));
  if (decoded === undefined) return false;
  return decoded.ops.some((op) => {
    if (op.op !== "turn.upsert") return false;
    const state = kimiRecord(op["turn"])?.["state"];
    return state === "completed" || state === "failed" || state === "cancelled";
  });
};

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  /** Kimi's own prompt id, which its `abort` frame must name. */
  nativePromptId?: string;
  /** Kimi's transcript produced rows for this turn, so `agent idle` may settle it. */
  sawTurnContent?: boolean;
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  nextOrdinal: number;
}

interface PendingInteraction {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly item: OrchestrationV2TurnItem;
  readonly nativeInteractionId: string;
  readonly kind: "approval" | "question";
  readonly sessionId: string;
}

export interface KimiAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: KimiSettings;
  readonly environment: NodeJS.ProcessEnv;
  /** Replaces the server launch (replay tests). */
  readonly makeServer?: typeof makeKimiServer;
}

export type KimiAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost;

/** Kimi's `agent_config` for a new session; only the modes it enforces are sent. */
const kimiPermissionMode = (
  runtimeMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"],
): "manual" | "auto" | "yolo" => {
  switch (runtimeMode) {
    case "full-access":
      return "yolo";
    case "auto":
    case "auto-accept-edits":
      return "auto";
    default:
      return "manual";
  }
};

/**
 * Kimi applies `agent_config` only through `POST /sessions/{id}/profile`; the
 * same object on `POST /sessions` is accepted but ignored, which leaves a new
 * session with no model bound.
 */
const kimiAgentConfig = (
  modelSelection: ModelSelection,
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
) => ({
  ...(modelSelection.model === KIMI_DEFAULT_MODEL_SLUG ? {} : { model: modelSelection.model }),
  permission_mode: kimiPermissionMode(runtimePolicy.runtimeMode),
});

/** Kimi reads a prompt's content blocks; images go as attachment references. */
const kimiPromptContent = (
  text: string,
  attachments: ReadonlyArray<ChatAttachment>,
): ReadonlyArray<Record<string, unknown>> => [
  { type: "text", text },
  ...attachments.map((attachment) => ({
    type: "image",
    ...(attachment.mimeType === undefined ? {} : { mime_type: attachment.mimeType }),
  })),
];

const decodeKimiSettings = Schema.decodeSync(KimiSettings);
const isSteerDeclined = Schema.is(ProviderAdapter.ProviderAdapterSteerDeclinedError);

const kimiApprovalDecision = (
  decision: ProviderApprovalDecision | undefined,
): "approved" | "rejected" | "cancelled" => {
  switch (decision) {
    case "decline":
      return "rejected";
    case "cancel":
      return "cancelled";
    default:
      return "approved";
  }
};

/** Kimi's question payload; options become the wire's choice list. */
const kimiQuestions = (
  request: Record<string, unknown>,
): ReadonlyArray<OrchestrationV2UserInputQuestion> => {
  const raw = Array.isArray(request["questions"]) ? request["questions"] : [];
  const questions = raw.flatMap((entry, index) => {
    const question = kimiRecord(entry);
    if (question === undefined) return [];
    const text = kimiString(question["question"]) ?? kimiString(question["prompt"]);
    if (text === undefined) return [];
    const rawOptions = Array.isArray(question["options"]) ? question["options"] : [];
    const options = rawOptions.flatMap((optionEntry) => {
      const option = kimiRecord(optionEntry);
      const label = kimiString(option?.["label"]) ?? kimiString(option?.["title"]);
      if (label === undefined) return [];
      return [{ label, description: kimiString(option?.["description"]) ?? label }];
    });
    return [
      {
        id: kimiString(question["id"]) ?? `q${index}`,
        header: kimiString(question["header"]) ?? "Kimi Code",
        question: text,
        options,
        ...(question["multiSelect"] === true ? { multiSelect: true } : {}),
        ...(question["allowCustomAnswer"] === true ? { allowCustomAnswer: true } : {}),
      },
    ];
  });
  return questions.length === 0
    ? [
        {
          id: "q0",
          header: "Kimi Code",
          question: kimiString(request["question"]) ?? "Kimi Code needs an answer.",
          options: [],
          allowCustomAnswer: true,
        },
      ]
    : questions;
};

void ProviderDriverKind;

export const makeKimiAdapterV2 = Effect.fn("makeKimiAdapterV2")(function* (
  options: KimiAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  // openSession's requirements channel is only Scope, so the launch services are
  // captured here and provided to the server factory inside the session.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const launchServer = (input: {
    readonly binaryPath: string;
    readonly homePath: string | undefined;
    readonly port: number;
    readonly reuseRunningServer: boolean;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string;
  }) =>
    (options.makeServer ?? makeKimiServer)(input).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: KIMI_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: KIMI_PROVIDER,
    getCapabilities: Effect.fn("KimiAdapter.getCapabilities")(function () {
      return Effect.succeed(KimiProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("KimiAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("KimiAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ): Effect.fn.Return<
      ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ProviderAdapter.ProviderAdapterV2Error,
      Scope.Scope
    > {
      if (!options.settings.enabled) return yield* protocolError("Kimi Code is disabled");
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const now = yield* DateTime.now;

      const server = yield* launchServer({
        binaryPath: options.settings.binaryPath,
        homePath: options.settings.homePath.length === 0 ? undefined : options.settings.homePath,
        port: options.settings.serverPort,
        reuseRunningServer: options.settings.reuseRunningServer,
        environment: options.environment,
        cwd,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: KIMI_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );

      const session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: KIMI_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: KimiProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };

      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const commands = yield* Semaphore.make(1);
      const pending = new Map<RuntimeRequestId, PendingInteraction>();
      /**
       * Transcript frames that arrived before any turn existed. Kimi pushes a
       * session's rows as soon as a socket subscribes, which is before T3 starts
       * the run, so they are held here and replayed once the turn is registered.
       */
      const framesBeforeTurn: Array<KimiSocketFrame> = [];
      const threads = new Map<ThreadId, OrchestrationV2ProviderThread>();
      let active: ActiveTurn | undefined;
      let delegateModeDelivered = false;
      let closed = false;

      const streamingItems = makeStreamingTurnItems();
      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) => {
        if (event.type === "turn_item.updated") streamingItems.remember(event.turnItem);
        return Queue.offer(events, event).pipe(Effect.asVoid);
      };

      /**
       * Publishes a projected row with the node it references. The orchestrator
       * drops a turn item whose node was never published, so the two go out
       * together for every row that carries a node of its own.
       */
      const emitItem = Effect.fn("KimiAdapter.emitItem")(function* (
        turn: ActiveTurn,
        item: OrchestrationV2TurnItem,
      ) {
        // A row without its own node rides the run's root node.
        if (item.nodeId !== null && item.nodeId !== turn.input.rootNodeId) {
          yield* emit({
            type: "node.updated",
            driver: KIMI_PROVIDER,
            node: {
              id: item.nodeId,
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              parentNodeId: turn.input.rootNodeId,
              rootNodeId: turn.input.rootNodeId,
              kind:
                item.type === "assistant_message"
                  ? "assistant_message"
                  : item.type === "reasoning"
                    ? "reasoning"
                    : item.type === "todo_list"
                      ? "todo_list"
                      : "tool_call",
              status: item.status,
              countsForRun: false,
              providerThreadId: turn.input.providerThread.id,
              providerTurnId: turn.providerTurn.id,
              nativeItemRef: item.nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: item.startedAt,
              completedAt: item.completedAt,
            },
          });
        }
        turn.sawTurnContent = true;
        yield* emit({ type: "turn_item.updated", driver: KIMI_PROVIDER, turnItem: item });
      });

      const projectionContext = (turn: ActiveTurn, at: DateTime.Utc): KimiProjectionContext => {
        const appends = makeKimiAppendAccumulator();
        const frames = new Map<string, Record<string, unknown>>();
        return {
          instanceId: options.instanceId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          now: at,
          turnItemId: (nativeItemId) =>
            idAllocator.derive.turnItemFromProviderItem({
              driver: KIMI_PROVIDER,
              nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
            }),
          nodeId: (nativeItemId) =>
            idAllocator.derive.nodeFromProviderItem({
              driver: KIMI_PROVIDER,
              nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
            }),
          messageId: (nativeItemId) =>
            idAllocator.derive.messageFromProviderItem({
              driver: KIMI_PROVIDER,
              nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
            }),
          ordinalFor: (nativeItemId) => {
            const existing = turn.ordinals.get(nativeItemId);
            if (existing !== undefined) return existing;
            const next = turn.nextOrdinal++;
            turn.ordinals.set(nativeItemId, next);
            return next;
          },
          startedAtFor: (nativeItemId) => {
            const existing = turn.started.get(nativeItemId);
            if (existing !== undefined) return existing;
            turn.started.set(nativeItemId, at);
            return at;
          },
          appends,
          frameFor: (frameId) => frames.get(frameId),
          rememberFrame: (frameId, frame) => {
            frames.set(frameId, frame);
          },
        };
      };

      const settleTurn = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        status: "completed" | "interrupted" | "cancelled",
        failure: ReturnType<typeof makeProviderFailure> | null,
      ) {
        if (active !== turn) return;
        active = undefined;
        const at = yield* DateTime.now;
        // Rows still streaming would be buffered by the orchestrator and lost,
        // so the turn settles them before it reports its own terminal.
        for (const item of streamingItems.drainFor(turn.providerTurn.id)) {
          const settled = settleStreamingTurnItem(
            item,
            status === "completed" ? "completed" : status,
            at,
          );
          const node = settleStreamingTurnItemNode(settled, turn.input.rootNodeId, at);
          if (node !== null) yield* emit({ type: "node.updated", driver: KIMI_PROVIDER, node });
          yield* emit({ type: "turn_item.updated", driver: KIMI_PROVIDER, turnItem: settled });
        }
        const providerTurn: OrchestrationV2ProviderTurn = {
          ...turn.providerTurn,
          status: failure === null ? status : "failed",
          completedAt: at,
        };
        // Every terminal path settles the turn's still-open runtime requests.
        for (const [requestId, entry] of pending) {
          if (entry.request.providerTurnId !== turn.providerTurn.id) continue;
          pending.delete(requestId);
          yield* emit({
            type: "runtime_request.updated",
            driver: KIMI_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest: { ...entry.request, status: "expired", resolvedAt: at },
          });
        }
        yield* emit({
          type: "provider_turn.updated",
          driver: KIMI_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn,
        });
        yield* emit({
          type: "background_work.updated",
          driver: KIMI_PROVIDER,
          providerTurnId: turn.providerTurn.id,
          pending: false,
        });
        yield* emit(
          failure === null
            ? {
                type: "turn.terminal",
                driver: KIMI_PROVIDER,
                providerThreadId: turn.input.providerThread.id,
                providerTurnId: turn.providerTurn.id,
                runOrdinal: turn.input.runOrdinal,
                status,
                failure: null,
                threadDisposition: "reusable",
              }
            : {
                type: "turn.terminal",
                driver: KIMI_PROVIDER,
                providerThreadId: turn.input.providerThread.id,
                providerTurnId: turn.providerTurn.id,
                runOrdinal: turn.input.runOrdinal,
                status: "failed",
                failure,
                failureItemOrdinal: turn.nextOrdinal++,
                threadDisposition: "reusable",
              },
        );
      });

      /** Kimi aborts a prompt over the transcript socket, not over REST. */
      const sendControl = (frame: Record<string, unknown>) =>
        server
          .sendControl(frame)
          .pipe(
            Effect.mapError((cause) => protocolError("Kimi Code rejected a control frame", cause)),
          );

      /** Kimi reports approvals and questions as `interaction.upsert` operations. */
      const handleInteractionOp = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        op: { readonly op: string } & Record<string, unknown>,
      ) {
        const interaction = Option.getOrUndefined(decodeKimiInteraction(op["interaction"]));
        if (interaction === undefined) return;
        const nativeInteractionId = interaction.interactionId;
        const existing = [...pending.values()].find(
          (entry) => entry.nativeInteractionId === nativeInteractionId,
        );

        if (interaction.state !== "pending") {
          if (existing === undefined) return;
          pending.delete(existing.request.id);
          const at = yield* DateTime.now;
          yield* emit({
            type: "runtime_request.updated",
            driver: KIMI_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest: { ...existing.request, status: "resolved", resolvedAt: at },
          });
          return;
        }
        if (existing !== undefined) return;

        const kind = interaction.interactionKind;
        const request = kimiRecord(interaction.request) ?? {};
        const at = yield* DateTime.now;
        const requestId = yield* idAllocator.allocate
          .runtimeRequest({
            driver: KIMI_PROVIDER,
            providerTurnId: turn.providerTurn.id,
            nativeRequestId: nativeInteractionId,
          })
          .pipe(Effect.mapError((cause) => protocolError("Cannot allocate a Kimi request", cause)));
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId: turn.providerTurn.id,
          nativeRequestRef: kimiNativeRef(nativeInteractionId),
          kind: kind === "question" ? "user_input" : "permission",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: input.providerSessionId },
          createdAt: at,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          rootNodeId: turn.input.rootNodeId,
          kind: kind === "question" ? "user_input_request" : "approval_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: kimiNativeRef(nativeInteractionId),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: at,
          completedAt: null,
        };
        const toolName =
          kimiString(request["tool_name"]) ?? kimiString(request["toolName"]) ?? "Kimi Code";
        const action =
          kimiString(request["action"]) ??
          kimiString(request["title"]) ??
          kimiContentText(request["content"]);
        const itemBase = {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: kimiNativeRef(nativeInteractionId),
          parentItemId: null,
          ordinal: turn.nextOrdinal++,
          status: "waiting" as const,
          title: toolName,
          startedAt: at,
          completedAt: null,
          updatedAt: at,
        };
        const item: OrchestrationV2TurnItem =
          kind === "question"
            ? {
                ...itemBase,
                type: "user_input_request",
                requestId,
                questions: [...kimiQuestions(request)],
              }
            : {
                ...itemBase,
                type: "approval_request",
                requestId,
                requestKind: "permission",
                ...(action === undefined ? {} : { prompt: action }),
              };

        pending.set(requestId, {
          request: runtimeRequest,
          node,
          item,
          nativeInteractionId,
          kind,
          sessionId: turn.nativeSessionId,
        });
        yield* emit({ type: "node.updated", driver: KIMI_PROVIDER, node });
        yield* emit({
          type: "runtime_request.updated",
          driver: KIMI_PROVIDER,
          threadId: turn.input.threadId,
          runtimeRequest,
        });
        turn.sawTurnContent = true;
        yield* emit({ type: "turn_item.updated", driver: KIMI_PROVIDER, turnItem: item });
      });

      /** Consumes one transcript frame and projects whatever it carries. */
      const handleFrame = Effect.fnUntraced(function* (frame: KimiSocketFrame) {
        const turn = active;
        if (turn === undefined) {
          framesBeforeTurn.push(frame);
          return;
        }
        if (frame.session_id !== undefined && frame.session_id !== turn.nativeSessionId) return;

        if (frame.type === "transcript.ops") {
          const decoded = Option.getOrUndefined(decodeTranscriptOps(frame.payload));
          if (decoded === undefined) return;
          // Child agents publish their own streams; only the thread's agent is projected.
          if (decoded.agent_id !== undefined && decoded.agent_id !== KIMI_MAIN_AGENT) return;
          const at = yield* DateTime.now;
          const context = projectionContext(turn, at);
          for (const op of decoded.ops) {
            if (op.op === "interaction.upsert") {
              yield* handleInteractionOp(turn, op);
              continue;
            }
            if (op.op === "turn.upsert") {
              const turnRecord = kimiRecord(op["turn"]);
              const item = projectKimiOp(context, op);
              if (item !== undefined) yield* emitItem(turn, item);
              const terminal = kimiTurnStatus(turnRecord?.["state"]);
              if (terminal === "completed") {
                yield* settleTurn(turn, "completed", null);
              } else if (terminal === "failed") {
                yield* settleTurn(
                  turn,
                  "cancelled",
                  makeProviderFailure({
                    message:
                      kimiString(turnRecord?.["error"]) ??
                      "Kimi Code stopped this turn because of an error.",
                    class: "provider_error",
                  }),
                );
              } else if (terminal === "cancelled") {
                yield* settleTurn(turn, "cancelled", null);
              }
              continue;
            }
            const item = projectKimiOp(context, op);
            if (item === undefined) continue;
            yield* emitItem(turn, item);
          }
          return;
        }

        if (frame.type === "usage") {
          const payload = kimiRecord(frame.payload) ?? {};
          const used = kimiInt(payload["context_tokens"]);
          const max = kimiInt(payload["max_context_tokens"]);
          const thread = threads.get(turn.input.threadId);
          if (used === undefined || thread === undefined) return;
          yield* emit({
            type: "provider_thread.updated",
            driver: KIMI_PROVIDER,
            providerThread: {
              ...thread,
              contextUsage: { usedTokens: used, ...(max === undefined ? {} : { maxTokens: max }) },
              updatedAt: yield* DateTime.now,
            },
          });
          return;
        }

        if (frame.type === "agent") {
          const status = kimiString(
            kimiRecord(frame.payload)?.["status"] ??
              (frame as unknown as Record<string, unknown>)["status"],
          );
          // The turn op is authoritative. Kimi reports `idle` between a session's
          // own rows too, so this only settles a turn that already produced
          // content and whose terminal op never arrived.
          if (status === "idle" && active === turn && turn.sawTurnContent) {
            yield* settleTurn(turn, "completed", null);
          }
        }
      });

      /** The transcript subscription follows the session the active turn runs on. */
      const subscription = yield* Ref.make<string | undefined>(undefined);
      const ensureSubscription = Effect.fnUntraced(function* (nativeSessionId: string) {
        const current = yield* Ref.get(subscription);
        if (current === nativeSessionId) return;
        yield* Ref.set(subscription, nativeSessionId);
        yield* Effect.forkIn(
          server
            .streamTranscript({
              sessionId: nativeSessionId,
              agentId: KIMI_MAIN_AGENT,
              grade: "delta",
            })
            .pipe(
              Stream.runForEach(handleFrame),
              Effect.catch((cause: unknown) =>
                Effect.gen(function* () {
                  if (closed) return;
                  yield* Queue.fail(
                    events,
                    new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: KIMI_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      cause,
                    }),
                  );
                }),
              ),
            ),
          scope,
        );
      });

      yield* Scope.addFinalizer(
        scope,
        Effect.gen(function* () {
          closed = true;
          yield* server.close.pipe(Effect.ignore);
          yield* Queue.shutdown(events);
        }).pipe(Effect.ignore),
      );

      const createSession = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        const existing = args.existingProviderThread;
        const nativeSessionId =
          existing?.nativeThreadRef?.nativeId ??
          (yield* server
            .data(
              (value) => Option.getOrUndefined(decodeKimiSessionEnvelope(value)),
              "/api/v1/sessions",
              {
                method: "POST",
                body: {
                  ...(args.title === undefined ? {} : { title: args.title }),
                  metadata: { cwd: args.runtimePolicy.cwd ?? cwd },
                },
              },
            )
            .pipe(
              Effect.mapError((cause) =>
                protocolError("Kimi Code could not create a session", cause),
              ),
              Effect.map((decoded) => decoded.data.id),
            ));

        // The model and permission mode only take effect once the session exists.
        yield* server
          .data(() => true, `/api/v1/sessions/${nativeSessionId}/profile`, {
            method: "POST",
            body: {
              agent_config: kimiAgentConfig(args.modelSelection, args.runtimePolicy),
            },
          })
          .pipe(
            Effect.mapError((cause) =>
              protocolError("Kimi Code could not configure the session", cause),
            ),
          );
        const at = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread =
          existing === undefined
            ? {
                id: idAllocator.derive.providerThread({
                  driver: KIMI_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: nativeSessionId,
                }),
                driver: KIMI_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: kimiNativeRef(nativeSessionId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: at,
                updatedAt: at,
              }
            : {
                ...existing,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: kimiNativeRef(nativeSessionId),
                status: "idle",
                updatedAt: at,
              };
        threads.set(args.threadId, providerThread);
        yield* ensureSubscription(nativeSessionId);
        yield* emit({
          type: "provider_thread.updated",
          driver: KIMI_PROVIDER,
          providerThread,
        });
        return providerThread;
      });

      const startTurn = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
        if (nativeSessionId === null || nativeSessionId === undefined) {
          return yield* protocolError("This Kimi Code thread has no native session");
        }
        yield* ensureSubscription(nativeSessionId);
        const messageText = yield* providerMessageTextWithAttachmentPaths({
          text: args.message.text,
          attachments: args.message.attachments,
          resolveAttachmentPath: providerHost.resolveAttachmentPath,
          resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
        });
        // This provider has no instruction hook, so the mode rides on the prompt when it changes.
        const delegated = delegateModePrompt({
          prompt: messageText,
          enabled: args.runtimePolicy.delegateMode === true,
          delivered: delegateModeDelivered,
        });
        delegateModeDelivered = delegated.delivered;
        const text = delegated.prompt;

        // The turn is registered before the prompt goes out: Kimi's transcript
        // emits the prompt's own rows as soon as it is accepted, and a turn that
        // does not exist yet would drop them. This is also what lets an early
        // Stop find a turn to cancel.
        const at = yield* DateTime.now;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: KIMI_PROVIDER,
            nativeTurnId: `${options.instanceId}:${nativeSessionId}:${args.runId}`,
          }),
          providerThreadId: args.providerThread.id,
          nodeId: args.rootNodeId,
          runAttemptId: args.attemptId,
          nativeTurnRef: kimiNativeRef(args.runId),
          ordinal: args.providerTurnOrdinal,
          status: "running",
          startedAt: at,
          completedAt: null,
        };
        active = {
          input: args,
          providerTurn,
          nativeSessionId,
          nativeTurnId: args.runId,
          ordinals: new Map(),
          started: new Map(),
          nextOrdinal: 0,
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: KIMI_PROVIDER,
          threadId: args.threadId,
          providerTurn,
        });
        yield* emit({
          type: "background_work.updated",
          driver: KIMI_PROVIDER,
          providerTurnId: providerTurn.id,
          pending: true,
        });

        const receipt = yield* server
          .data(
            (value) => Option.getOrUndefined(decodeKimiPromptEnvelope(value)),
            `/api/v1/sessions/${nativeSessionId}/prompts`,
            {
              method: "POST",
              body: { content: kimiPromptContent(text, args.message.attachments) },
            },
          )
          .pipe(Effect.mapError((cause) => protocolError("Kimi Code rejected the prompt", cause)));
        // Kimi's `abort` frame names the prompt it stops, so the turn adopts the
        // id once Kimi reports it.
        active.nativePromptId = receipt.data.prompt_id;

        // Everything Kimi pushed while the session was only subscribed is replayed
        // into the turn that now exists, except a terminal left by an earlier turn:
        // replaying one would settle this turn before it ran. Replaying after the
        // prompt call keeps these rows behind the run the orchestrator is tracking.
        const held = framesBeforeTurn.splice(0, framesBeforeTurn.length);
        for (const frame of held) {
          if (holdsTerminalTurnState(frame)) continue;
          yield* handleFrame(frame);
        }
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: KIMI_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        hasPendingBackgroundWork: Effect.sync(() => active !== undefined),
        ensureThread: (args) =>
          createSession(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: KIMI_PROVIDER,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (args) =>
          createSession({
            threadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
            modelSelection: args.modelSelection ?? input.modelSelection,
            runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
            existingProviderThread: args.providerThread,
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: KIMI_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        startTurn: (args) =>
          startTurn(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: KIMI_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: Effect.fn("KimiAdapter.steerTurn")(
          function* (args) {
            const turn = active;
            if (turn === undefined || turn.providerTurn.id !== args.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver: KIMI_PROVIDER,
                providerThreadId: args.providerThread.id,
                providerTurnId: args.providerTurnId,
              });
            }
            const text = yield* providerMessageTextWithAttachmentPaths({
              text: args.message.text,
              attachments: args.message.attachments,
              resolveAttachmentPath: providerHost.resolveAttachmentPath,
              resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
            });
            const receipt = yield* server
              .data(
                (value) => Option.getOrUndefined(decodeKimiPromptEnvelope(value)),
                `/api/v1/sessions/${turn.nativeSessionId}/prompts`,
                {
                  method: "POST",
                  body: { content: kimiPromptContent(text, args.message.attachments) },
                },
              )
              .pipe(
                Effect.mapError((cause) =>
                  protocolError("Kimi Code rejected the steering message", cause),
                ),
              );
            // Kimi reads a queued prompt into the running turn once it accepts it.
            yield* server
              .data(() => true, `/api/v1/sessions/${turn.nativeSessionId}/prompts:steer`, {
                method: "POST",
                body: { prompt_ids: [receipt.data.prompt_id] },
              })
              .pipe(Effect.mapError((cause) => protocolError("Kimi Code could not steer", cause)));
            yield* emit({
              type: "steer.updated",
              driver: KIMI_PROVIDER,
              threadId: args.threadId,
              runId: args.runId,
              messageId: args.message.messageId,
              status: "completed",
            });
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError((cause) =>
                isSteerDeclined(cause)
                  ? cause
                  : new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: KIMI_PROVIDER,
                      providerThreadId: args.providerThread.id,
                      providerTurnId: args.providerTurnId,
                      cause,
                    }),
              ),
            ),
        ),
        interruptTurn: Effect.fn("KimiAdapter.interruptTurn")(
          function* (args) {
            const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
            if (nativeSessionId === null || nativeSessionId === undefined) {
              return yield* protocolError("This Kimi Code thread has no native session");
            }
            const turn = active;
            // Kimi's `abort` frame names the prompt it stops, so a turn that never
            // started has nothing to abort.
            if (turn === undefined || turn.providerTurn.id !== args.providerTurnId) return;
            // Without Kimi's prompt id there is nothing it can abort.
            if (turn.nativePromptId === undefined) return;
            yield* sendControl({
              type: "abort",
              id: `t3-abort-${turn.nativePromptId}`,
              payload: { session_id: turn.nativeSessionId, prompt_id: turn.nativePromptId },
            });
            yield* settleTurn(turn, "interrupted", null);
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: KIMI_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("KimiAdapter.respondToRuntimeRequest")(
          function* (args) {
            const entry = pending.get(args.requestId);
            if (entry === undefined) {
              return yield* protocolError("This Kimi Code request is no longer pending");
            }
            const body =
              entry.kind === "approval"
                ? {
                    kind: "approval",
                    decision: kimiApprovalDecision(args.decision),
                    ...(args.feedback === undefined ? {} : { feedback: args.feedback }),
                  }
                : { kind: "question", answers: args.answers ?? {} };
            yield* server
              .data(
                () => true,
                `/api/v1/sessions/${entry.sessionId}/interactions/${entry.nativeInteractionId}`,
                { method: "POST", body },
              )
              .pipe(
                Effect.mapError((cause) => protocolError("Kimi Code rejected the answer", cause)),
              );
            pending.delete(args.requestId);
            const at = yield* DateTime.now;
            const threadId =
              [...threads.entries()].find(([, thread]) =>
                [...pending.values()].some(
                  (value) => value.sessionId === thread.nativeThreadRef?.nativeId,
                ),
              )?.[0] ?? input.threadId;
            yield* emit({
              type: "runtime_request.updated",
              driver: KIMI_PROVIDER,
              threadId,
              runtimeRequest: {
                ...entry.request,
                status: "resolved",
                resolvedAt: at,
                ...(args.decision === undefined ? {} : { decision: args.decision }),
                ...(args.feedback === undefined ? {} : { feedback: args.feedback }),
                ...(args.answers === undefined ? {} : { answers: args.answers }),
              },
            });
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: KIMI_PROVIDER,
                    requestId: args.requestId,
                    cause,
                  }),
              ),
            ),
        ),
        // oxlint-disable-next-line t3code/prefer-effect-fn -- inline runtime field, not a reusable function
        readThreadSnapshot: (args) =>
          Effect.gen(function* () {
            const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
            if (nativeSessionId === null || nativeSessionId === undefined) {
              return yield* protocolError("This Kimi Code thread has no native session");
            }
            const transcript = yield* server
              .data(
                (value) => value,
                `/api/v1/sessions/${nativeSessionId}/transcript?agent_id=${KIMI_MAIN_AGENT}`,
              )
              .pipe(
                Effect.mapError((cause) =>
                  protocolError("Kimi Code could not read the transcript", cause),
                ),
              );
            return {
              providerThread: args.providerThread,
              messages: [],
              runtimeRequests: [...pending.values()].map((entry) => entry.request),
              providerPayload: transcript,
            };
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: KIMI_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        rollbackThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: KIMI_PROVIDER,
              providerThreadId: args.providerThread.id,
              checkpointId: args.target.checkpointId,
              cause: "Kimi Code conversation rollback is not wired in T3 Code yet.",
            }),
          ),
        forkThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: KIMI_PROVIDER,
              providerThreadId: args.sourceProviderThread.id,
              cause: "Kimi Code native forks are not wired in T3 Code yet.",
            }),
          ),
      };

      return runtime;
    }),
  });
});

export const makeKimiAdapterV2Driver = (): ProviderAdapterDriver<
  KimiSettings,
  KimiAdapterV2DriverEnv
> => ({
  driverKind: KIMI_PROVIDER,
  configSchema: KimiSettings,
  defaultConfig: () => decodeKimiSettings({}),
  create: Effect.fn("KimiAdapterV2Driver.create")(function* (
    input: ProviderAdapterDriverCreateInput<KimiSettings>,
  ) {
    const processEnv = yield* mergeProviderInstanceEnvironment(input.environment);
    return yield* makeKimiAdapterV2({
      instanceId: input.instanceId,
      settings: { ...input.config, enabled: input.enabled },
      environment: processEnv,
    });
  }),
});
