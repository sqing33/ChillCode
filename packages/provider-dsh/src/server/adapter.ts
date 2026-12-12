// DSH orchestration adapter. It drives the `dsh-mobile-plugin` headless host,
// which composes the same dsh-base + dsh-web-app bundles DeepSeek Harness runs,
// so a session here is the session the desktop app shows.
import { delegateModePrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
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

import { DshSettings } from "../settings.ts";

/**
 * The host plugin shipped with this driver, which DSH mounts into the profile
 * by absolute path. Resolved from this module so it works from any cwd.
 */
const T3_PLUGIN_ENTRY = new URL("../../plugin/lib/index.js", import.meta.url).pathname;

import { makeDshHost, type DshHost } from "./host.ts";
import { makeDshNativeHost } from "./nativeHost.ts";
import {
  dshNativeTurnFailure,
  dshNativeTurnStatus,
  projectDshSessionEvent,
  type DshNativeProjectionContext,
} from "./nativeProjection.ts";
import {
  asRecord,
  asString,
  DSH_PROVIDER,
  dshNativeRef,
  dshTurnStatus,
  projectDshFrame,
  type DshProjectionContext,
} from "./projection.ts";
import {
  decodeDshApprovalFrame,
  decodeDshCreateSession,
  decodeDshInbox,
  decodeDshMessages,
  decodeDshQuestionFrame,
  DSH_REQUEST_FRAMES,
  DSH_RESOLVED_FRAMES,
  type DshApprovalFrame,
  type DshQuestionFrame,
  type DshStreamFrame,
} from "./protocol.ts";

/**
 * The mobile API enforces DSH's own permission presets and exposes approvals,
 * queueing, forks and subagents, so T3 declares what the surface can do.
 */
export const DshProviderCapabilitiesV2 = {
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
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: true,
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
    // DSH's rewind plugin owns conversation rollback; T3 cannot address it from a checkpoint.
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "weak",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;

const decodeDshSettings = Schema.decodeSync(DshSettings);

/** DSH's permission presets, as `--permission-mode` names them. */
const dshPermissionPreset = (
  runtimeMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"],
): string => {
  switch (runtimeMode) {
    case "full-access":
      return "danger-full-access";
    case "auto":
      return "auto";
    case "auto-accept-edits":
      return "workspace-write";
    default:
      return "read-only";
  }
};

const dshApprovalDecision = (
  decision: ProviderApprovalDecision | undefined,
): "approve" | "deny" | "cancel" => {
  switch (decision) {
    case "decline":
      return "deny";
    case "cancel":
      return "cancel";
    default:
      return "approve";
  }
};

const dshQuestions = (
  request: DshQuestionFrame,
): ReadonlyArray<OrchestrationV2UserInputQuestion> => {
  const options = (request.options ?? []).flatMap((entry: unknown) => {
    const option = asRecord(entry);
    const label = asString(option?.["label"]) ?? asString(option?.["title"]) ?? asString(entry);
    if (label === undefined) return [];
    return [{ label, description: asString(option?.["description"]) ?? label }];
  });
  return [
    {
      id: request.requestId ?? String(request.rpcId ?? "q0"),
      header: request.header ?? "DSH",
      question: request.question ?? "DSH needs an answer.",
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
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  nextOrdinal: number;
}

interface PendingInteraction {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly item: OrchestrationV2TurnItem;
  readonly nativeRequestId: string;
  /** The plugin's correlation id, which the answer must quote. */
  readonly rpcId: string | number | undefined;
  readonly kind: "approval" | "question";
}

export interface DshAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: DshSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly makeHost?: typeof makeDshHost;
}

export type DshAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | HttpClient.HttpClient
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost;

export const makeDshAdapterV2 = Effect.fn("makeDshAdapterV2")(function* (
  options: DshAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: DSH_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });

  const launchHost = (
    input: Parameters<typeof makeDshHost>[0],
  ): Effect.Effect<DshHost, import("./host.ts").DshHostError, Scope.Scope> =>
    (options.makeHost ?? makeDshHost)(input).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const launchNativeHost = (
    input: Parameters<typeof makeDshNativeHost>[0],
  ): Effect.Effect<DshHost, import("./host.ts").DshHostError, Scope.Scope> =>
    makeDshNativeHost(input).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: DSH_PROVIDER,
    getCapabilities: Effect.fn("DshAdapter.getCapabilities")(function () {
      return Effect.succeed(DshProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("DshAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("DshAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ): Effect.fn.Return<
      ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ProviderAdapter.ProviderAdapterV2Error,
      Scope.Scope
    > {
      if (!options.settings.enabled) return yield* protocolError("DSH is disabled");
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const now = yield* DateTime.now;

      const host = yield* (
        options.settings.nativeHost
          ? launchNativeHost({
              binaryPath: options.settings.binaryPath,
              pluginEntry: T3_PLUGIN_ENTRY,
              cwd,
              environment: options.environment,
              port: options.settings.hostPort,
            })
          : launchHost({
              binaryPath: options.settings.mobileHostBinaryPath,
              cwd,
              environment: options.environment,
              deviceCredential: options.settings.deviceCredential,
              port: options.settings.hostPort,
            })
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: DSH_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );
      const native = options.settings.nativeHost;

      const session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: DSH_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: DshProviderCapabilitiesV2,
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
      const threads = new Map<ThreadId, OrchestrationV2ProviderThread>();
      const seenRequestIds = new Set<string>();
      let active: ActiveTurn | undefined;
      let delegateModeDelivered = false;
      let streamedSessionId: string | undefined;

      const streamingItems = makeStreamingTurnItems();
      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) => {
        if (event.type === "turn_item.updated") streamingItems.remember(event.turnItem);
        return Queue.offer(events, event).pipe(Effect.asVoid);
      };

      const nativeContext = (turn: ActiveTurn, at: DateTime.Utc): DshNativeProjectionContext => ({
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        providerThreadId: turn.input.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        now: at,
        turnItemId: (nativeItemId) =>
          idAllocator.derive.turnItemFromProviderItem({
            driver: DSH_PROVIDER,
            nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
          }),
        nodeId: (nativeItemId) =>
          idAllocator.derive.nodeFromProviderItem({
            driver: DSH_PROVIDER,
            nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
          }),
        messageId: (nativeItemId) =>
          idAllocator.derive.messageFromProviderItem({
            driver: DSH_PROVIDER,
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

      const projectionContext = (turn: ActiveTurn, at: DateTime.Utc): DshProjectionContext => ({
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        providerThreadId: turn.input.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        now: at,
        turnItemId: (nativeItemId) =>
          idAllocator.derive.turnItemFromProviderItem({
            driver: DSH_PROVIDER,
            nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
          }),
        nodeId: (nativeItemId) =>
          idAllocator.derive.nodeFromProviderItem({
            driver: DSH_PROVIDER,
            nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
          }),
        messageId: (nativeItemId) =>
          idAllocator.derive.messageFromProviderItem({
            driver: DSH_PROVIDER,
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
          if (node !== null) yield* emit({ type: "node.updated", driver: DSH_PROVIDER, node });
          yield* emit({ type: "turn_item.updated", driver: DSH_PROVIDER, turnItem: settled });
        }
        yield* emit({
          type: "provider_turn.updated",
          driver: DSH_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: {
            ...turn.providerTurn,
            status: failure === null ? status : "failed",
            completedAt: at,
          },
        });
        for (const [requestId, entry] of pending) {
          if (entry.request.providerTurnId !== turn.providerTurn.id) continue;
          pending.delete(requestId);
          yield* emit({
            type: "runtime_request.updated",
            driver: DSH_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest: { ...entry.request, status: "expired", resolvedAt: at },
          });
        }
        yield* emit({
          type: "background_work.updated",
          driver: DSH_PROVIDER,
          providerTurnId: turn.providerTurn.id,
          pending: false,
        });
        yield* emit(
          failure === null
            ? {
                type: "turn.terminal",
                driver: DSH_PROVIDER,
                providerThreadId: turn.input.providerThread.id,
                providerTurnId: turn.providerTurn.id,
                runOrdinal: turn.input.runOrdinal,
                status,
                failure: null,
                threadDisposition: "reusable",
              }
            : {
                type: "turn.terminal",
                driver: DSH_PROVIDER,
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
       * The plugin forwards approvals and questions as top-level stream frames
       * carrying the `rpcId` the answer must quote. `/sync/inbox` replays the
       * ones a fresh connection has not seen.
       */
      const showApproval = Effect.fnUntraced(function* (turn: ActiveTurn, frame: DshApprovalFrame) {
        const nativeRequestId =
          frame.approvalId ?? frame.requestId ?? String(frame.rpcId ?? "approval");
        if (seenRequestIds.has(nativeRequestId)) return;
        seenRequestIds.add(nativeRequestId);
        const at = yield* DateTime.now;
        const requestId = yield* idAllocator.allocate
          .runtimeRequest({
            driver: DSH_PROVIDER,
            providerTurnId: turn.providerTurn.id,
            nativeRequestId,
          })
          .pipe(Effect.mapError((cause) => protocolError("Cannot allocate a DSH request", cause)));
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId: turn.providerTurn.id,
          nativeRequestRef: dshNativeRef(nativeRequestId),
          kind: frame.command === undefined ? "permission" : "command",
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
          nativeItemRef: dshNativeRef(nativeRequestId),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: at,
          completedAt: null,
        };
        const toolName = frame.toolName ?? "DSH";
        const prompt = frame.command ?? frame.detail ?? frame.title;
        const item: OrchestrationV2TurnItem = {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: dshNativeRef(nativeRequestId),
          parentItemId: null,
          ordinal: turn.nextOrdinal++,
          status: "waiting",
          title: toolName,
          startedAt: at,
          completedAt: null,
          updatedAt: at,
          type: "approval_request",
          requestId,
          requestKind: frame.command === undefined ? "permission" : "command",
          ...(prompt === undefined ? {} : { prompt }),
          ...(frame.risk === undefined ? {} : { reason: frame.risk }),
        };
        pending.set(requestId, {
          request: runtimeRequest,
          node,
          item,
          nativeRequestId,
          rpcId: frame.rpcId,
          kind: "approval",
        });
        yield* emit({ type: "node.updated", driver: DSH_PROVIDER, node });
        yield* emit({
          type: "runtime_request.updated",
          driver: DSH_PROVIDER,
          threadId: turn.input.threadId,
          runtimeRequest,
        });
        yield* emit({ type: "turn_item.updated", driver: DSH_PROVIDER, turnItem: item });
      });

      const showQuestion = Effect.fnUntraced(function* (turn: ActiveTurn, frame: DshQuestionFrame) {
        const nativeRequestId = frame.requestId ?? String(frame.rpcId ?? "question");
        if (seenRequestIds.has(nativeRequestId)) return;
        seenRequestIds.add(nativeRequestId);
        const at = yield* DateTime.now;
        const requestId = yield* idAllocator.allocate
          .runtimeRequest({
            driver: DSH_PROVIDER,
            providerTurnId: turn.providerTurn.id,
            nativeRequestId,
          })
          .pipe(Effect.mapError((cause) => protocolError("Cannot allocate a DSH request", cause)));
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId: turn.providerTurn.id,
          nativeRequestRef: dshNativeRef(nativeRequestId),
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
          nativeItemRef: dshNativeRef(nativeRequestId),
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
          nativeItemRef: dshNativeRef(nativeRequestId),
          parentItemId: null,
          ordinal: turn.nextOrdinal++,
          status: "waiting",
          title: frame.header ?? "DSH",
          startedAt: at,
          completedAt: null,
          updatedAt: at,
          type: "user_input_request",
          requestId,
          questions: [...dshQuestions(frame)],
        };
        pending.set(requestId, {
          request: runtimeRequest,
          node,
          item,
          nativeRequestId,
          rpcId: frame.rpcId,
          kind: "question",
        });
        yield* emit({ type: "node.updated", driver: DSH_PROVIDER, node });
        yield* emit({
          type: "runtime_request.updated",
          driver: DSH_PROVIDER,
          threadId: turn.input.threadId,
          runtimeRequest,
        });
        yield* emit({ type: "turn_item.updated", driver: DSH_PROVIDER, turnItem: item });
      });

      /** A resolved frame retires the request the adapter is holding open. */
      const resolveRequest = Effect.fnUntraced(function* (turn: ActiveTurn, frame: DshStreamFrame) {
        const record = asRecord(frame.payload) ?? asRecord(frame.data) ?? {};
        const nativeRequestId =
          asString(record["approvalId"]) ??
          asString(record["requestId"]) ??
          (frame.rpcId === undefined ? undefined : String(frame.rpcId));
        if (nativeRequestId === undefined) return;
        const entry = [...pending.values()].find(
          (value) => value.nativeRequestId === nativeRequestId,
        );
        if (entry === undefined) return;
        pending.delete(entry.request.id);
        const at = yield* DateTime.now;
        yield* emit({
          type: "runtime_request.updated",
          driver: DSH_PROVIDER,
          threadId: turn.input.threadId,
          runtimeRequest: { ...entry.request, status: "resolved", resolvedAt: at },
        });
      });

      /** `/sync/inbox` replays answerable requests a fresh connection missed. */
      const replayInbox = Effect.fnUntraced(function* (turn: ActiveTurn) {
        // The host's own session events carry every request, so there is no inbox.
        if (native) return;
        const decoded = yield* host
          .call((value) => Option.getOrUndefined(decodeDshInbox(value)), {
            method: "GET",
            path: "/sync/inbox",
          })
          .pipe(Effect.orElseSucceed(() => undefined));
        if (decoded === undefined) return;
        for (const record of decoded.records ?? []) {
          const frame = { ...record, type: record.type ?? "approval/requested" };
          if (frame.type.startsWith("question")) {
            const question = Option.getOrUndefined(decodeDshQuestionFrame(frame));
            if (question !== undefined) yield* showQuestion(turn, question);
            continue;
          }
          const approval = Option.getOrUndefined(decodeDshApprovalFrame(frame));
          if (approval !== undefined) yield* showApproval(turn, approval);
        }
      });

      /**
       * The host's own session events: content rows come from `assistant/attempt`
       * stream records and tool events, and `turn/end` settles the turn.
       */
      const handleNativeEvent = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        frame: DshStreamFrame,
      ) {
        // The plugin forwards each observation as `{ type: "event", event }`; the
        // session event itself is the inner record.
        const outer = asRecord(frame) ?? {};
        const event = asRecord(outer["event"]) ?? outer;
        const at = yield* DateTime.now;
        for (const item of projectDshSessionEvent(nativeContext(turn, at), event)) {
          yield* emit({ type: "turn_item.updated", driver: DSH_PROVIDER, turnItem: item });
        }
        if (asString(event["type"]) !== "turn/end") return;
        const status = dshNativeTurnStatus(event);
        if (status === "running") return;
        const failure = dshNativeTurnFailure(event);
        yield* settleTurn(
          turn,
          status === "completed"
            ? "completed"
            : status === "interrupted"
              ? "interrupted"
              : "cancelled",
          failure === undefined
            ? null
            : makeProviderFailure({
                message: failure.message,
                ...(failure.code === undefined ? {} : { code: failure.code }),
                class: "provider_error",
              }),
        );
      });

      const handleFrame = Effect.fnUntraced(function* (frame: DshStreamFrame) {
        const turn = active;
        if (turn === undefined) return;
        if (frame.sessionId !== undefined && frame.sessionId !== turn.nativeSessionId) return;

        if (native) {
          yield* handleNativeEvent(turn, frame);
          return;
        }

        if ((DSH_REQUEST_FRAMES as ReadonlyArray<string>).includes(frame.type)) {
          if (frame.type.startsWith("question")) {
            const question = Option.getOrUndefined(decodeDshQuestionFrame(frame));
            if (question !== undefined) yield* showQuestion(turn, question);
            return;
          }
          const approval = Option.getOrUndefined(decodeDshApprovalFrame(frame));
          if (approval !== undefined) yield* showApproval(turn, approval);
          return;
        }

        if ((DSH_RESOLVED_FRAMES as ReadonlyArray<string>).includes(frame.type)) {
          yield* resolveRequest(turn, frame);
          return;
        }

        const at = yield* DateTime.now;
        const item = projectDshFrame(projectionContext(turn, at), frame);
        if (item !== undefined) {
          yield* emit({ type: "turn_item.updated", driver: DSH_PROVIDER, turnItem: item });
        }

        // `session/turn-facts` and `session/projection` carry the turn's state.
        const payload = asRecord(frame.payload) ?? asRecord(frame.data) ?? {};
        const state =
          asString(payload["state"]) ??
          asString(payload["status"]) ??
          asString(asRecord(payload["turn"])?.["state"]);
        const terminal = dshTurnStatus(state);
        if (terminal === "running") return;
        if (terminal === "completed") yield* settleTurn(turn, "completed", null);
        else if (terminal === "failed") {
          yield* settleTurn(
            turn,
            "cancelled",
            makeProviderFailure({
              message: asString(payload["error"]) ?? "DSH stopped this turn because of an error.",
              class: "provider_error",
            }),
          );
        } else if (terminal === "cancelled") yield* settleTurn(turn, "cancelled", null);
        else if (terminal === "interrupted") yield* settleTurn(turn, "interrupted", null);
      });

      /** The stream follows the session the active turn runs on. */
      const ensureStream = Effect.fnUntraced(function* (nativeSessionId: string) {
        if (streamedSessionId === nativeSessionId) return;
        streamedSessionId = nativeSessionId;
        yield* Effect.forkIn(
          host
            .stream({ sessionId: nativeSessionId })
            .pipe(Stream.runForEach(handleFrame), Effect.ignore),
          scope,
        );
      });

      yield* Scope.addFinalizer(
        scope,
        Effect.gen(function* () {
          yield* host.close.pipe(Effect.ignore);
          yield* Queue.shutdown(events);
        }).pipe(Effect.ignore),
      );

      const openSession = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        const existing = args.existingProviderThread;
        const nativeSessionId =
          existing?.nativeThreadRef?.nativeId ??
          (native
            ? yield* host
                .call((value) => asString(asRecord(value)?.["sessionId"]), {
                  method: "POST",
                  path: "/session/new",
                  body: { cwd: args.runtimePolicy.cwd ?? cwd },
                })
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError("DSH could not create a session", cause),
                  ),
                )
            : yield* host
                .call((value) => Option.getOrUndefined(decodeDshCreateSession(value)), {
                  method: "POST",
                  path: "/session/new",
                  body: {
                    cwd: args.runtimePolicy.cwd ?? cwd,
                    ...(args.title === undefined ? {} : { title: args.title }),
                    permissionMode: dshPermissionPreset(args.runtimePolicy.runtimeMode),
                    ...(args.modelSelection.model.length === 0
                      ? {}
                      : { model: args.modelSelection.model }),
                  },
                })
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError("DSH could not create a session", cause),
                  ),
                  Effect.map((decoded) => decoded.sessionId ?? decoded.session?.sessionId),
                ));
        if (nativeSessionId === undefined) {
          return yield* protocolError("DSH returned no session id");
        }
        const at = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread =
          existing === undefined
            ? {
                id: idAllocator.derive.providerThread({
                  driver: DSH_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: nativeSessionId,
                }),
                driver: DSH_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: dshNativeRef(nativeSessionId),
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
                nativeThreadRef: dshNativeRef(nativeSessionId),
                status: "idle",
                updatedAt: at,
              };
        threads.set(args.threadId, providerThread);
        yield* ensureStream(nativeSessionId);
        yield* emit({
          type: "provider_thread.updated",
          driver: DSH_PROVIDER,
          providerThread,
        });
        return providerThread;
      });

      const startTurn = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
        if (nativeSessionId === null || nativeSessionId === undefined) {
          return yield* protocolError("This DSH thread has no native session");
        }
        yield* ensureStream(nativeSessionId);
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
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: DSH_PROVIDER,
            nativeTurnId: `${options.instanceId}:${nativeSessionId}:${args.runId}`,
          }),
          providerThreadId: args.providerThread.id,
          nodeId: args.rootNodeId,
          runAttemptId: args.attemptId,
          nativeTurnRef: dshNativeRef(args.runId),
          ordinal: args.providerTurnOrdinal,
          status: "running",
          startedAt: at,
          completedAt: null,
        };
        active = {
          input: args,
          providerTurn,
          nativeSessionId,
          ordinals: new Map(),
          started: new Map(),
          nextOrdinal: 0,
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: DSH_PROVIDER,
          threadId: args.threadId,
          providerTurn,
        });
        yield* emit({
          type: "background_work.updated",
          driver: DSH_PROVIDER,
          providerTurnId: providerTurn.id,
          pending: true,
        });
        yield* host
          .call(
            () => true,
            native
              ? {
                  method: "POST",
                  path: "/session/send",
                  body: { sessionId: nativeSessionId, content: [{ type: "text", text }] },
                }
              : {
                  method: "POST",
                  path: "/session/send",
                  body: {
                    sessionId: nativeSessionId,
                    text,
                    ...(args.message.attachments.length === 0
                      ? {}
                      : {
                          attachments: args.message.attachments.map((attachment) => ({
                            path: providerHost.resolveAttachmentPath(attachment),
                            ...(attachment.mimeType === undefined
                              ? {}
                              : { mimeType: attachment.mimeType }),
                          })),
                        }),
                  },
                },
          )
          .pipe(Effect.mapError((cause) => protocolError("DSH rejected the prompt", cause)));
        yield* replayInbox(active);
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: DSH_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        events: Stream.fromQueue(events),
        hasPendingBackgroundWork: Effect.sync(() => active !== undefined),
        ensureThread: (args) =>
          openSession(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: DSH_PROVIDER,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (args) =>
          openSession({
            threadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
            modelSelection: args.modelSelection ?? input.modelSelection,
            runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
            existingProviderThread: args.providerThread,
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: DSH_PROVIDER,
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
                  driver: DSH_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: Effect.fn("DshAdapter.steerTurn")(function* (args) {
          // The mobile API queues a message but does not inject it into the running turn.
          return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
            driver: DSH_PROVIDER,
            providerThreadId: args.providerThread.id,
          });
        }),
        interruptTurn: Effect.fn("DshAdapter.interruptTurn")(
          function* (args) {
            const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
            if (nativeSessionId === null || nativeSessionId === undefined) {
              return yield* protocolError("This DSH thread has no native session");
            }
            yield* host
              .call(() => true, {
                method: "POST",
                path: "/session/stop",
                body: { sessionId: nativeSessionId },
              })
              .pipe(Effect.mapError((cause) => protocolError("DSH could not stop", cause)));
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
                    driver: DSH_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("DshAdapter.respondToRuntimeRequest")(
          function* (args) {
            const entry = pending.get(args.requestId);
            if (entry === undefined) {
              return yield* protocolError("This DSH request is no longer pending");
            }
            yield* host
              .call(() => true, {
                method: "POST",
                path: entry.kind === "approval" ? "/approval/respond" : "/question/respond",
                body: {
                  requestId: entry.nativeRequestId,
                  approvalId: entry.nativeRequestId,
                  // The plugin correlates the answer by rpcId when it has one.
                  ...(entry.rpcId === undefined ? {} : { rpcId: entry.rpcId }),
                  ...(entry.kind === "approval"
                    ? {
                        decision: dshApprovalDecision(args.decision),
                        ...(args.feedback === undefined ? {} : { feedback: args.feedback }),
                      }
                    : { answers: args.answers ?? {} }),
                },
              })
              .pipe(Effect.mapError((cause) => protocolError("DSH rejected the answer", cause)));
            pending.delete(args.requestId);
            const at = yield* DateTime.now;
            yield* emit({
              type: "runtime_request.updated",
              driver: DSH_PROVIDER,
              threadId: active?.input.threadId ?? input.threadId,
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
                    driver: DSH_PROVIDER,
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
              return yield* protocolError("This DSH thread has no native session");
            }
            const messages = yield* host
              .call((value) => Option.getOrUndefined(decodeDshMessages(value)), {
                method: "GET",
                path: `/session/messages?sessionId=${encodeURIComponent(nativeSessionId)}`,
              })
              .pipe(
                Effect.mapError((cause) =>
                  protocolError("DSH could not read the transcript", cause),
                ),
              );
            return {
              providerThread: args.providerThread,
              messages: [],
              runtimeRequests: [...pending.values()].map((entry) => entry.request),
              providerPayload: messages,
            };
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: DSH_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        rollbackThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: DSH_PROVIDER,
              providerThreadId: args.providerThread.id,
              checkpointId: args.target.checkpointId,
              cause: "DSH conversation rollback is not wired in T3 Code yet.",
            }),
          ),
        // oxlint-disable-next-line t3code/prefer-effect-fn -- inline runtime field, not a reusable function
        forkThread: (args) =>
          Effect.gen(function* () {
            const nativeSessionId = args.sourceProviderThread.nativeThreadRef?.nativeId;
            if (nativeSessionId === null || nativeSessionId === undefined) {
              return yield* protocolError("This DSH thread has no native session");
            }
            const decoded = yield* host
              .call((value) => Option.getOrUndefined(decodeDshCreateSession(value)), {
                method: "POST",
                path: "/session/fork",
                body: { sessionId: nativeSessionId },
              })
              .pipe(Effect.mapError((cause) => protocolError("DSH could not fork", cause)));
            const forkedSessionId = decoded.sessionId ?? decoded.session?.sessionId;
            if (forkedSessionId === undefined) {
              return yield* protocolError("DSH returned no forked session id");
            }
            const at = yield* DateTime.now;
            const providerThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({
                driver: DSH_PROVIDER,
                providerInstanceId: options.instanceId,
                nativeThreadId: forkedSessionId,
              }),
              driver: DSH_PROVIDER,
              providerInstanceId: options.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: args.targetThreadId,
              ownerNodeId: args.ownerNodeId ?? null,
              nativeThreadRef: dshNativeRef(forkedSessionId),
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
                  driver: DSH_PROVIDER,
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

export const makeDshAdapterV2Driver = (): ProviderAdapterDriver<
  DshSettings,
  DshAdapterV2DriverEnv
> => ({
  driverKind: DSH_PROVIDER,
  configSchema: DshSettings,
  defaultConfig: () => decodeDshSettings({}),
  create: Effect.fn("DshAdapterV2Driver.create")(function* (
    input: ProviderAdapterDriverCreateInput<DshSettings>,
  ) {
    const processEnv = yield* mergeProviderInstanceEnvironment(input.environment);
    return yield* makeDshAdapterV2({
      instanceId: input.instanceId,
      settings: { ...input.config, enabled: input.enabled },
      environment: processEnv,
    });
  }),
});
