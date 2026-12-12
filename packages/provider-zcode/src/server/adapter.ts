// ZCode orchestration adapter. It drives `zcode app-server`, the same bundle
// ZCode Desktop runs against ~/.zcode, so both surfaces share their sessions.
import { delegateModePrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import {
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
} from "@t3tools/contracts";

import type {
  ProviderAdapterDriver,
  ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  makeStreamingTurnItems,
  settleStreamingTurnItem,
  settleStreamingTurnItemNode,
} from "@t3tools/provider-core/server/streamingTurnItems";

import {
  zcodeDataBaseDir,
  ZCodeSettings,
  ZCODE_DEFAULT_PROVIDER_ID,
  ZCODE_DEFAULT_REASONING_LEVEL,
} from "../settings.ts";
import {
  makeZCodeConnection,
  type ZCodeClientResponder,
  type ZCodeConnection,
} from "./connection.ts";
import type { StdioJsonRpcRequestResult } from "@t3tools/provider-core/server/stdioJsonRpc";
import {
  asInt,
  asRecord,
  asString,
  projectZCodeEvent,
  ZCODE_PROVIDER,
  zcodeNativeRef,
  zcodeTurnStatus,
  type ZCodeProjectionContext,
} from "./projection.ts";
import {
  decodeZCodeCreateResult,
  decodeZCodeReadResult,
  type ZCodePermissionRequest,
  type ZCodeSessionEvent,
  type ZCodeRuntimePreferences,
  type ZCodeUserInputRequest,
} from "./protocol.ts";

/**
 * ZCode enforces its own permission modes and streams a durable event log, so T3
 * declares what the protocol does rather than what ACP would allow.
 */
export const ZCodeProviderCapabilitiesV2 = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: true,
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
    supportsActiveSteering: false,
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
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: false,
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
    // ZCode rewinds to its own checkpoints, which T3 cannot address from a T3 checkpoint yet.
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "weak",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;

const decodeZCodeSettings = Schema.decodeSync(ZCodeSettings);

/** ZCode's permission modes; only the ones it enforces are ever sent. */
const zcodePermissionMode = (
  runtimeMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"],
): "build" | "edit" | "plan" | "yolo" | "guarded" => {
  switch (runtimeMode) {
    case "full-access":
      return "yolo";
    case "auto":
      return "guarded";
    case "auto-accept-edits":
      return "edit";
    default:
      return "build";
  }
};

const zcodeApprovalDecision = (
  decision: ProviderApprovalDecision | undefined,
): "allow" | "deny" | "cancel" => {
  switch (decision) {
    case "decline":
      return "deny";
    case "cancel":
      return "cancel";
    default:
      return "allow";
  }
};

const zcodeQuestions = (
  request: ZCodeUserInputRequest,
): ReadonlyArray<OrchestrationV2UserInputQuestion> => {
  const options = (request.options ?? []).flatMap((entry) => {
    const option = asRecord(entry);
    const label = asString(option?.["label"]) ?? asString(option?.["title"]) ?? asString(entry);
    if (label === undefined) return [];
    return [{ label, description: asString(option?.["description"]) ?? label }];
  });
  return [
    {
      id: request.requestId ?? "q0",
      header: request.header ?? "ZCode",
      question: request.question ?? "ZCode needs an answer.",
      options,
      ...(request.multiSelect === true ? { multiSelect: true } : {}),
      ...(request.allowCustomAnswer === true || options.length === 0
        ? { allowCustomAnswer: true }
        : {}),
    },
  ];
};

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  nextOrdinal: number;
}

interface PendingInteraction {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly item: OrchestrationV2TurnItem;
  readonly nativeRequestId: string;
  readonly kind: "approval" | "question";
  /** Resolves the client-bound request ZCode is still waiting on. */
  readonly respond: (result: { readonly type: "result"; readonly result: unknown }) => void;
}

export interface ZCodeAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: ZCodeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly makeConnection?: typeof makeZCodeConnection;
}

export type ZCodeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost;

export const makeZCodeAdapterV2 = Effect.fn("makeZCodeAdapterV2")(function* (
  options: ZCodeAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: ZCODE_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });

  const launchConnection = (
    input: Parameters<typeof makeZCodeConnection>[0],
  ): Effect.Effect<ZCodeConnection, import("./connection.ts").ZCodeConnectionError, Scope.Scope> =>
    (options.makeConnection ?? makeZCodeConnection)(input).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: ZCODE_PROVIDER,
    getCapabilities: Effect.fn("ZCodeAdapter.getCapabilities")(function () {
      return Effect.succeed(ZCodeProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("ZCodeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("ZCodeAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ): Effect.fn.Return<
      ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ProviderAdapter.ProviderAdapterV2Error,
      Scope.Scope
    > {
      if (!options.settings.enabled) return yield* protocolError("ZCode is disabled");
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const now = yield* DateTime.now;

      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const commands = yield* Semaphore.make(1);
      const pending = new Map<RuntimeRequestId, PendingInteraction>();
      const threads = new Map<ThreadId, OrchestrationV2ProviderThread>();
      let active: ActiveTurn | undefined;
      let delegateModeDelivered = false;

      const streamingItems = makeStreamingTurnItems();
      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) => {
        if (event.type === "turn_item.updated") streamingItems.remember(event.turnItem);
        return Queue.offer(events, event).pipe(Effect.asVoid);
      };

      /** Runtime preferences ZCode asks for before it materializes a session. */
      const runtimePreferences = (): ZCodeRuntimePreferences => ({
        nativeSearchEnhancementsEnabled: true,
        toolSearchMode: "off",
        totalTokensReminderEnabled: false,
        // T3 keeps its own background-work accounting, so ZCode must not add its own.
        agentAlwaysBackgroundEnabled: false,
        memoryEnabled: false,
        // T3 shows every question; ZCode must not answer one on its own.
        askUserQuestionAutoResolutionEnabled: false,
      });

      /**
       * ZCode's client-bound requests. A permission request stays unanswered
       * until T3 responds, so the request becomes a runtime request row.
       */
      const responder: ZCodeClientResponder = {
        runtimePreferences: () => Effect.succeed({ ...runtimePreferences() }),
        permission: Effect.fn("ZCodeAdapter.permission")(function* (
          request: ZCodePermissionRequest,
        ) {
          const turn = active;
          const nativeRequestId = request.requestId ?? `permission-${pending.size}`;
          if (turn === undefined) {
            // Without a live turn there is nothing to attach the request to.
            return { type: "result" as const, result: { decision: "deny" } };
          }
          const existing = [...pending.values()].find(
            (entry) => entry.nativeRequestId === nativeRequestId,
          );
          if (existing !== undefined)
            return { type: "result" as const, result: { decision: "allow" } };

          const at = yield* DateTime.now;
          // The responder cannot fail: an allocation failure denies the request.
          const requestId = yield* idAllocator.allocate
            .runtimeRequest({
              driver: ZCODE_PROVIDER,
              providerTurnId: turn.providerTurn.id,
              nativeRequestId,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (requestId === undefined) {
            return { type: "result" as const, result: { decision: "deny" } };
          }
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurn.id,
            nativeRequestRef: zcodeNativeRef(nativeRequestId),
            kind: request.command === undefined ? "permission" : "command",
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
            kind: "approval_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: zcodeNativeRef(nativeRequestId),
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: at,
            completedAt: null,
          };
          const toolName = request.toolName ?? "ZCode";
          const item: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: zcodeNativeRef(nativeRequestId),
            parentItemId: null,
            ordinal: turn.nextOrdinal++,
            status: "waiting",
            title: toolName,
            startedAt: at,
            completedAt: null,
            updatedAt: at,
            type: "approval_request",
            requestId,
            requestKind: request.command === undefined ? "permission" : "command",
            ...((request.command ?? request.detail) === undefined
              ? {}
              : { prompt: request.command ?? request.detail }),
            ...(request.risk === undefined ? {} : { reason: request.risk }),
          };

          // The answer waits for T3, so the responder parks on this deferred.
          const answer = yield* Deferred.make<StdioJsonRpcRequestResult>();
          const answerContext = yield* Effect.context<never>();
          pending.set(requestId, {
            request: runtimeRequest,
            node,
            item,
            nativeRequestId,
            kind: "approval",
            respond: (result) => {
              void Effect.runPromiseWith(answerContext)(
                Deferred.succeed(answer, result).pipe(Effect.ignore),
              );
            },
          });
          yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
          yield* emit({
            type: "runtime_request.updated",
            driver: ZCODE_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest,
          });
          yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem: item });
          return yield* Deferred.await(answer);
        }),
        userInput: Effect.fn("ZCodeAdapter.userInput")(function* (request: ZCodeUserInputRequest) {
          const turn = active;
          const nativeRequestId = request.requestId ?? `question-${pending.size}`;
          if (turn === undefined) {
            return { type: "result" as const, result: { answers: {} } };
          }
          const at = yield* DateTime.now;
          // The responder cannot fail: an allocation failure denies the request.
          const requestId = yield* idAllocator.allocate
            .runtimeRequest({
              driver: ZCODE_PROVIDER,
              providerTurnId: turn.providerTurn.id,
              nativeRequestId,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (requestId === undefined) {
            return { type: "result" as const, result: { decision: "deny" } };
          }
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurn.id,
            nativeRequestRef: zcodeNativeRef(nativeRequestId),
            kind: "user_input",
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
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: zcodeNativeRef(nativeRequestId),
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: at,
            completedAt: null,
          };
          const item: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: zcodeNativeRef(nativeRequestId),
            parentItemId: null,
            ordinal: turn.nextOrdinal++,
            status: "waiting",
            title: request.header ?? "ZCode",
            startedAt: at,
            completedAt: null,
            updatedAt: at,
            type: "user_input_request",
            requestId,
            questions: [...zcodeQuestions(request)],
          };
          const answer = yield* Deferred.make<StdioJsonRpcRequestResult>();
          const answerContext = yield* Effect.context<never>();
          pending.set(requestId, {
            request: runtimeRequest,
            node,
            item,
            nativeRequestId,
            kind: "question",
            respond: (result) => {
              void Effect.runPromiseWith(answerContext)(
                Deferred.succeed(answer, result).pipe(Effect.ignore),
              );
            },
          });
          yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
          yield* emit({
            type: "runtime_request.updated",
            driver: ZCODE_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest,
          });
          yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem: item });
          return yield* Deferred.await(answer);
        }),
      };

      const connection = yield* launchConnection({
        binaryPath: options.settings.binaryPath,
        cwd,
        environment: options.environment,
        responder,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: ZCODE_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );

      const session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: ZCODE_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "starting",
        cwd,
        model: input.modelSelection.model,
        capabilities: ZCodeProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };

      // ZCode reports its real startup state, which is the only honest phase source.
      yield* Effect.forkIn(
        connection.lifecycle.pipe(
          Stream.runForEach((notification) =>
            Effect.gen(function* () {
              const at = yield* DateTime.now;
              if (notification.state === "faulted" && active !== undefined) {
                yield* settleTurn(
                  active,
                  "cancelled",
                  makeProviderFailure({
                    message:
                      notification.lastError?.message ?? "The ZCode runtime failed to start.",
                    class: "provider_error",
                  }),
                );
              }
              yield* emit({
                type: "provider_session.updated",
                driver: ZCODE_PROVIDER,
                providerSession: {
                  ...session,
                  status:
                    notification.state === "ready"
                      ? "ready"
                      : notification.state === "faulted"
                        ? "error"
                        : notification.state === "stopping"
                          ? "stopped"
                          : "starting",
                  updatedAt: at,
                  lastError: notification.lastError?.message ?? null,
                },
              });
            }),
          ),
          Effect.ignore,
        ),
        scope,
      );

      const projectionContext = (turn: ActiveTurn, at: DateTime.Utc): ZCodeProjectionContext => ({
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        providerThreadId: turn.input.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        now: at,
        turnItemId: (nativeItemId) =>
          idAllocator.derive.turnItemFromProviderItem({
            driver: ZCODE_PROVIDER,
            nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
          }),
        nodeId: (nativeItemId) =>
          idAllocator.derive.nodeFromProviderItem({
            driver: ZCODE_PROVIDER,
            nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
          }),
        messageId: (nativeItemId) =>
          idAllocator.derive.messageFromProviderItem({
            driver: ZCODE_PROVIDER,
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
      });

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
          if (node !== null) yield* emit({ type: "node.updated", driver: ZCODE_PROVIDER, node });
          yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem: settled });
        }
        yield* emit({
          type: "provider_turn.updated",
          driver: ZCODE_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: {
            ...turn.providerTurn,
            status: failure === null ? status : "failed",
            completedAt: at,
          },
        });
        // Every terminal path settles the turn's still-open runtime requests.
        for (const [requestId, entry] of pending) {
          if (entry.request.providerTurnId !== turn.providerTurn.id) continue;
          pending.delete(requestId);
          entry.respond({
            type: "result",
            result: entry.kind === "approval" ? { decision: "cancel" } : { answers: {} },
          });
          yield* emit({
            type: "runtime_request.updated",
            driver: ZCODE_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest: { ...entry.request, status: "expired", resolvedAt: at },
          });
        }
        yield* emit({
          type: "background_work.updated",
          driver: ZCODE_PROVIDER,
          providerTurnId: turn.providerTurn.id,
          pending: false,
        });
        yield* emit(
          failure === null
            ? {
                type: "turn.terminal",
                driver: ZCODE_PROVIDER,
                providerThreadId: turn.input.providerThread.id,
                providerTurnId: turn.providerTurn.id,
                runOrdinal: turn.input.runOrdinal,
                status,
                failure: null,
                threadDisposition: "reusable",
              }
            : {
                type: "turn.terminal",
                driver: ZCODE_PROVIDER,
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

      /**
       * ZCode reports the turn's terminal over `v4/telemetry/event`, whose params
       * carry `kind: "turn.terminal"` and the session id, not over `session/event`.
       */
      const handleTelemetryEvent = Effect.fnUntraced(function* (params: unknown) {
        const turn = active;
        if (turn === undefined) return;
        const record = asRecord(params);
        if (record === undefined) return;
        if (asString(record["kind"]) !== "turn.terminal") return;
        const sessionId = asString(record["sessionId"]);
        if (sessionId !== undefined && sessionId !== turn.nativeSessionId) return;
        const status = zcodeTurnStatus(record["status"]);
        if (status === "completed") {
          yield* settleTurn(turn, "completed", null);
        } else if (status === "interrupted") {
          yield* settleTurn(turn, "interrupted", null);
        } else if (status === "failed") {
          yield* settleTurn(
            turn,
            "cancelled",
            makeProviderFailure({
              message:
                asString(record["errorMessage"]) ?? "ZCode stopped this turn because of an error.",
              code: asString(record["errorCode"]),
              class: "provider_error",
              retryable: record["errorRetryable"] === true ? true : null,
            }),
          );
        }
      });

      /**
       * ZCode asks for permission through `interaction/requestPermission`, which
       * the responder holds open until T3 answers, and streams content here.
       */
      const handleSessionEvent = Effect.fnUntraced(function* (event: ZCodeSessionEvent) {
        const turn = active;
        if (turn === undefined) return;
        if (event.sessionId !== undefined && event.sessionId !== turn.nativeSessionId) return;
        const at = yield* DateTime.now;
        const item = projectZCodeEvent(projectionContext(turn, at), event);
        if (item !== undefined) {
          yield* emit({ type: "turn_item.updated", driver: ZCODE_PROVIDER, turnItem: item });
        }
        const payload = asRecord(event.payload);
        if (payload === undefined) return;
        if (asString(payload["kind"]) !== "turn.terminal") return;
        const status = zcodeTurnStatus(payload["status"]);
        if (status === "completed") {
          yield* settleTurn(turn, "completed", null);
        } else if (status === "interrupted") {
          yield* settleTurn(turn, "interrupted", null);
        } else if (status === "failed") {
          yield* settleTurn(
            turn,
            "cancelled",
            makeProviderFailure({
              message:
                asString(payload["errorMessage"]) ?? "ZCode stopped this turn because of an error.",
              code: asString(payload["errorCode"]),
              class: "provider_error",
              retryable: payload["errorRetryable"] === true ? true : null,
            }),
          );
        }
      });

      yield* Effect.forkIn(
        connection.sessionEvents.pipe(
          Stream.runForEach(handleSessionEvent),
          // The projection stream itself cannot fail; a dead process ends it.
          Effect.ignore,
        ),
        scope,
      );

      yield* Effect.forkIn(
        connection.notifications.pipe(
          Stream.runForEach((notification) =>
            notification.method === "v4/telemetry/event"
              ? handleTelemetryEvent(notification.params)
              : Effect.void,
          ),
          Effect.ignore,
        ),
        scope,
      );

      yield* Scope.addFinalizer(
        scope,
        Effect.gen(function* () {
          yield* connection.close.pipe(Effect.ignore);
          yield* Queue.shutdown(events);
        }).pipe(Effect.ignore),
      );

      const createSession = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        const workspace = {
          workspaceKey: args.runtimePolicy.cwd ?? cwd,
          workspacePath: args.runtimePolicy.cwd ?? cwd,
        };
        const existing = args.existingProviderThread;
        const result = yield* connection
          .request(
            existing?.nativeThreadRef?.nativeId === null ||
              existing?.nativeThreadRef?.nativeId === undefined
              ? "session/create"
              : "session/resume",
            existing?.nativeThreadRef?.nativeId === null ||
              existing?.nativeThreadRef?.nativeId === undefined
              ? {
                  workspace,
                  // ZCode's `session/create` schema is strict: it accepts only
                  // `workspace` and `mode`, and rejects every other key.
                  mode: zcodePermissionMode(args.runtimePolicy.runtimeMode),
                }
              : {
                  sessionId: existing.nativeThreadRef.nativeId,
                  workspace,
                },
          )
          .pipe(
            Effect.mapError((cause) =>
              protocolError(`ZCode could not open a session: ${cause.detail}`, cause),
            ),
          );
        const decoded = Option.getOrUndefined(decodeZCodeCreateResult(result));
        if (decoded === undefined) {
          return yield* protocolError("ZCode returned an unreadable session", result);
        }
        const nativeSessionId = decoded.session.sessionId;
        // ZCode only emits `session/event` frames to a subscribed client, and
        // `desktop-continuous` is the delivery kind that streams them as they happen.
        yield* connection
          .request("session/subscribe", {
            sessionId: nativeSessionId,
            deliveryKind: "desktop-continuous",
          })
          .pipe(
            Effect.mapError((cause) =>
              protocolError("ZCode could not subscribe to the session", cause),
            ),
          );
        const at = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread =
          existing === undefined
            ? {
                id: idAllocator.derive.providerThread({
                  driver: ZCODE_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: nativeSessionId,
                }),
                driver: ZCODE_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: zcodeNativeRef(nativeSessionId),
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
                nativeThreadRef: zcodeNativeRef(nativeSessionId),
                status: "idle",
                updatedAt: at,
              };
        threads.set(args.threadId, providerThread);

        const contextUsed = asInt(decoded.projection?.contextUsed);
        const contextWindow = asInt(decoded.projection?.contextWindow);
        const withUsage: OrchestrationV2ProviderThread =
          contextUsed === undefined
            ? providerThread
            : {
                ...providerThread,
                contextUsage: {
                  usedTokens: contextUsed,
                  ...(contextWindow === undefined ? {} : { maxTokens: contextWindow }),
                },
              };
        yield* emit({
          type: "provider_thread.updated",
          driver: ZCODE_PROVIDER,
          providerThread: withUsage,
        });
        return withUsage;
      });

      const startTurn = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
        if (nativeSessionId === null || nativeSessionId === undefined) {
          return yield* protocolError("This ZCode thread has no native session");
        }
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
        const at = yield* DateTime.now;
        const nativeTurnId = `${args.runId}`;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: ZCODE_PROVIDER,
            nativeTurnId: `${options.instanceId}:${nativeSessionId}:${nativeTurnId}`,
          }),
          providerThreadId: args.providerThread.id,
          nodeId: args.rootNodeId,
          runAttemptId: args.attemptId,
          nativeTurnRef: zcodeNativeRef(nativeTurnId),
          ordinal: args.providerTurnOrdinal,
          status: "running",
          startedAt: at,
          completedAt: null,
        };
        active = {
          input: args,
          providerTurn,
          nativeSessionId,
          nativeTurnId,
          ordinals: new Map(),
          started: new Map(),
          nextOrdinal: 0,
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: ZCODE_PROVIDER,
          threadId: args.threadId,
          providerTurn,
        });
        yield* emit({
          type: "background_work.updated",
          driver: ZCODE_PROVIDER,
          providerTurnId: providerTurn.id,
          pending: true,
        });
        // ZCode's `session/create` schema is strict and takes no model, so the
        // selection has to be applied per session. Without this the app-server
        // rejects the first prompt with "Select a model before continuing".
        if (args.modelSelection.model.length > 0) {
          const providerId =
            options.settings.providerId.length > 0
              ? options.settings.providerId
              : ZCODE_DEFAULT_PROVIDER_ID;
          yield* connection
            .request("session/setModel", {
              sessionId: nativeSessionId,
              // The schema takes a `model` object with both fields required.
              model: {
                providerId,
                modelId: args.modelSelection.model,
                // ZCode rejects a selection whose model declares reasoning
                // levels without naming one; it has no default to fall back to.
                options: { reasoningLevel: ZCODE_DEFAULT_REASONING_LEVEL },
              },
            })
            .pipe(Effect.mapError((cause) => protocolError("ZCode rejected the model", cause)));
        }
        // The prompt goes after the turn is registered, so its events cannot precede it.
        yield* connection
          .request("session/send", {
            sessionId: nativeSessionId,
            content: text,
            ...(args.message.attachments.length === 0
              ? {}
              : {
                  attachments: args.message.attachments.map((attachment) => ({
                    path: providerHost.resolveAttachmentPath(attachment),
                    ...(attachment.mimeType === undefined ? {} : { mimeType: attachment.mimeType }),
                  })),
                }),
          })
          .pipe(Effect.mapError((cause) => protocolError("ZCode rejected the prompt", cause)));
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: ZCODE_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        events: Stream.fromQueue(events),
        hasPendingBackgroundWork: Effect.sync(() => active !== undefined),
        ensureThread: (args) =>
          createSession(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: ZCODE_PROVIDER,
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
                  driver: ZCODE_PROVIDER,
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
                  driver: ZCODE_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: Effect.fn("ZCodeAdapter.steerTurn")(function* (args) {
          // ZCode queues a message but does not inject it into the running turn.
          return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
            driver: ZCODE_PROVIDER,
            providerThreadId: args.providerThread.id,
          });
        }),
        interruptTurn: Effect.fn("ZCodeAdapter.interruptTurn")(
          function* (args) {
            const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
            if (nativeSessionId === null || nativeSessionId === undefined) {
              return yield* protocolError("This ZCode thread has no native session");
            }
            yield* connection
              .request("session/stop", { sessionId: nativeSessionId })
              .pipe(Effect.mapError((cause) => protocolError("ZCode could not stop", cause)));
            const turn = active;
            if (turn !== undefined && turn.providerTurn.id === args.providerTurnId) {
              yield* settleTurn(turn, "interrupted", null);
            }
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: ZCODE_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("ZCodeAdapter.respondToRuntimeRequest")(
          function* (args) {
            const entry = pending.get(args.requestId);
            if (entry === undefined) {
              return yield* protocolError("This ZCode request is no longer pending");
            }
            const result =
              entry.kind === "approval"
                ? { decision: zcodeApprovalDecision(args.decision) }
                : { answers: args.answers ?? {} };
            entry.respond({ type: "result", result });
            pending.delete(args.requestId);
            const at = yield* DateTime.now;
            const threadId = active?.input.threadId ?? input.threadId;
            yield* emit({
              type: "runtime_request.updated",
              driver: ZCODE_PROVIDER,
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
                    driver: ZCODE_PROVIDER,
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
              return yield* protocolError("This ZCode thread has no native session");
            }
            const result = yield* connection
              .request("session/read", { sessionId: nativeSessionId })
              .pipe(
                Effect.mapError((cause) =>
                  protocolError("ZCode could not read the session", cause),
                ),
              );
            const decoded = Option.getOrUndefined(decodeZCodeReadResult(result));
            return {
              providerThread: args.providerThread,
              messages: [],
              runtimeRequests: [...pending.values()].map((entry) => entry.request),
              providerPayload: decoded ?? result,
            };
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: ZCODE_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        rollbackThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: ZCODE_PROVIDER,
              providerThreadId: args.providerThread.id,
              checkpointId: args.target.checkpointId,
              cause: "ZCode conversation rollback is not wired in T3 Code yet.",
            }),
          ),
        // oxlint-disable-next-line t3code/prefer-effect-fn -- inline runtime field, not a reusable function
        forkThread: (args) =>
          Effect.gen(function* () {
            const nativeSessionId = args.sourceProviderThread.nativeThreadRef?.nativeId;
            if (nativeSessionId === null || nativeSessionId === undefined) {
              return yield* protocolError("This ZCode thread has no native session");
            }
            const result = yield* connection
              .request("session/fork", { sessionId: nativeSessionId })
              .pipe(Effect.mapError((cause) => protocolError("ZCode could not fork", cause)));
            const decoded = Option.getOrUndefined(decodeZCodeCreateResult(result));
            const forkedSessionId =
              decoded?.session.sessionId ?? asString(asRecord(result)?.["sessionId"]) ?? undefined;
            if (forkedSessionId === undefined) {
              return yield* protocolError("ZCode returned an unreadable fork", result);
            }
            const at = yield* DateTime.now;
            const providerThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({
                driver: ZCODE_PROVIDER,
                providerInstanceId: options.instanceId,
                nativeThreadId: forkedSessionId,
              }),
              driver: ZCODE_PROVIDER,
              providerInstanceId: options.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: args.targetThreadId,
              ownerNodeId: args.ownerNodeId ?? null,
              nativeThreadRef: zcodeNativeRef(forkedSessionId),
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: {
                providerThreadId: args.sourceProviderThread.id,
                ...(args.providerTurnId === undefined
                  ? {}
                  : { providerTurnId: args.providerTurnId }),
              },
              createdAt: at,
              updatedAt: at,
            };
            threads.set(args.targetThreadId, providerThread);
            return providerThread;
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver: ZCODE_PROVIDER,
                  providerThreadId: args.sourceProviderThread.id,
                  cause,
                }),
            ),
          ),
      };

      return runtime;
    }),
  });
});

export const makeZCodeAdapterV2Driver = (): ProviderAdapterDriver<
  ZCodeSettings,
  ZCodeAdapterV2DriverEnv
> => ({
  driverKind: ZCODE_PROVIDER,
  configSchema: ZCodeSettings,
  defaultConfig: () => decodeZCodeSettings({}),
  create: Effect.fn("ZCodeAdapterV2Driver.create")(function* (
    input: ProviderAdapterDriverCreateInput<ZCodeSettings>,
  ) {
    const processEnv = yield* mergeProviderInstanceEnvironment(input.environment);
    // The data directory is an environment concern the CLI reads, not a launch arg.
    const dataBaseDir = zcodeDataBaseDir(input.config.homePath);
    return yield* makeZCodeAdapterV2({
      instanceId: input.instanceId,
      settings: { ...input.config, enabled: input.enabled },
      environment:
        dataBaseDir.length === 0 ? processEnv : { ...processEnv, ZCODE_DATA_BASE_DIR: dataBaseDir },
    });
  }),
});
