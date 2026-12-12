// MiniMax Code orchestration adapter. It drives `mcode app-server`, the runtime
// MiniMax Code Desktop uses against ~/.minimax, so both surfaces share sessions.
import { delegateModePrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import {
  type ModelSelection,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type ChannelModelEntry,
  type ChatAttachment,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderInstanceId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
  type TurnItemId,
  type TurnTokenUsage,
} from "@t3tools/contracts";

import type {
  ProviderAdapterDriver,
  ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  makeStreamingTurnItems,
  settleStreamingTurnItem,
  settleStreamingTurnItemNode,
} from "@t3tools/provider-core/server/streamingTurnItems";
import {
  makeSubagentChildThread,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";

import { MiniMaxSettings } from "../settings.ts";
import type { MiniMaxChannelSetupError } from "./channels.ts";
import type { MiniMaxAuthContext } from "./auth.ts";
import {
  makeMiniMaxConnection,
  type MiniMaxConnection,
  type MiniMaxConnectionError,
} from "./connection.ts";
import {
  asRecord,
  asString,
  decodeMiniMaxEventPayload,
  decodeMiniMaxLifecycle,
  makeMiniMaxFrameProjector,
  MINIMAX_PROVIDER,
  minimaxNativeRef,
  minimaxTurnStatus,
  type MiniMaxFrameProjector,
  type MiniMaxProjectionContext,
} from "./projection.ts";
import {
  decodeMiniMaxAgents,
  decodeMiniMaxPermissionRequests,
  type MiniMaxEvent,
} from "./protocol.ts";
import {
  decodeMiniMaxSessionUsage,
  miniMaxLedgerTurnTotals,
  toMiniMaxLedgerTurnTokenUsage,
} from "./sessionUsage.ts";
import { minimaxModelRoute } from "./status.ts";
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
  type MiniMaxChildSession,
  type MiniMaxTaskOutcome,
} from "./subagents.ts";
import {
  decodeMiniMaxPendingQuestionnaires,
  miniMaxQuestionnaireReply,
  miniMaxQuestionnaireSettled,
  miniMaxQuestions,
  type MiniMaxQuestionnaire,
} from "./questions.ts";
import {
  accumulateMiniMaxUsage,
  emptyMiniMaxUsageAccumulator,
  toMiniMaxTurnTokenUsage,
  toMiniMaxTurnTokenUsageTotals,
  type MiniMaxUsageAccumulator,
} from "./usage.ts";

/**
 * MiniMax's desktop service exposes permissions, queueing, goals and background
 * tasks, so T3 declares what the tunnel can actually do.
 */
export const MiniMaxProviderCapabilitiesV2 = {
  sessions: {
    // One thread per process: this adapter tracks a single running turn and its
    // /events stream settles whichever turn is active, so a second thread in the
    // same session would have its frames projected into the first one's turn.
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    // MiniMax cannot truncate a session, so a rollback opens a fresh native
    // session and the kept turns replay into it as a handoff.
    canRollbackThread: true,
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
    planDeltasHaveItemIds: false,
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
    // MiniMax rewinds its own sessions, but T3 cannot address that from a checkpoint yet.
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

const decodeMiniMaxSettings = Schema.decodeSync(MiniMaxSettings);

/** MiniMax announces a finished turn's predicted next message on `/events`. */
const MINIMAX_PROMPT_SUGGESTION_EVENT = "turn.prompt_suggestion.generated";

/** MiniMax ships this agent; a session belongs to one. */
const DEFAULT_MINIMAX_AGENT = "mavis";

/**
 * MiniMax's `ReplyPermission` takes the numeric `PermissionReply` enum, not a
 * word: `0` allow once, `1` allow always, `2` deny. Anything else is rejected
 * with `PERMISSION_REPLY_INVALID`.
 */
const MINIMAX_REPLY_ALLOW_ONCE = 0;
const MINIMAX_REPLY_ALLOW_ALWAYS = 1;
const MINIMAX_REPLY_DENY = 2;

const minimaxApprovalReply = (
  decision: ProviderApprovalDecision,
  allowAlwaysSupported: boolean,
): number => {
  switch (decision) {
    case "decline":
    case "cancel":
      return MINIMAX_REPLY_DENY;
    case "acceptForSession":
    case "acceptAlways":
      // A tool that cannot be remembered only has the one-shot answer.
      return allowAlwaysSupported ? MINIMAX_REPLY_ALLOW_ALWAYS : MINIMAX_REPLY_ALLOW_ONCE;
    default:
      return MINIMAX_REPLY_ALLOW_ONCE;
  }
};

/**
 * MiniMax's `AttachmentInput`. The app-server drops an attachment whose
 * `local` block has neither `file_path` nor `data_url`, and names it from `meta`,
 * so both blocks are sent.
 */
const minimaxAttachments = (
  attachments: ReadonlyArray<ChatAttachment>,
  resolveAttachmentPath: (attachment: ChatAttachment) => string | null,
): ReadonlyArray<unknown> =>
  attachments.flatMap((attachment) => {
    const filePath = resolveAttachmentPath(attachment);
    if (filePath === null) return [];
    return [
      {
        meta: {
          attachment_type: attachment.type === "image" ? "image" : "file",
          file_name: attachment.name,
          mime_type: attachment.mimeType,
          size_bytes: attachment.sizeBytes,
        },
        local: { file_path: filePath },
      },
    ];
  });

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly nativeSessionId: string;
  readonly agentName: string;
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  /** Accumulates the turn's text, thinking and tool calls frame by frame. */
  readonly projector: MiniMaxFrameProjector;
  nextOrdinal: number;
  /** MiniMax's own turn id, learned from the `/events` lifecycle frames. */
  minimaxTurnId: string | undefined;
  /** Usage the prompt stream reported for this turn, folded frame by frame. */
  usage: MiniMaxUsageAccumulator;
}

/** The last turn a native session completed, so a later suggestion can name its run. */
interface SettledTurn {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly minimaxTurnId: string | undefined;
}

interface PendingInteractionBase {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly item: OrchestrationV2TurnItem;
  readonly nativeRequestId: string;
  readonly agentName: string;
}

interface PendingApproval extends PendingInteractionBase {
  readonly kind: "approval";
  /** False when the tool cannot be remembered, so `allowAlways` is not offered. */
  readonly allowAlwaysSupported: boolean;
}

interface PendingQuestion extends PendingInteractionBase {
  readonly kind: "question";
  readonly questionnaire: MiniMaxQuestionnaire;
}

type PendingInteraction = PendingApproval | PendingQuestion;

/**
 * Subagents never ride the prompt stream: the app-server reports them on its
 * session tree, so the adapter reads that tree on a timer for as long as a turn
 * or a child is live.
 */
const MINIMAX_SUBAGENT_SYNC_INTERVAL = Duration.millis(750);
const MINIMAX_SESSION_TREE_PAGE_LIMIT = 200;
/** An agent with many sessions keeps its own session deep in the tree. */
const MINIMAX_SESSION_TREE_MAX_PAGES = 10;
const MINIMAX_CHILD_MESSAGE_LIMIT = 200;
/** A child's row in the parent thread takes an ordinal no turn row can reach. */
const MINIMAX_SUBAGENT_ORDINAL_BASE = 1_000_000;

/**
 * Official models resolve their bearer from the Desktop app's profile, which is
 * `~/.minimax`; an instance that runs its own data directory has no sign-in there.
 */
const MINIMAX_OFFICIAL_SIGN_IN_FAILURE =
  /managed OAuth [Bb]earer is not synced|login required; no OAuth credentials/i;

const miniMaxFailureMessage = (message: string, dataDir: string | undefined): string =>
  MINIMAX_OFFICIAL_SIGN_IN_FAILURE.test(message)
    ? "MiniMax's official models are not signed in for this profile" +
      (dataDir === undefined ? "" : ` (${dataDir})`) +
      ". Set the provider's MINIMAX_DATA_DIR path to ~/.minimax to share the desktop app's " +
      "sign-in, or run " +
      `\`MINIMAX_DATA_DIR=${dataDir ?? "~/.minimax"} mcode login\` for this profile. ` +
      "Channel models work either way."
    : message;

/**
 * `POST /session/:id/message` answers 503 until the app-server's runtime
 * Conversation is up, which is a moment after the handshake. A rejected send
 * never started a turn, so re-sending the prompt is safe.
 */
const MINIMAX_SEND_RETRY_SCHEDULE = Schedule.exponential("250 millis");
const MINIMAX_SEND_RETRY_TIMES = 3;

/** The turn a child was found under: its rows name the parent's thread, run and turn. */
interface MiniMaxSubagentOwner {
  readonly appThread: OrchestrationV2AppThread;
  readonly threadId: ThreadId;
  readonly rootNodeId: NodeId;
  readonly runId: RunId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly nativeSessionId: string;
  readonly agentName: string;
  readonly modelSelection: ModelSelection;
  readonly allocateOrdinal: () => number;
}

interface MiniMaxChildContext {
  readonly nativeSessionId: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: NodeId;
  readonly nodeId: NodeId;
  readonly turnItemId: TurnItemId;
  readonly owner: MiniMaxSubagentOwner;
  readonly ordinals: Map<string, number>;
  readonly startedAtByItem: Map<string, DateTime.Utc>;
  readonly seen: Map<string, string>;
  readonly startedAt: DateTime.Utc;
  /** The child's row in the parent thread keeps one ordinal for its whole life. */
  readonly parentOrdinal: number;
  nextOrdinal: number;
  status: OrchestrationV2Subagent["status"];
  prompt: string;
  title: string;
  result: string | null;
  completedAt: DateTime.Utc | null;
  /** What the parent thread last published, so an unchanged child publishes nothing. */
  fingerprint: string;
}

export interface MiniMaxAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: MiniMaxSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly makeConnection?: typeof makeMiniMaxConnection;
  /**
   * Writes the instance's channel providers into the data directory a launch
   * reads, and returns that directory plus a stamp of the provider rows it
   * wrote. Undefined keeps the app-server's own data directory.
   */
  readonly prepareLaunch?: () => Effect.Effect<
    { readonly dataDir?: string | undefined; readonly stamp?: string | undefined },
    MiniMaxChannelSetupError
  >;
  /** The instance's channel rows, so a `<modelId>@<channelId>` selection routes to its provider. */
  readonly resolveChannelModels?: () => Effect.Effect<ReadonlyArray<ChannelModelEntry>>;
  /**
   * The credential the desktop app holds, handed to the app-server so it can
   * call MiniMax's own models from a data directory of ours.
   */
  readonly resolveAuthContext?: () => Effect.Effect<MiniMaxAuthContext | undefined>;
}

export type MiniMaxAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost;

export const makeMiniMaxAdapterV2 = Effect.fn("makeMiniMaxAdapterV2")(function* (
  options: MiniMaxAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: MINIMAX_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });

  const launchConnection = (
    input: Parameters<typeof makeMiniMaxConnection>[0],
  ): Effect.Effect<
    MiniMaxConnection,
    import("./connection.ts").MiniMaxConnectionError,
    Scope.Scope
  > =>
    (options.makeConnection ?? makeMiniMaxConnection)(input).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: MINIMAX_PROVIDER,
    getCapabilities: Effect.fn("MiniMaxAdapter.getCapabilities")(function () {
      return Effect.succeed(MiniMaxProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("MiniMaxAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("MiniMaxAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ): Effect.fn.Return<
      ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ProviderAdapter.ProviderAdapterV2Error,
      Scope.Scope
    > {
      if (!options.settings.enabled) return yield* protocolError("MiniMax Code is disabled");
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const now = yield* DateTime.now;

      // A channel model only reaches the app-server if its provider is in the
      // data directory the process reads, so prepare it before launching.
      const launch =
        options.prepareLaunch === undefined
          ? undefined
          : yield* options.prepareLaunch().pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterOpenSessionError({
                    driver: MINIMAX_PROVIDER,
                    providerSessionId: input.providerSessionId,
                    cause,
                  }),
              ),
            );
      /**
       * The directory T3 prepares for this instance's channel models; undefined
       * means the app-server's own, which is `~/.minimax` and the desktop app's.
       */
      const preparedDataDir = launch?.dataDir;
      /**
       * The directory the running app-server reads. It follows a re-preparation,
       * and drops to undefined when a session forces the desktop app's own.
       */
      let activeDataDir = preparedDataDir;
      /** The channel rows the running app-server started from; undefined when it has none. */
      let launchStamp = launch?.stamp;
      /**
       * The desktop app's credential, handed to the app-server. A directory of
       * ours holds no credential of its own, so without this the app-server
       * calls MiniMax's own models as signed out.
       */
      const authContext =
        options.resolveAuthContext === undefined ? undefined : yield* options.resolveAuthContext();

      const launchInput = (dataDir: string | undefined) => ({
        binaryPath: options.settings.binaryPath,
        cwd,
        environment:
          dataDir === undefined
            ? options.environment
            : { ...options.environment, MINIMAX_DATA_DIR: dataDir },
        region: options.settings.region,
        workspace: cwd,
        ...(dataDir === undefined ? {} : { dataDir }),
        // The desktop app's own directory holds the credential the app-server
        // reads by itself, so only a directory of ours needs the hand-over.
        ...(dataDir === undefined || authContext === undefined ? {} : { authContext }),
      });

      let connection = yield* launchConnection(launchInput(activeDataDir)).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: MINIMAX_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );

      const session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: MINIMAX_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: MiniMaxProviderCapabilitiesV2,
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
      const seenPermissionIds = new Set<string>();
      const seenQuestionIds = new Set<string>();
      const agentByThread = new Map<ThreadId, string>();
      // MiniMax keys sessions by agent, so a resumed session needs its agent back.
      const agentBySession = new Map<string, string>();
      let active: ActiveTurn | undefined;
      let delegateModeDelivered = false;
      const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
      const settledTurnByNativeSession = new Map<string, SettledTurn>();
      /** Subagent sessions this runtime has published, keyed by their native session id. */
      const children = new Map<string, MiniMaxChildContext>();
      /** What the `task` tool reported about each child it ran. */
      const taskOutcomes = new Map<string, MiniMaxTaskOutcome>();
      /** The turn children are read under once the active turn settles. */
      let lastOwner: MiniMaxSubagentOwner | undefined;
      let subagentOrdinal = MINIMAX_SUBAGENT_ORDINAL_BASE;
      let reportedBackgroundWork:
        | { readonly providerTurnId: ProviderTurnId; readonly pending: boolean }
        | undefined;
      let subagentWatcherRunning = false;

      const streamingItems = makeStreamingTurnItems();
      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) => {
        if (event.type === "turn_item.updated") streamingItems.remember(event.turnItem);
        return Queue.offer(events, event).pipe(Effect.asVoid);
      };

      const projectionContext = (turn: ActiveTurn, at: DateTime.Utc): MiniMaxProjectionContext => ({
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        providerThreadId: turn.input.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        now: at,
        turnItemId: (nativeItemId) =>
          idAllocator.derive.turnItemFromProviderItem({
            driver: MINIMAX_PROVIDER,
            nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
          }),
        nodeId: (nativeItemId) =>
          idAllocator.derive.nodeFromProviderItem({
            driver: MINIMAX_PROVIDER,
            nativeItemId: `${options.instanceId}:${turn.providerTurn.id}:${nativeItemId}`,
          }),
        messageId: (nativeItemId) =>
          idAllocator.derive.messageFromProviderItem({
            driver: MINIMAX_PROVIDER,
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

      /**
       * Publishes a projected row with the node it references. The orchestrator
       * drops a turn item whose node was never published, so the two go out
       * together for every row that carries a node of its own.
       */
      const emitItem = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        item: OrchestrationV2TurnItem,
      ) {
        if (item.nodeId !== null && item.nodeId !== turn.input.rootNodeId) {
          yield* emit({
            type: "node.updated",
            driver: MINIMAX_PROVIDER,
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
        yield* emit({ type: "turn_item.updated", driver: MINIMAX_PROVIDER, turnItem: item });
        // The `task` tool returns the child it ran and how that run ended.
        if (item.type === "dynamic_tool" && item.toolName === "task" && item.status !== "running") {
          const outcome = parseMiniMaxTaskOutcome(item.output);
          if (outcome !== undefined) {
            taskOutcomes.set(outcome.sessionId, outcome);
            yield* settleTaskOutcome(turn, outcome);
          }
        }
      });

      /** The app-server's own ledger for this turn: every model call summed, plus
       * cache writes, reasoning tokens and model ids the stream never reports. Rows
       * land when the turn ends, so a turn that reported work is read again briefly. */
      const readLedgerTurnTokenUsage = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        streamTotals: TurnTokenUsage | null,
      ) {
        const startedAt = turn.providerTurn.startedAt;
        if (startedAt === null) return null;
        const sinceMs = DateTime.toEpochMillis(startedAt);
        const attempts = streamTotals === null ? 1 : 3;
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          const rows = yield* connection
            .call((value) => Option.getOrUndefined(decodeMiniMaxSessionUsage(value))?.rows ?? [], {
              method: "GET",
              path: `/session/${turn.nativeSessionId}/usage`,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("minimax.session-usage-failed", {
                  nativeSessionId: turn.nativeSessionId,
                  cause,
                }).pipe(Effect.as(null)),
              ),
            );
          if (rows === null) return null;
          const totals = miniMaxLedgerTurnTotals(rows, sinceMs);
          if (totals !== null) return toMiniMaxLedgerTurnTokenUsage(totals, streamTotals);
          if (attempt + 1 < attempts) yield* Effect.sleep("200 millis");
        }
        return null;
      });

      const ownerOf = (turn: ActiveTurn): MiniMaxSubagentOwner => ({
        appThread: turn.input.appThread,
        threadId: turn.input.threadId,
        rootNodeId: turn.input.rootNodeId,
        runId: turn.input.runId,
        providerThreadId: turn.input.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeSessionId: turn.nativeSessionId,
        agentName: turn.agentName,
        modelSelection: turn.input.modelSelection,
        // A child found after its turn settled still needs an ordinal of its own.
        allocateOrdinal: () => (active === turn ? turn.nextOrdinal++ : subagentOrdinal++),
      });

      const childIdentity = (
        context: MiniMaxChildContext,
        at: DateTime.Utc,
      ): MiniMaxChildIdentity => {
        const prefix = `${options.instanceId}:child:${context.nativeSessionId}`;
        return {
          turnItemId: (nativeItemId) =>
            idAllocator.derive.turnItemFromProviderItem({
              driver: MINIMAX_PROVIDER,
              nativeItemId: `${prefix}:${nativeItemId}`,
            }),
          messageId: (nativeItemId) =>
            idAllocator.derive.messageFromProviderItem({
              driver: MINIMAX_PROVIDER,
              nativeItemId: `${prefix}:${nativeItemId}`,
            }),
          ordinalFor: (nativeItemId) => {
            const existing = context.ordinals.get(nativeItemId);
            if (existing !== undefined) return existing;
            const next = context.nextOrdinal++;
            context.ordinals.set(nativeItemId, next);
            return next;
          },
          startedAtFor: (nativeItemId) => {
            const existing = context.startedAtByItem.get(nativeItemId);
            if (existing !== undefined) return existing;
            context.startedAtByItem.set(nativeItemId, at);
            return at;
          },
        };
      };

      /** The child's own root node, its subagent record, and its row in the parent thread. */
      const publishChild = Effect.fnUntraced(function* (
        context: MiniMaxChildContext,
        at: DateTime.Utc,
      ) {
        const owner = context.owner;
        const nativeRef = minimaxNativeRef(context.nativeSessionId);
        yield* emit({
          type: "node.updated",
          driver: MINIMAX_PROVIDER,
          node: {
            id: context.childRootNodeId,
            threadId: context.childThreadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: context.childRootNodeId,
            kind: "root_turn",
            status: context.status,
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: nativeRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: context.startedAt,
            completedAt: context.completedAt,
          },
        });
        yield* emit({
          type: "subagent.updated",
          driver: MINIMAX_PROVIDER,
          subagent: {
            id: context.nodeId,
            threadId: owner.threadId,
            runId: owner.runId,
            parentNodeId: owner.rootNodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver: MINIMAX_PROVIDER,
            providerInstanceId: options.instanceId,
            providerThreadId: owner.providerThreadId,
            childThreadId: context.childThreadId,
            nativeTaskRef: nativeRef,
            prompt: context.prompt,
            title: context.title,
            model: null,
            status: context.status,
            result: context.result,
            startedAt: context.startedAt,
            completedAt: context.completedAt,
            updatedAt: at,
          },
        });
        yield* emit({
          type: "node.updated",
          driver: MINIMAX_PROVIDER,
          node: {
            id: context.nodeId,
            threadId: owner.threadId,
            runId: owner.runId,
            parentNodeId: owner.rootNodeId,
            rootNodeId: owner.rootNodeId,
            kind: "subagent",
            status: context.status,
            countsForRun: false,
            providerThreadId: owner.providerThreadId,
            providerTurnId: owner.providerTurnId,
            nativeItemRef: nativeRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: context.startedAt,
            completedAt: context.completedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: MINIMAX_PROVIDER,
          turnItem: {
            id: context.turnItemId,
            threadId: owner.threadId,
            runId: owner.runId,
            nodeId: context.nodeId,
            providerThreadId: owner.providerThreadId,
            providerTurnId: owner.providerTurnId,
            nativeItemRef: nativeRef,
            parentItemId: null,
            ordinal: context.parentOrdinal,
            status: context.status,
            title: context.title,
            startedAt: context.startedAt,
            completedAt: context.completedAt,
            updatedAt: at,
            type: "subagent",
            subagentId: context.nodeId,
            origin: "provider_native",
            driver: MINIMAX_PROVIDER,
            providerInstanceId: options.instanceId,
            childThreadId: context.childThreadId,
            prompt: context.prompt,
            result: context.result,
          },
        });
      });

      const createChildContext = Effect.fnUntraced(function* (
        owner: MiniMaxSubagentOwner,
        row: MiniMaxChildSession,
        prompt: string,
        at: DateTime.Utc,
      ) {
        const nativeItemId = `${options.instanceId}:subagent:${row.sessionId}`;
        const childThreadId = idAllocator.derive.subagentThread({
          driver: MINIMAX_PROVIDER,
          providerInstanceId: options.instanceId,
          nativeThreadId: row.sessionId,
        });
        const nodeId = idAllocator.derive.nodeFromProviderItem({
          driver: MINIMAX_PROVIDER,
          nativeItemId,
        });
        const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
          driver: MINIMAX_PROVIDER,
          nativeItemId: `${nativeItemId}:thread-root`,
        });
        const title = subagentThreadTitle({
          parentTitle: owner.appThread.title,
          title: row.title ?? null,
          prompt,
          ordinal: children.size + 1,
        });
        const appThread = makeSubagentChildThread({
          parentThread: owner.appThread,
          childThreadId,
          parentNodeId: nodeId,
          activeProviderThreadId: null,
          providerInstanceId: options.instanceId,
          modelSelection: owner.modelSelection,
          title,
          now: at,
          createdBy: "agent",
          creationSource: "provider",
        });
        const context: MiniMaxChildContext = {
          nativeSessionId: row.sessionId,
          childThreadId,
          childRootNodeId,
          nodeId,
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver: MINIMAX_PROVIDER,
            nativeItemId,
          }),
          owner,
          ordinals: new Map(),
          startedAtByItem: new Map(),
          seen: new Map(),
          startedAt: at,
          parentOrdinal: owner.allocateOrdinal(),
          nextOrdinal: 1,
          status: "running",
          prompt,
          title,
          result: null,
          completedAt: null,
          fingerprint: "",
        };
        children.set(row.sessionId, context);
        // The child's rows reference its thread and root node, so both exist first.
        yield* emit({ type: "app_thread.created", driver: MINIMAX_PROVIDER, appThread });
        yield* emit({
          type: "node.updated",
          driver: MINIMAX_PROVIDER,
          node: {
            id: childRootNodeId,
            threadId: childThreadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: childRootNodeId,
            kind: "root_turn",
            status: context.status,
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: minimaxNativeRef(row.sessionId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: at,
            completedAt: null,
          },
        });
        return context;
      });

      /** The app-server's tree is agent-wide, so pages are walked until the root session shows up. */
      const readChildSessions = Effect.fnUntraced(function* (owner: MiniMaxSubagentOwner) {
        let cursor: string | undefined;
        for (let page = 0; page < MINIMAX_SESSION_TREE_MAX_PAGES; page += 1) {
          const query = new URLSearchParams({ limit: String(MINIMAX_SESSION_TREE_PAGE_LIMIT) });
          if (cursor !== undefined) query.set("cursor", cursor);
          const payload = yield* connection
            .call((value) => value, {
              method: "GET",
              path: `/agent/${owner.agentName}/session/tree?${query.toString()}`,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (payload === undefined) return [];
          const tree = decodeMiniMaxSessionTree(payload);
          const node = tree.nodes.find((entry) => entry.sessionId === owner.nativeSessionId);
          if (node !== undefined) return node.children;
          if (tree.nextCursor === undefined) return [];
          cursor = tree.nextCursor;
        }
        return [];
      });

      const syncChild = Effect.fnUntraced(function* (
        owner: MiniMaxSubagentOwner,
        row: MiniMaxChildSession,
        at: DateTime.Utc,
        outcome?: MiniMaxTaskOutcome | undefined,
      ) {
        // A finished task session parks as `idle`, so the tool's own report of
        // the run is what says the child is done.
        const status =
          (outcome ?? taskOutcomes.get(row.sessionId))?.status ?? miniMaxSubagentStatus(row.status);
        const existing = children.get(row.sessionId);
        // A settled child's transcript is published; a child that settled without an
        // answer may still be flushing its last message, so it keeps being read.
        if (
          existing !== undefined &&
          existing.status === status &&
          miniMaxSubagentSettled(status) &&
          existing.result !== null
        ) {
          return;
        }
        const messages = yield* connection
          .call((value) => decodeMiniMaxChildMessages(value), {
            method: "GET",
            path: `/session/${row.sessionId}/message?limit=${MINIMAX_CHILD_MESSAGE_LIMIT}`,
          })
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<Record<string, unknown>>));
        const prompt = miniMaxChildPrompt(messages) ?? "";
        const context = existing ?? (yield* createChildContext(owner, row, prompt, at));
        const rows = projectMiniMaxChildMessages({
          scope: {
            childThreadId: context.childThreadId,
            childRootNodeId: context.childRootNodeId,
            parentThreadId: owner.threadId,
            providerThreadId: null,
          },
          identity: childIdentity(context, at),
          messages,
          now: at,
          seen: context.seen,
        });
        for (const message of rows.messages) {
          yield* emit({ type: "message.updated", driver: MINIMAX_PROVIDER, message });
        }
        for (const item of rows.items) {
          yield* emit({ type: "turn_item.updated", driver: MINIMAX_PROVIDER, turnItem: item });
        }
        const result = miniMaxChildResult(messages) ?? outcome?.result ?? null;
        const fingerprint = [status, prompt, result ?? ""].join("\u0000");
        context.prompt = prompt;
        context.result = result;
        if (context.fingerprint === fingerprint) return;
        context.fingerprint = fingerprint;
        context.status = status;
        if (miniMaxSubagentSettled(status) && context.completedAt === null) {
          context.completedAt = at;
        }
        yield* publishChild(context, at);
      });

      /** The task tool's report settles the child it names, before the tree lists it. */
      const settleTaskOutcome = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        outcome: MiniMaxTaskOutcome,
      ) {
        const owner = ownerOf(turn);
        const at = yield* DateTime.now;
        yield* syncChild(
          owner,
          {
            sessionId: outcome.sessionId,
            agentName: undefined,
            title: undefined,
            status: undefined,
            sessionKind: "task",
            purpose: undefined,
          },
          at,
          outcome,
        );
      });

      const reportBackgroundWork = Effect.fnUntraced(function* (owner: MiniMaxSubagentOwner) {
        const pending = [...children.values()].some(
          (child) => !miniMaxSubagentSettled(child.status),
        );
        if (
          reportedBackgroundWork?.providerTurnId === owner.providerTurnId &&
          reportedBackgroundWork.pending === pending
        ) {
          return;
        }
        reportedBackgroundWork = { providerTurnId: owner.providerTurnId, pending };
        yield* emit({
          type: "background_work.updated",
          driver: MINIMAX_PROVIDER,
          providerTurnId: owner.providerTurnId,
          pending,
        });
      });

      const syncSubagents = Effect.fnUntraced(function* () {
        const owner = active === undefined ? lastOwner : ownerOf(active);
        if (owner === undefined) return;
        const at = yield* DateTime.now;
        const rows = yield* readChildSessions(owner);
        for (const row of rows) {
          if (!isMiniMaxTaskSession(row)) continue;
          yield* syncChild(owner, row, at);
        }
        yield* reportBackgroundWork(owner);
      });

      /** A child can outlive its turn, so the tree keeps being read until none is live. */
      const watchSubagents = Effect.fnUntraced(function* () {
        while (true) {
          // A question blocks the turn, so its frames stop: the timer keeps asking.
          if (active !== undefined) {
            yield* pollPermissions(active);
            yield* pollQuestions(active);
          }
          yield* syncSubagents();
          const pending =
            active !== undefined ||
            [...children.values()].some((child) => !miniMaxSubagentSettled(child.status));
          if (!pending) return;
          yield* Effect.sleep(MINIMAX_SUBAGENT_SYNC_INTERVAL);
        }
      });

      const ensureSubagentWatcher = Effect.fnUntraced(function* () {
        if (subagentWatcherRunning) return;
        subagentWatcherRunning = true;
        yield* Effect.forkIn(
          watchSubagents().pipe(
            Effect.ensuring(
              Effect.sync(() => {
                subagentWatcherRunning = false;
              }),
            ),
            Effect.ignore,
          ),
          scope,
        );
      });

      const settleTurn = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        status: "completed" | "interrupted" | "cancelled",
        failure: ReturnType<typeof makeProviderFailure> | null,
      ) {
        if (active !== turn) return;
        active = undefined;
        const at = yield* DateTime.now;
        // Rows the turn left open — text still streaming, a tool call that never
        // reported an outcome — settle here, while the stream is still open.
        for (const item of turn.projector.close(projectionContext(turn, at), status)) {
          yield* emitItem(turn, item);
        }
        // Rows still streaming would be buffered by the orchestrator and lost,
        // so the turn settles them before it reports its own terminal.
        for (const item of streamingItems.drainFor(turn.providerTurn.id)) {
          const settled = settleStreamingTurnItem(
            item,
            status === "completed" ? "completed" : status,
            at,
          );
          const node = settleStreamingTurnItemNode(settled, turn.input.rootNodeId, at);
          if (node !== null) yield* emit({ type: "node.updated", driver: MINIMAX_PROVIDER, node });
          yield* emit({ type: "turn_item.updated", driver: MINIMAX_PROVIDER, turnItem: settled });
        }
        const tokenUsage = toMiniMaxTurnTokenUsage(turn.usage);
        const streamTotals = toMiniMaxTurnTokenUsageTotals(turn.usage);
        // The ledger owns the totals rows; the context row keeps the stream's
        // anchored context window, which the ledger does not report.
        const turnTokenUsage =
          (yield* readLedgerTurnTokenUsage(turn, streamTotals)) ?? streamTotals;
        yield* emit({
          type: "provider_turn.updated",
          driver: MINIMAX_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: {
            ...turn.providerTurn,
            status: failure === null ? status : "failed",
            completedAt: at,
            // Without these the thread details panel has no context window and no
            // token totals: the context row reads `tokenUsage`, the input / cache /
            // output / speed rows read `turnTokenUsage`.
            ...(tokenUsage === null ? {} : { tokenUsage }),
            ...(turnTokenUsage === null ? {} : { turnTokenUsage }),
          },
        });
        for (const [requestId, entry] of pending) {
          if (entry.request.providerTurnId !== turn.providerTurn.id) continue;
          pending.delete(requestId);
          yield* emit({
            type: "runtime_request.updated",
            driver: MINIMAX_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest: { ...entry.request, status: "expired", resolvedAt: at },
          });
        }
        // A subagent can outlive its turn; the watcher reports when the last one settles.
        const pendingChildren = [...children.values()].some(
          (child) => !miniMaxSubagentSettled(child.status),
        );
        reportedBackgroundWork = {
          providerTurnId: turn.providerTurn.id,
          pending: pendingChildren,
        };
        yield* emit({
          type: "background_work.updated",
          driver: MINIMAX_PROVIDER,
          providerTurnId: turn.providerTurn.id,
          pending: pendingChildren,
        });
        yield* emit(
          failure === null
            ? {
                type: "turn.terminal",
                driver: MINIMAX_PROVIDER,
                providerThreadId: turn.input.providerThread.id,
                providerTurnId: turn.providerTurn.id,
                runOrdinal: turn.input.runOrdinal,
                status,
                failure: null,
                threadDisposition: "reusable",
              }
            : {
                type: "turn.terminal",
                driver: MINIMAX_PROVIDER,
                providerThreadId: turn.input.providerThread.id,
                providerTurnId: turn.providerTurn.id,
                runOrdinal: turn.input.runOrdinal,
                status: "failed",
                failure,
                failureItemOrdinal: turn.nextOrdinal++,
                threadDisposition: "reusable",
              },
        );
        // MiniMax predicts the next message after the turn it belongs to settled,
        // so the run that would show it is remembered here.
        if (status === "completed" && failure === null) {
          settledTurnByNativeSession.set(turn.nativeSessionId, {
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            minimaxTurnId: turn.minimaxTurnId,
          });
        } else {
          settledTurnByNativeSession.delete(turn.nativeSessionId);
        }
      });

      /**
       * A prompt the app-server refused never starts a turn, so nothing arrives on
       * the lifecycle stream to settle it. Without this the run reads as running
       * forever.
       */
      const settleRejectedSend = Effect.fnUntraced(function* (
        turn: ActiveTurn | undefined,
        cause: MiniMaxConnectionError | ProviderAdapter.ProviderAdapterProtocolError,
      ) {
        if (turn === undefined) return;
        yield* settleTurn(
          turn,
          "cancelled",
          makeProviderFailure({
            message: miniMaxFailureMessage(cause.message, activeDataDir),
            class: "provider_error",
          }),
        );
      });

      /** MiniMax's pending permissions are polled; each id is shown once. */
      const pollPermissions = Effect.fnUntraced(function* (turn: ActiveTurn) {
        const result = yield* connection
          .call((value) => Option.getOrUndefined(decodeMiniMaxPermissionRequests(value)), {
            method: "GET",
            path: "/permission/requests",
          })
          .pipe(Effect.orElseSucceed(() => ({ requests: [] as const })));
        for (const permission of result.requests) {
          if (seenPermissionIds.has(permission.request_id)) continue;
          if (
            permission.session_id !== undefined &&
            permission.session_id !== turn.nativeSessionId
          ) {
            continue;
          }
          seenPermissionIds.add(permission.request_id);
          const at = yield* DateTime.now;
          const requestId = yield* idAllocator.allocate
            .runtimeRequest({
              driver: MINIMAX_PROVIDER,
              providerTurnId: turn.providerTurn.id,
              nativeRequestId: permission.request_id,
            })
            .pipe(
              Effect.mapError((cause) => protocolError("Cannot allocate a MiniMax request", cause)),
            );
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurn.id,
            nativeRequestRef: minimaxNativeRef(permission.request_id),
            kind: "permission",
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
            nativeItemRef: minimaxNativeRef(permission.request_id),
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: at,
            completedAt: null,
          };
          const toolName = permission.tool_name ?? "MiniMax Code";
          // `rule_contents` is what the request would add; it stands in for the
          // reason only when the app-server reported none of its own.
          const rules = permission.rule_contents ?? [];
          const reason = permission.reason ?? (rules.length === 0 ? undefined : rules.join("\n"));
          const allowAlwaysSupported = permission.allow_always_supported !== false;
          const options: Array<ProviderApprovalOption> = [
            { decision: "accept", label: "Allow once" },
            ...(allowAlwaysSupported
              ? [{ decision: "acceptAlways" as const, label: "Always allow" }]
              : []),
            { decision: "decline", label: "Deny" },
          ];
          const item: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: minimaxNativeRef(permission.request_id),
            parentItemId: null,
            ordinal: turn.nextOrdinal++,
            status: "waiting",
            title: toolName,
            startedAt: at,
            completedAt: null,
            updatedAt: at,
            type: "approval_request",
            requestId,
            requestKind: "permission",
            ...(permission.tool_description === undefined
              ? {}
              : { prompt: permission.tool_description }),
            ...(reason === undefined ? {} : { reason }),
            options,
          };
          pending.set(requestId, {
            kind: "approval",
            request: runtimeRequest,
            node,
            item,
            nativeRequestId: permission.request_id,
            agentName: permission.agent_name ?? turn.agentName,
            allowAlwaysSupported,
          });
          yield* emit({ type: "node.updated", driver: MINIMAX_PROVIDER, node });
          yield* emit({
            type: "runtime_request.updated",
            driver: MINIMAX_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest,
          });
          yield* emit({ type: "turn_item.updated", driver: MINIMAX_PROVIDER, turnItem: item });
        }
      });

      /** MiniMax asks through its questionnaire routes; each pending request is shown once. */
      const pollQuestions = Effect.fnUntraced(function* (turn: ActiveTurn) {
        const questionnaires = yield* connection
          .call((value) => decodeMiniMaxPendingQuestionnaires(value), {
            method: "GET",
            path: `/agent/${turn.agentName}/questionnaire/pending?session_id=${turn.nativeSessionId}`,
          })
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<MiniMaxQuestionnaire>));
        for (const questionnaire of questionnaires) {
          if (seenQuestionIds.has(questionnaire.id)) continue;
          if (
            questionnaire.sessionId !== undefined &&
            questionnaire.sessionId !== turn.nativeSessionId
          )
            continue;
          if (miniMaxQuestionnaireSettled(questionnaire.status)) continue;
          const questions = miniMaxQuestions(questionnaire);
          if (questions.length === 0) continue;
          seenQuestionIds.add(questionnaire.id);
          const at = yield* DateTime.now;
          const nativeRef = minimaxNativeRef(questionnaire.id);
          const requestId = yield* idAllocator.allocate
            .runtimeRequest({
              driver: MINIMAX_PROVIDER,
              providerTurnId: turn.providerTurn.id,
              nativeRequestId: questionnaire.id,
            })
            .pipe(
              Effect.mapError((cause) => protocolError("Cannot allocate a MiniMax request", cause)),
            );
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurn.id,
            nativeRequestRef: nativeRef,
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
            nativeItemRef: nativeRef,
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
            nativeItemRef: nativeRef,
            parentItemId: null,
            ordinal: turn.nextOrdinal++,
            status: "waiting",
            title: questionnaire.title ?? questions[0]?.header ?? "MiniMax Code",
            startedAt: at,
            completedAt: null,
            updatedAt: at,
            type: "user_input_request",
            requestId,
            questions: [...questions],
          };
          pending.set(requestId, {
            kind: "question",
            request: runtimeRequest,
            node,
            item,
            nativeRequestId: questionnaire.id,
            agentName: questionnaire.agentName ?? turn.agentName,
            questionnaire,
          });
          yield* emit({ type: "node.updated", driver: MINIMAX_PROVIDER, node });
          yield* emit({
            type: "runtime_request.updated",
            driver: MINIMAX_PROVIDER,
            threadId: turn.input.threadId,
            runtimeRequest,
          });
          yield* emit({ type: "turn_item.updated", driver: MINIMAX_PROVIDER, turnItem: item });
        }
      });

      /** Projects one frame from the prompt's own SSE stream. */
      const handleFrame = Effect.fnUntraced(function* (frame: Record<string, unknown>) {
        const turn = active;
        if (turn === undefined) return;
        const at = yield* DateTime.now;
        turn.usage = accumulateMiniMaxUsage(turn.usage, frame, DateTime.formatIso(at));
        // A chunk can carry thinking, text and tool calls at once, so one frame
        // can publish more than one row.
        for (const item of turn.projector.project(projectionContext(turn, at), frame)) {
          yield* emitItem(turn, item);
        }
        // `session_status` is the prompt stream's own terminal.
        if (asString(frame["type"]) !== "session_status") {
          if (active === turn) {
            yield* pollPermissions(turn);
            yield* pollQuestions(turn);
          }
          return;
        }
        const status = asRecord(frame["session_status"]);
        const terminal = minimaxTurnStatus(status?.["type"]);
        if (terminal === "completed") {
          yield* settleTurn(turn, "completed", null);
        } else if (terminal === "failed") {
          yield* settleTurn(
            turn,
            "cancelled",
            makeProviderFailure({
              message: miniMaxFailureMessage(
                asString(status?.["message"]) ?? "MiniMax Code stopped this turn.",
                activeDataDir,
              ),
              class: "provider_error",
            }),
          );
        } else if (terminal === "cancelled" || terminal === "interrupted") {
          yield* settleTurn(turn, terminal === "cancelled" ? "cancelled" : "interrupted", null);
        }
      });

      // The prompt's stream is opened per turn, so it is not forked here.
      const promptStreams = new Set<string>();

      /**
       * MiniMax predicts the next message itself and announces it on `/events`
       * after the turn it belongs to has finished.
       */
      const handlePromptSuggestion = Effect.fnUntraced(function* (frame: Record<string, unknown>) {
        // A running turn means MiniMax already cancelled the pending prediction.
        if (active !== undefined) return;
        const payload = decodeMiniMaxEventPayload(frame);
        const sessionId = asString(payload?.["sessionId"]);
        const text = asString(payload?.["suggestion"])?.trim();
        if (sessionId === undefined || text === undefined) return;
        const settled = settledTurnByNativeSession.get(sessionId);
        if (settled === undefined) return;
        const turnId = asString(payload?.["turnId"]);
        if (
          turnId !== undefined &&
          settled.minimaxTurnId !== undefined &&
          turnId !== settled.minimaxTurnId
        ) {
          return;
        }
        // MiniMax generates on its own setting, so the Labs flag only decides
        // whether T3 offers the text it produced.
        if (!(yield* promptSuggestionsEnabled)) return;
        yield* emit({
          type: "prompt_suggestion.updated",
          driver: MINIMAX_PROVIDER,
          threadId: settled.threadId,
          runId: settled.runId,
          text,
        });
      });

      /** `/events` carries the session lifecycle, which settles a lost turn. */
      const handleEvent = Effect.fnUntraced(function* (event: MiniMaxEvent) {
        if (event.type === MINIMAX_PROMPT_SUGGESTION_EVENT) {
          yield* handlePromptSuggestion(event as unknown as Record<string, unknown>);
          return;
        }
        const turn = active;
        if (turn === undefined) return;
        const lifecycle = decodeMiniMaxLifecycle(
          asRecord(event.payload) ?? (event as unknown as Record<string, unknown>),
        );
        if (lifecycle.sessionId !== undefined && lifecycle.sessionId !== turn.nativeSessionId)
          return;
        if (lifecycle.turnId !== undefined) {
          // A frame for another turn must not settle this one.
          if (turn.minimaxTurnId === undefined) turn.minimaxTurnId = lifecycle.turnId;
          else if (turn.minimaxTurnId !== lifecycle.turnId) return;
        }
        const terminal = minimaxTurnStatus(lifecycle.status);
        if (terminal === "running") return;
        // The prompt stream is authoritative; this only settles a turn whose own
        // terminal frame never arrived.
        if (terminal === "completed") yield* settleTurn(turn, "completed", null);
        else if (terminal === "failed") {
          yield* settleTurn(
            turn,
            "cancelled",
            makeProviderFailure({
              // `session.error` carries the reason; without it the turn only
              // reports that something failed, which is all the reader would see.
              message: lifecycle.error ?? "MiniMax Code stopped this turn because of an error.",
              class: "provider_error",
            }),
          );
        } else if (terminal === "cancelled") yield* settleTurn(turn, "cancelled", null);
      });

      const watchEvents = (tunnel: MiniMaxConnection) =>
        Effect.forkIn(
          tunnel.events.pipe(
            Stream.runForEach(handleEvent),
            // A dead tunnel ends the stream; the scope finalizer reports the session error.
            Effect.ignore,
          ),
          scope,
        );

      // A session T3 opened before channels lives in the desktop app's data
      // directory, which the prepared one does not have. Only a directory T3
      // chose may move: a custom home is the user's own.
      let movedToDesktopDataDir = false;
      const knownSessions = new Set<string>();
      const sessionExists = (nativeSessionId: string) =>
        connection
          .call((value) => (asRecord(value) === undefined ? undefined : true), {
            method: "GET",
            path: `/session/${nativeSessionId}`,
          })
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );

      const moveToDesktopDataDir = Effect.fnUntraced(function* () {
        yield* connection.close.pipe(Effect.ignore);
        connection = yield* launchConnection(launchInput(undefined)).pipe(
          Effect.mapError((cause) =>
            protocolError("MiniMax Code could not reopen its desktop data directory", cause),
          ),
          // The session runtime's own scope owns the reopened process.
          Effect.provideService(Scope.Scope, scope),
        );
        activeDataDir = undefined;
        movedToDesktopDataDir = true;
        knownSessions.clear();
        yield* watchEvents(connection);
      });

      /**
       * The running app-server must have the session, or every call to it fails
       * and the turn never settles. Checking first turns that into an error.
       */
      const resolveSession = Effect.fnUntraced(function* (nativeSessionId: string) {
        if (knownSessions.has(nativeSessionId)) return;
        if (
          !(yield* sessionExists(nativeSessionId)) &&
          preparedDataDir !== undefined &&
          options.settings.homePath.length === 0 &&
          !movedToDesktopDataDir
        ) {
          yield* moveToDesktopDataDir();
        }
        if (!(yield* sessionExists(nativeSessionId))) {
          return yield* protocolError(
            "MiniMax Code has no such session in the data directory it is running with.",
          );
        }
        knownSessions.add(nativeSessionId);
      });

      yield* watchEvents(connection);

      yield* Scope.addFinalizer(
        scope,
        Effect.gen(function* () {
          yield* connection.close.pipe(Effect.ignore);
          yield* Queue.shutdown(events);
        }).pipe(Effect.ignore),
      );

      // `agents[0]` is only the right answer by luck: the app-server may list
      // several agents, and a session created under the wrong one runs in that
      // agent's context. The orchestrator is the one T3 talks to.
      const orchestratorAgentName = Effect.fnUntraced(function* () {
        const listed = yield* connection
          .call((value) => Option.getOrUndefined(decodeMiniMaxAgents(value)), {
            method: "GET",
            path: "/agent",
          })
          .pipe(Effect.orElseSucceed(() => ({ agents: [] })));
        return (
          listed.agents.find((agent) => agent.agent_role === "orchestrator")?.name ??
          listed.agents[0]?.name
        );
      });

      const openSession = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        const existing = args.existingProviderThread;
        const nativeSessionId = existing?.nativeThreadRef?.nativeId;
        if (nativeSessionId !== null && nativeSessionId !== undefined) {
          yield* resolveSession(nativeSessionId);
        }
        // MiniMax keys sessions by agent, so the thread records which agent it runs.
        const agentName =
          (nativeSessionId === null || nativeSessionId === undefined
            ? undefined
            : agentBySession.get(nativeSessionId)) ??
          agentByThread.get(args.threadId) ??
          (yield* orchestratorAgentName()) ??
          DEFAULT_MINIMAX_AGENT;
        const resolvedSessionId =
          nativeSessionId === null || nativeSessionId === undefined
            ? yield* connection
                .call((value) => asString(asRecord(value)?.["session_id"]), {
                  method: "POST",
                  path: `/agent/${agentName}/session`,
                  body: {
                    // `workspace` is silently dropped by the app-server's decoder,
                    // which makes the session fall back to its own default directory.
                    workspace_dir: args.runtimePolicy.cwd ?? cwd,
                    ...(args.title === undefined ? {} : { title: args.title }),
                  },
                })
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError("MiniMax Code could not create a session", cause),
                  ),
                )
            : nativeSessionId;
        if (resolvedSessionId === undefined) {
          return yield* protocolError("MiniMax Code returned no session id");
        }
        agentBySession.set(resolvedSessionId, agentName);
        const at = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread =
          existing === undefined
            ? {
                id: idAllocator.derive.providerThread({
                  driver: MINIMAX_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: resolvedSessionId,
                }),
                driver: MINIMAX_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: minimaxNativeRef(resolvedSessionId),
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
                nativeThreadRef: minimaxNativeRef(resolvedSessionId),
                status: "idle",
                updatedAt: at,
              };
        threads.set(args.threadId, providerThread);
        agentByThread.set(args.threadId, agentName);
        yield* emit({
          type: "provider_thread.updated",
          driver: MINIMAX_PROVIDER,
          providerThread,
        });
        return providerThread;
      });

      /**
       * The app-server reads its config once, when it starts, so a channel model
       * the settings gained since then is one it would refuse. Preparing again
       * writes the current rows; comparing them with the running process's
       * answers whether it has to restart to see them.
       */
      const refreshPreparedLaunch = Effect.fnUntraced(function* () {
        if (options.prepareLaunch === undefined || active !== undefined) return;
        // A process moved to the desktop directory has no channel rows of its
        // own, and restarting it into the prepared one would lose the session.
        if (movedToDesktopDataDir) return;
        // A directory that cannot be written still serves the rows it already
        // has, which is what this process is running with.
        const prepared = yield* options
          .prepareLaunch()
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("minimax.channel-refresh-failed", { cause }).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        if (prepared === undefined) return;
        if (prepared.stamp === launchStamp && prepared.dataDir === activeDataDir) return;
        // Closing is what makes the app-server reread the file; the sessions
        // live on disk, so the new process serves the same ones.
        yield* connection.close.pipe(Effect.ignore);
        connection = yield* launchConnection(launchInput(prepared.dataDir)).pipe(
          Effect.mapError((cause) =>
            protocolError("MiniMax Code could not restart to read its channel models", cause),
          ),
          Effect.provideService(Scope.Scope, scope),
        );
        activeDataDir = prepared.dataDir;
        launchStamp = prepared.stamp;
        knownSessions.clear();
        yield* watchEvents(connection);
      });

      const startTurn = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
        if (nativeSessionId === null || nativeSessionId === undefined) {
          return yield* protocolError("This MiniMax Code thread has no native session");
        }
        yield* refreshPreparedLaunch();
        yield* resolveSession(nativeSessionId);
        // A new turn supersedes whatever the session last completed.
        settledTurnByNativeSession.delete(nativeSessionId);
        const agentName =
          agentBySession.get(nativeSessionId) ??
          agentByThread.get(args.threadId) ??
          DEFAULT_MINIMAX_AGENT;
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
        const nativeTurnId = args.runId;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: MINIMAX_PROVIDER,
            nativeTurnId: `${options.instanceId}:${nativeSessionId}:${nativeTurnId}`,
          }),
          providerThreadId: args.providerThread.id,
          nodeId: args.rootNodeId,
          runAttemptId: args.attemptId,
          nativeTurnRef: minimaxNativeRef(nativeTurnId),
          ordinal: args.providerTurnOrdinal,
          status: "running",
          startedAt: at,
          completedAt: null,
        };
        const turn: ActiveTurn = {
          input: args,
          providerTurn,
          nativeSessionId,
          agentName,
          ordinals: new Map(),
          started: new Map(),
          // Text, thinking and tool calls all accumulate across the turn's
          // frames, so the projector lives exactly as long as the turn.
          projector: makeMiniMaxFrameProjector(),
          nextOrdinal: 0,
          minimaxTurnId: undefined,
          usage: emptyMiniMaxUsageAccumulator(),
        };
        active = turn;
        yield* emit({
          type: "provider_turn.updated",
          driver: MINIMAX_PROVIDER,
          threadId: args.threadId,
          providerTurn,
        });
        yield* emit({
          type: "background_work.updated",
          driver: MINIMAX_PROVIDER,
          providerTurnId: providerTurn.id,
          pending: true,
        });
        reportedBackgroundWork = { providerTurnId: providerTurn.id, pending: true };
        lastOwner = ownerOf(active);
        // `SendMessage` answers with the turn's own SSE stream, so the prompt's
        // frames arrive on the request that started it.
        const channelModels =
          options.resolveChannelModels === undefined ? [] : yield* options.resolveChannelModels();
        const modelRoute = minimaxModelRoute(args.modelSelection, channelModels);
        const streamId = `${nativeSessionId}:${args.runId}`;
        promptStreams.add(streamId);
        // A retry may only repeat a send that produced nothing: once a frame has
        // been projected, the prompt already ran and re-sending would duplicate it.
        let framesSeen = 0;
        yield* Effect.forkIn(
          connection
            .stream({
              method: "POST",
              path: `/session/${nativeSessionId}/message`,
              body: {
                content: text,
                ...(modelRoute === undefined ? {} : { model: modelRoute }),
                ...(args.message.attachments.length === 0
                  ? {}
                  : {
                      attachments: minimaxAttachments(
                        args.message.attachments,
                        providerHost.resolveAttachmentPath,
                      ),
                    }),
              },
            })
            .pipe(
              Stream.tap(() => Effect.sync(() => (framesSeen += 1))),
              Stream.runForEach(handleFrame),
              // The app-server's runtime answers 503 for a moment after the
              // handshake, before the session's Conversation exists.
              Effect.retry({
                schedule: MINIMAX_SEND_RETRY_SCHEDULE,
                times: MINIMAX_SEND_RETRY_TIMES,
                while: (
                  error: MiniMaxConnectionError | ProviderAdapter.ProviderAdapterProtocolError,
                ) =>
                  framesSeen === 0 &&
                  error._tag === "MiniMaxConnectionError" &&
                  error.status === 503,
              }),
              Effect.ensuring(Effect.sync(() => promptStreams.delete(streamId))),
              // A stream that ends without a terminal frame leaves the turn to
              // the lifecycle stream, which settles it. A send that failed never
              // reached that stream, so it settles the turn here.
              Effect.catch((cause) => settleRejectedSend(turn, cause)),
            ),
          scope,
        );
        yield* pollPermissions(active);
        yield* pollQuestions(active);
        // Subagents are not on this stream, so the turn reads the session tree once
        // and then leaves it to the watcher.
        yield* syncSubagents();
        yield* ensureSubagentWatcher();
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: MINIMAX_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        events: Stream.fromQueue(events),
        hasPendingBackgroundWork: Effect.sync(
          () =>
            active !== undefined ||
            [...children.values()].some((child) => !miniMaxSubagentSettled(child.status)),
        ),
        ensureThread: (args) =>
          openSession(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: MINIMAX_PROVIDER,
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
                  driver: MINIMAX_PROVIDER,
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
                  driver: MINIMAX_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: Effect.fn("MiniMaxAdapter.steerTurn")(
          function* (args) {
            const turn = active;
            if (turn === undefined || turn.providerTurn.id !== args.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver: MINIMAX_PROVIDER,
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
            // `/steer` only accepts a queue item id: the text has to be queued
            // first, and the steer then claims that item into the running turn.
            const queueRequestId = yield* randomUuidV4;
            const queueChannelModels =
              options.resolveChannelModels === undefined
                ? []
                : yield* options.resolveChannelModels();
            const queueModelRoute = minimaxModelRoute(args.modelSelection, queueChannelModels);
            const queueItemId = yield* connection
              .call((value) => asString(asRecord(value)?.["item_id"]), {
                method: "POST",
                path: `/session/${turn.nativeSessionId}/queue`,
                body: {
                  content: text,
                  client_request_id: queueRequestId,
                  ...(queueModelRoute === undefined ? {} : { model: queueModelRoute }),
                  ...(args.message.attachments.length === 0
                    ? {}
                    : {
                        attachments: minimaxAttachments(
                          args.message.attachments,
                          providerHost.resolveAttachmentPath,
                        ),
                      }),
                },
              })
              .pipe(
                Effect.mapError((cause) =>
                  protocolError("MiniMax Code could not queue the steered message", cause),
                ),
              );
            if (queueItemId === undefined) {
              return yield* protocolError("MiniMax Code queued the message without an item id");
            }
            const steered = yield* connection
              .call((value) => value, {
                method: "POST",
                path: `/session/${turn.nativeSessionId}/steer`,
                body: { queue_item_id: queueItemId },
              })
              .pipe(
                Effect.mapError((cause) => protocolError("MiniMax Code could not steer", cause)),
              );
            if (asRecord(steered)?.["success"] !== true) {
              return yield* protocolError("MiniMax Code did not steer the queued message", steered);
            }
            yield* emit({
              type: "steer.updated",
              driver: MINIMAX_PROVIDER,
              threadId: args.threadId,
              runId: args.runId,
              messageId: args.message.messageId,
              status: "completed",
            });
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterSteerDeclinedError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: MINIMAX_PROVIDER,
                      providerThreadId: args.providerThread.id,
                      providerTurnId: args.providerTurnId,
                      cause,
                    }),
              ),
            ),
        ),
        interruptTurn: Effect.fn("MiniMaxAdapter.interruptTurn")(
          function* (args) {
            const nativeSessionId = args.providerThread.nativeThreadRef?.nativeId;
            if (nativeSessionId === null || nativeSessionId === undefined) {
              return yield* protocolError("This MiniMax Code thread has no native session");
            }
            // The turn settles either way: an app-server that cannot be reached
            // still has to release the turn, or the thread stays running forever.
            yield* connection
              .call(() => true, {
                method: "POST",
                path: `/session/${nativeSessionId}/abort`,
                body: {},
              })
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("minimax.abort-failed", { nativeSessionId, cause }),
                ),
              );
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
                    driver: MINIMAX_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("MiniMaxAdapter.respondToRuntimeRequest")(
          function* (args) {
            const entry = pending.get(args.requestId);
            if (entry === undefined) {
              return yield* protocolError("This MiniMax Code request is no longer pending");
            }
            if (entry.kind === "question") {
              const answered = yield* connection
                .call((value) => value, {
                  method: "POST",
                  path: `/agent/${entry.agentName}/questionnaire/${entry.nativeRequestId}/reply`,
                  body: miniMaxQuestionnaireReply({
                    questionnaire: entry.questionnaire,
                    answers: args.answers,
                  }),
                })
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError("MiniMax Code rejected the answer", cause),
                  ),
                );
              // An answer the app-server did not apply must stay pending, or the
              // turn waits on a question the user thinks they answered.
              if (asRecord(answered)?.["ok"] !== true) {
                return yield* protocolError("MiniMax Code did not apply the answer", answered);
              }
              pending.delete(args.requestId);
              const answeredAt = yield* DateTime.now;
              yield* emit({
                type: "runtime_request.updated",
                driver: MINIMAX_PROVIDER,
                threadId: active?.input.threadId ?? input.threadId,
                runtimeRequest: {
                  ...entry.request,
                  status: "resolved",
                  resolvedAt: answeredAt,
                  ...(args.answers === undefined ? {} : { answers: args.answers }),
                },
              });
              return;
            }
            if (args.decision === undefined) {
              return yield* protocolError(
                "This MiniMax Code permission request needs an approval decision",
              );
            }
            const answered = yield* connection
              .call((value) => value, {
                method: "POST",
                path: `/agent/${entry.agentName}/permission/${entry.nativeRequestId}/reply`,
                body: {
                  reply: minimaxApprovalReply(args.decision, entry.allowAlwaysSupported),
                  ...(args.feedback === undefined ? {} : { message: args.feedback }),
                },
              })
              .pipe(
                Effect.mapError((cause) =>
                  protocolError("MiniMax Code rejected the answer", cause),
                ),
              );
            // A reply the app-server did not process must stay pending, or the
            // turn keeps waiting on an answer the user thinks they gave.
            if (asRecord(answered)?.["success"] !== true) {
              return yield* protocolError("MiniMax Code did not apply the answer", answered);
            }
            pending.delete(args.requestId);
            const at = yield* DateTime.now;
            yield* emit({
              type: "runtime_request.updated",
              driver: MINIMAX_PROVIDER,
              threadId: active?.input.threadId ?? input.threadId,
              runtimeRequest: {
                ...entry.request,
                status: "resolved",
                resolvedAt: at,
                ...(args.decision === undefined ? {} : { decision: args.decision }),
                ...(args.feedback === undefined ? {} : { feedback: args.feedback }),
              },
            });
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: MINIMAX_PROVIDER,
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
              return yield* protocolError("This MiniMax Code thread has no native session");
            }
            const payload = yield* connection
              .call((value) => value, {
                method: "GET",
                path: `/session/${nativeSessionId}`,
              })
              .pipe(
                Effect.mapError((cause) =>
                  protocolError("MiniMax Code could not read the session", cause),
                ),
              );
            return {
              providerThread: args.providerThread,
              messages: [],
              runtimeRequests: [...pending.values()].map((entry) => entry.request),
              providerPayload: payload,
            };
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: MINIMAX_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        // oxlint-disable-next-line t3code/prefer-effect-fn -- inline runtime field, not a reusable function
        rollbackThread: (args) =>
          Effect.gen(function* () {
            if (active !== undefined) {
              return yield* protocolError(
                `MiniMax Code cannot roll back thread ${args.providerThread.id} while a turn is running`,
              );
            }
            // MiniMax has no way to truncate a session, so the rollback opens a
            // fresh one; the turns that survive replay into it as a handoff.
            const agentName = (yield* orchestratorAgentName()) ?? DEFAULT_MINIMAX_AGENT;
            const nativeSessionId = yield* connection
              .call((value) => asString(asRecord(value)?.["session_id"]), {
                method: "POST",
                path: `/agent/${agentName}/session`,
                body: { workspace_dir: cwd },
              })
              .pipe(
                Effect.mapError((cause) =>
                  protocolError("MiniMax Code could not open the rolled-back session", cause),
                ),
              );
            if (nativeSessionId === undefined) {
              return yield* protocolError("MiniMax Code returned no session id");
            }
            agentBySession.set(nativeSessionId, agentName);
            knownSessions.add(nativeSessionId);
            const at = yield* DateTime.now;
            return {
              providerThread: {
                ...args.providerThread,
                nativeThreadRef: minimaxNativeRef(nativeSessionId),
                nativeConversationHeadRef: null,
                status: "idle" as const,
                updatedAt: at,
              },
              messages: [],
              runtimeRequests: [...pending.values()].map((entry) => entry.request),
            };
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: MINIMAX_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  checkpointId: args.target.checkpointId,
                  cause,
                }),
            ),
          ),
        // oxlint-disable-next-line t3code/prefer-effect-fn -- inline runtime field, not a reusable function
        forkThread: (args) =>
          Effect.gen(function* () {
            const nativeSessionId = args.sourceProviderThread.nativeThreadRef?.nativeId;
            if (nativeSessionId === null || nativeSessionId === undefined) {
              return yield* protocolError("This MiniMax Code thread has no native session");
            }
            // `client_request_id` is the fork's idempotency key and both booleans
            // are required bindings; T3 owns worktrees, so MiniMax creates none.
            const forkRequestId = yield* randomUuidV4;
            const forkedSessionId = yield* connection
              .call((value) => asString(asRecord(asRecord(value)?.["session"])?.["session_id"]), {
                method: "POST",
                path: `/session/${nativeSessionId}/fork`,
                body: {
                  client_request_id: forkRequestId,
                  use_suggested_title: true,
                  create_isolated_worktree: false,
                },
              })
              .pipe(
                Effect.mapError((cause) => protocolError("MiniMax Code could not fork", cause)),
              );
            if (forkedSessionId === undefined) {
              return yield* protocolError("MiniMax Code returned no forked session id");
            }
            const at = yield* DateTime.now;
            const providerThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({
                driver: MINIMAX_PROVIDER,
                providerInstanceId: options.instanceId,
                nativeThreadId: forkedSessionId,
              }),
              driver: MINIMAX_PROVIDER,
              providerInstanceId: options.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: args.targetThreadId,
              ownerNodeId: args.ownerNodeId ?? null,
              nativeThreadRef: minimaxNativeRef(forkedSessionId),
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
                  driver: MINIMAX_PROVIDER,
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

export const makeMiniMaxAdapterV2Driver = (): ProviderAdapterDriver<
  MiniMaxSettings,
  MiniMaxAdapterV2DriverEnv
> => ({
  driverKind: MINIMAX_PROVIDER,
  configSchema: MiniMaxSettings,
  defaultConfig: () => decodeMiniMaxSettings({}),
  create: Effect.fn("MiniMaxAdapterV2Driver.create")(function* (
    input: ProviderAdapterDriverCreateInput<MiniMaxSettings>,
  ) {
    const processEnv = yield* mergeProviderInstanceEnvironment(input.environment);
    // The data directory is an environment concern the CLI reads, not a launch arg.
    const launchEnv =
      input.config.homePath.length === 0
        ? processEnv
        : { ...processEnv, MINIMAX_DATA_DIR: input.config.homePath };
    return yield* makeMiniMaxAdapterV2({
      instanceId: input.instanceId,
      settings: { ...input.config, enabled: input.enabled },
      environment: launchEnv,
    });
  }),
});
