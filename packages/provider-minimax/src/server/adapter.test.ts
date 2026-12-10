import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ChannelId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

import { MiniMaxSettings } from "../settings.ts";
import { makeMiniMaxAdapterV2 } from "./adapter.ts";
import { MiniMaxConnectionError, type MiniMaxConnection } from "./connection.ts";
import type { MiniMaxEvent } from "./protocol.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const INSTANCE_ID = ProviderInstanceId.make("minimaxCode");
const THREAD_ID = ThreadId.make("thread-minimax-test");
const SESSION_ID = ProviderSessionId.make("provider-session-minimax-test");
const NATIVE_SESSION_ID = "native-session-1";
const PROJECT_CWD = "/tmp/minimax-project";

const SETTINGS = Schema.decodeSync(MiniMaxSettings)({ enabled: true });

const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: PROJECT_CWD,
});

const modelSelection: ModelSelection = { instanceId: INSTANCE_ID, model: "default" };

interface RecordedCall {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/**
 * A connection that answers from a table and records every tunneled call, so
 * each request body the adapter builds can be asserted without a real CLI.
 */
const makeFakeConnection = (
  respond: (method: string, path: string) => unknown,
  calls: Array<RecordedCall>,
  events: Stream.Stream<MiniMaxEvent> = Stream.empty,
  send: (request: {
    readonly method: string;
    readonly path: string;
    readonly body?: unknown;
  }) => Stream.Stream<Record<string, unknown>, MiniMaxConnectionError> = () => Stream.empty,
): MiniMaxConnection => ({
  initialize: { protocolVersion: 1 },
  version: "0.7.4",
  call: (decode, request) =>
    Effect.gen(function* () {
      calls.push({ method: request.method, path: request.path, body: request.body });
      const decoded = decode(respond(request.method, request.path));
      if (decoded === undefined) {
        return yield* new MiniMaxConnectionError({
          detail: `No fake answer for ${request.method} ${request.path}`,
        });
      }
      return decoded;
    }),
  events,
  stream: (request) => {
    calls.push({ method: request.method, path: request.path, body: request.body });
    return send(request);
  },
  close: Effect.void,
});

const defaultResponses = (overrides: Record<string, unknown> = {}) => {
  const table: Record<string, unknown> = {
    "GET /agent": {
      agents: [
        { name: "worker", agent_role: "subagent" },
        { name: "mavis", agent_role: "orchestrator" },
      ],
    },
    [`POST /agent/mavis/session`]: { session_id: NATIVE_SESSION_ID },
    "GET /permission/requests": { requests: [] },
    [`GET /session/${NATIVE_SESSION_ID}`]: { session_id: NATIVE_SESSION_ID },
    ...overrides,
  };
  return (method: string, path: string) => table[`${method} ${path}`];
};

const openRuntime = Effect.fnUntraced(function* (
  respond: (method: string, path: string) => unknown,
  options: {
    readonly events?: Stream.Stream<MiniMaxEvent>;
    readonly promptSuggestions?: boolean;
    readonly send?: (request: {
      readonly method: string;
      readonly path: string;
      readonly body?: unknown;
    }) => Stream.Stream<Record<string, unknown>, MiniMaxConnectionError>;
  } = {},
) {
  const calls: Array<RecordedCall> = [];
  const adapter = yield* makeMiniMaxAdapterV2({
    instanceId: INSTANCE_ID,
    settings: SETTINGS,
    environment: {},
    makeConnection: (() =>
      Effect.succeed(
        makeFakeConnection(
          respond,
          calls,
          options.events ?? Stream.empty,
          options.send ?? (() => Stream.empty),
        ),
      )) as never,
  });
  const runtime = yield* adapter.openSession({
    threadId: THREAD_ID,
    providerSessionId: SESSION_ID,
    modelSelection,
    runtimePolicy,
    promptSuggestions: Effect.succeed(options.promptSuggestions === true),
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );
  const takeEvent = <A extends ProviderAdapter.ProviderAdapterV2Event["type"]>(type: A) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(emitted);
        if (event.type === type) {
          return event as Extract<ProviderAdapter.ProviderAdapterV2Event, { type: A }>;
        }
      }
    });
  /** Everything up to the first event of `type`, so a test can prove one never arrived. */
  const takeEventsUntil = <A extends ProviderAdapter.ProviderAdapterV2Event["type"]>(type: A) =>
    Effect.gen(function* () {
      const drained: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(emitted);
        drained.push(event);
        if (event.type === type) return drained;
      }
    });
  return { runtime, calls, takeEvent, takeEventsUntil };
});

const ensureThread = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
  runtime.ensureThread({ threadId: THREAD_ID, modelSelection, runtimePolicy });

const makeAppThread = Effect.fnUntraced(function* () {
  const now = yield* DateTime.now;
  return {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: "project:fixture:minimax" as OrchestrationV2AppThread["projectId"],
    title: "MiniMax test thread",
    providerInstanceId: INSTANCE_ID,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  } satisfies OrchestrationV2AppThread;
});

const startTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  providerThread: OrchestrationV2ProviderThread,
  attachments: ReadonlyArray<ChatAttachment> = [],
) {
  const appThread = yield* makeAppThread();
  const runId = RunId.make("run:minimax:1");
  yield* runtime.startTurn({
    appThread,
    threadId: THREAD_ID,
    runId,
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("run-attempt:minimax:1"),
    rootNodeId: NodeId.make("node:minimax:root"),
    providerThread,
    message: {
      messageId: "message:minimax:1" as never,
      text: "Hello MiniMax",
      attachments,
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy,
  });
  return { runId };
});

const callFor = (calls: ReadonlyArray<RecordedCall>, method: string, path: string) =>
  calls.find((call) => call.method === method && call.path === path);

const imageAttachment: ChatAttachment = {
  type: "image",
  id: "att-image-1",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 12,
};

const fileAttachment: ChatAttachment = {
  type: "file",
  id: "att-file-1",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 34,
};

describe("MiniMaxAdapterV2 session creation", () => {
  it.effect("creates the session under the orchestrator agent, not agents[0]", () =>
    Effect.gen(function* () {
      const { runtime, calls } = yield* openRuntime(defaultResponses());
      yield* ensureThread(runtime);
      expect(callFor(calls, "POST", "/agent/mavis/session")).toBeDefined();
      expect(callFor(calls, "POST", "/agent/worker/session")).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends workspace_dir, because the app-server drops workspace", () =>
    Effect.gen(function* () {
      const { runtime, calls } = yield* openRuntime(defaultResponses());
      yield* ensureThread(runtime);
      const create = callFor(calls, "POST", "/agent/mavis/session");
      const body = create?.body as Record<string, unknown> | undefined;
      expect(body).toEqual({ workspace_dir: PROJECT_CWD });
      expect(body?.["workspace"]).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // MiniMax cannot truncate a session, so a rollback replaces it and the kept
  // turns replay into the replacement as a handoff.
  it.effect("rolls back into a fresh native session", () =>
    Effect.gen(function* () {
      const { runtime, calls } = yield* openRuntime(
        defaultResponses({ "POST /agent/mavis/session": { session_id: "native-session-2" } }),
      );
      const providerThread = yield* ensureThread(runtime);
      const snapshot = yield* runtime.rollbackThread({
        providerThread,
        target: {
          type: "provider_turn",
          providerTurn: {
            id: "provider-turn:rollback" as never,
            providerThreadId: providerThread.id,
            nodeId: NodeId.make("node:minimax:rollback"),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: yield* DateTime.now,
            completedAt: null,
          },
          checkpointId: "checkpoint:rollback" as never,
          appRunOrdinal: 1,
        },
        providerThreadTurns: [],
      });
      expect(snapshot.providerThread.nativeThreadRef?.nativeId).toBe("native-session-2");
      expect(snapshot.providerThread.status).toBe("idle");
      expect(snapshot.messages).toEqual([]);
      expect(callFor(calls, "POST", "/agent/mavis/session")).toBeDefined();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 model routing", () => {
  const sendWith = Effect.fnUntraced(function* (selection: ModelSelection) {
    const { runtime, calls } = yield* openRuntime(defaultResponses());
    const providerThread = yield* ensureThread(runtime);
    const appThread = yield* makeAppThread();
    yield* runtime.startTurn({
      appThread,
      threadId: THREAD_ID,
      runId: RunId.make("run:minimax:model"),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make("run-attempt:minimax:model"),
      rootNodeId: NodeId.make("node:minimax:root"),
      providerThread,
      message: {
        messageId: "message:minimax:model" as never,
        text: "Hello MiniMax",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
      modelSelection: selection,
      runtimePolicy,
    });
    const send = callFor(calls, "POST", `/session/${NATIVE_SESSION_ID}/message`);
    return (send?.body ?? {}) as Record<string, unknown>;
  });

  it.effect("sends no model for the default sentinel, so the app-server picks", () =>
    Effect.gen(function* () {
      const body = yield* sendWith({ instanceId: INSTANCE_ID, model: "default" });
      expect(body["model"]).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends the picked effort and context window with the channel and variant", () =>
    Effect.gen(function* () {
      const body = yield* sendWith({
        instanceId: INSTANCE_ID,
        model: "MiniMax-M3.1-Flash:thinking@minimax",
        options: [
          { id: "effort", value: "low" },
          { id: "contextWindow", value: "1000000" },
        ],
      });
      expect(body["model"]).toEqual({
        provider_id: "minimax",
        model_id: "MiniMax-M3.1-Flash",
        variant: "thinking",
        thinking: { effort: "low" },
        context_limit: 1000000,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 rejected sends", () => {
  // `Stream.fromEffect` re-runs on every retry, so the attempts are the effect's,
  // not the one `stream(...)` construction.
  const refuseWith = (status: number, attempts: Array<number>) => () =>
    Stream.fromEffect(
      Effect.sync(() => attempts.push(status)).pipe(
        Effect.andThen(
          Effect.fail(new MiniMaxConnectionError({ detail: "conversation-unavailable", status })),
        ),
      ),
    );

  it.effect("settles the turn as failed when the app-server refuses the prompt", () =>
    Effect.gen(function* () {
      const attempts: Array<number> = [];
      const { runtime, takeEvent } = yield* openRuntime(defaultResponses(), {
        send: refuseWith(500, attempts),
      });
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const terminal = yield* takeEvent("turn.terminal");
      expect(terminal.status).toBe("failed");
      expect(terminal.failure?.message).toContain("conversation-unavailable");
      expect(attempts).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // The official models resolve their bearer from the Desktop app's profile, so
  // an instance with its own data directory gets this instead of a bare
  // resolver message.
  it.effect("explains a managed sign-in the profile does not have", () =>
    Effect.gen(function* () {
      const { runtime, takeEvent } = yield* openRuntime(defaultResponses(), {
        send: () =>
          Stream.make({
            type: "session_status",
            session_status: {
              type: "error",
              message:
                'LocalModelResolver: managed OAuth bearer is not synced for provider "minimax".',
            },
          }),
      });
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const terminal = yield* takeEvent("turn.terminal");
      expect(terminal.status).toBe("failed");
      expect(terminal.failure?.message).toContain("mcode login");
      expect(terminal.failure?.message).not.toContain("LocalModelResolver");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Real time: the 503 retry sleeps, and `it.live` runs that clock.
  it.live("retries the 503 a starting runtime answers, then reports the failure", () =>
    Effect.gen(function* () {
      const attempts: Array<number> = [];
      const { runtime, takeEvent } = yield* openRuntime(defaultResponses(), {
        send: refuseWith(503, attempts),
      });
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const terminal = yield* takeEvent("turn.terminal");
      expect(terminal.status).toBe("failed");
      expect(attempts).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 attachments", () => {
  it.effect("sends the meta/local attachment shape the app-server accepts", () =>
    Effect.gen(function* () {
      const { runtime, calls } = yield* openRuntime(defaultResponses());
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread, [imageAttachment, fileAttachment]);
      const send = callFor(calls, "POST", `/session/${NATIVE_SESSION_ID}/message`);
      const sendBody = send?.body as { attachments: ReadonlyArray<unknown> } | undefined;
      const attachments = sendBody?.attachments ?? [];
      expect(attachments).toHaveLength(2);
      expect(attachments[0]).toMatchObject({
        meta: {
          attachment_type: "image",
          file_name: "shot.png",
          mime_type: "image/png",
          size_bytes: 12,
        },
      });
      expect(attachments[1]).toMatchObject({
        meta: {
          attachment_type: "file",
          file_name: "notes.txt",
          mime_type: "text/plain",
          size_bytes: 34,
        },
      });
      for (const attachment of attachments as ReadonlyArray<{ local: { file_path: unknown } }>) {
        expect(typeof attachment.local.file_path).toBe("string");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 steering", () => {
  it.effect("queues the message first and steers by queue item id alone", () =>
    Effect.gen(function* () {
      const { runtime, calls, takeEvent } = yield* openRuntime(
        defaultResponses({
          [`POST /session/${NATIVE_SESSION_ID}/queue`]: { item_id: "queue-1" },
          [`POST /session/${NATIVE_SESSION_ID}/steer`]: { success: true },
        }),
      );
      const providerThread = yield* ensureThread(runtime);
      const { runId } = yield* startTurn(runtime, providerThread);
      const turnEvent = yield* takeEvent("provider_turn.updated");
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId,
        providerThread,
        providerTurnId: turnEvent.providerTurn.id,
        message: {
          messageId: "message:minimax:steer" as never,
          text: "actually, do this",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      const queue = callFor(calls, "POST", `/session/${NATIVE_SESSION_ID}/queue`);
      const steer = callFor(calls, "POST", `/session/${NATIVE_SESSION_ID}/steer`);
      const queueBody = queue?.body as { content: string; client_request_id: unknown } | undefined;
      expect(queueBody).toMatchObject({ content: "actually, do this" });
      expect(typeof queueBody?.client_request_id).toBe("string");
      expect(steer?.body).toEqual({ queue_item_id: "queue-1" });
      const steered = yield* takeEvent("steer.updated");
      expect(steered.status).toBe("completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails the steer when the app-server did not claim the queue item", () =>
    Effect.gen(function* () {
      const { runtime, takeEvent } = yield* openRuntime(
        defaultResponses({
          [`POST /session/${NATIVE_SESSION_ID}/queue`]: { item_id: "queue-1" },
          [`POST /session/${NATIVE_SESSION_ID}/steer`]: { success: false },
        }),
      );
      const providerThread = yield* ensureThread(runtime);
      const { runId } = yield* startTurn(runtime, providerThread);
      const turnEvent = yield* takeEvent("provider_turn.updated");
      const exit = yield* runtime
        .steerTurn({
          threadId: THREAD_ID,
          runId,
          providerThread,
          providerTurnId: turnEvent.providerTurn.id,
          message: {
            messageId: "message:minimax:steer" as never,
            text: "actually, do this",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 permissions", () => {
  const pendingPermission = {
    request_id: "permission-1",
    agent_name: "mavis",
    session_id: NATIVE_SESSION_ID,
    tool_name: "Bash",
    rule_contents: ["Bash(rm -rf /)"],
    tool_description: "Run a shell command",
    reason: "The command deletes files",
    allow_always_supported: true,
  };

  const withPermission = Effect.fnUntraced(function* (
    reply: unknown,
    permission: Record<string, unknown> = pendingPermission,
  ) {
    const { runtime, calls, takeEvent } = yield* openRuntime(
      defaultResponses({
        "GET /permission/requests": { requests: [permission] },
        [`POST /agent/mavis/permission/permission-1/reply`]: reply,
      }),
    );
    const providerThread = yield* ensureThread(runtime);
    yield* startTurn(runtime, providerThread);
    const request = yield* takeEvent("runtime_request.updated");
    const item = yield* takeEvent("turn_item.updated");
    return { runtime, calls, requestId: request.runtimeRequest.id, item };
  });

  it.effect("shows the tool description, reason and approval options", () =>
    Effect.gen(function* () {
      const { item } = yield* withPermission({ success: true });
      const turnItem = item.turnItem as Extract<
        OrchestrationV2TurnItem,
        { type: "approval_request" }
      >;
      expect(turnItem.title).toBe("Bash");
      expect(turnItem.prompt).toBe("Run a shell command");
      expect(turnItem.reason).toBe("The command deletes files");
      expect(turnItem.options?.map((option) => option.decision)).toEqual([
        "accept",
        "acceptAlways",
        "decline",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("falls back to the rule contents when the request carries no reason", () =>
    Effect.gen(function* () {
      const { item } = yield* withPermission(
        { success: true },
        {
          ...pendingPermission,
          reason: undefined,
        },
      );
      const turnItem = item.turnItem as Extract<
        OrchestrationV2TurnItem,
        { type: "approval_request" }
      >;
      expect(turnItem.reason).toBe("Bash(rm -rf /)");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    ["accept", 0],
    ["acceptAlways", 1],
    ["decline", 2],
    ["cancel", 2],
  ] as const)("answers %s with the numeric reply %i", ([decision, reply]) =>
    Effect.gen(function* () {
      const { runtime, calls, requestId } = yield* withPermission({ success: true });
      yield* runtime.respondToRuntimeRequest({ requestId, decision });
      const answered = callFor(calls, "POST", "/agent/mavis/permission/permission-1/reply");
      expect(answered?.body).toEqual({ reply });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("downgrades always-allow when the tool cannot be remembered", () =>
    Effect.gen(function* () {
      const { runtime, calls, requestId } = yield* withPermission(
        { success: true },
        {
          ...pendingPermission,
          allow_always_supported: false,
        },
      );
      yield* runtime.respondToRuntimeRequest({ requestId, decision: "acceptAlways" });
      const answered = callFor(calls, "POST", "/agent/mavis/permission/permission-1/reply");
      expect(answered?.body).toEqual({ reply: 0 });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends the feedback as message, not feedback", () =>
    Effect.gen(function* () {
      const { runtime, calls, requestId } = yield* withPermission({ success: true });
      yield* runtime.respondToRuntimeRequest({
        requestId,
        decision: "decline",
        feedback: "use a safer command",
      });
      const answered = callFor(calls, "POST", "/agent/mavis/permission/permission-1/reply");
      expect(answered?.body).toEqual({ reply: 2, message: "use a safer command" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the request pending when the app-server did not apply the reply", () =>
    Effect.gen(function* () {
      const { runtime, requestId } = yield* withPermission({ success: false });
      const exit = yield* runtime
        .respondToRuntimeRequest({ requestId, decision: "accept" })
        .pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
      const snapshot = yield* runtime.readThreadSnapshot({
        providerThread: yield* ensureThread(runtime),
      });
      expect(snapshot.runtimeRequests.map((entry) => entry.id)).toContain(requestId);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses a reply that carries no decision", () =>
    Effect.gen(function* () {
      const { runtime, calls, requestId } = yield* withPermission({ success: true });
      const exit = yield* runtime.respondToRuntimeRequest({ requestId }).pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
      expect(callFor(calls, "POST", "/agent/mavis/permission/permission-1/reply")).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 fork", () => {
  it.effect("sends the required fork bindings and reads the forked session id", () =>
    Effect.gen(function* () {
      const { runtime, calls } = yield* openRuntime(
        defaultResponses({
          [`POST /session/${NATIVE_SESSION_ID}/fork`]: {
            session: { session_id: "forked-session-1" },
          },
        }),
      );
      const providerThread = yield* ensureThread(runtime);
      const forked = yield* runtime.forkThread({
        sourceProviderThread: providerThread,
        targetThreadId: ThreadId.make("thread-minimax-fork"),
      });
      const fork = callFor(calls, "POST", `/session/${NATIVE_SESSION_ID}/fork`);
      expect(fork?.body).toMatchObject({
        use_suggested_title: true,
        create_isolated_worktree: false,
      });
      const forkBody = fork?.body as { client_request_id: unknown } | undefined;
      expect(typeof forkBody?.client_request_id).toBe("string");
      expect(forked.nativeThreadRef?.nativeId).toBe("forked-session-1");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 channel data directory", () => {
  it.effect("prepares the data directory before launching the app-server", () =>
    Effect.gen(function* () {
      const launches: Array<{
        environment: NodeJS.ProcessEnv;
        dataDir: string | undefined;
      }> = [];
      let prepared = 0;
      const adapter = yield* makeMiniMaxAdapterV2({
        instanceId: INSTANCE_ID,
        settings: SETTINGS,
        environment: { EXISTING: "1" },
        prepareLaunch: () =>
          Effect.sync(() => {
            prepared += 1;
            return { dataDir: "/state/minimax/instance" };
          }),
        makeConnection: ((input: {
          environment: NodeJS.ProcessEnv;
          dataDir?: string | undefined;
        }) => {
          launches.push({ environment: input.environment, dataDir: input.dataDir });
          return Effect.succeed(makeFakeConnection(defaultResponses(), []));
        }) as never,
      });
      yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection,
        runtimePolicy,
      });
      expect(prepared).toBe(1);
      expect(launches).toHaveLength(1);
      expect(launches[0]?.dataDir).toBe("/state/minimax/instance");
      expect(launches[0]?.environment["MINIMAX_DATA_DIR"]).toBe("/state/minimax/instance");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("restarts the app-server when the channel rows it started from changed", () =>
    Effect.gen(function* () {
      const launches: Array<string | undefined> = [];
      let stamp = "rows-a";
      const adapter = yield* makeMiniMaxAdapterV2({
        instanceId: INSTANCE_ID,
        settings: SETTINGS,
        environment: {},
        prepareLaunch: () => Effect.succeed({ dataDir: "/state/minimax/instance", stamp }),
        makeConnection: ((input: { dataDir?: string | undefined }) => {
          launches.push(input.dataDir);
          return Effect.succeed(
            makeFakeConnection(
              defaultResponses(),
              [],
              Stream.empty,
              // Each turn settles itself, so the next one can start.
              () =>
                Stream.make({
                  type: "session_status",
                  session_status: { type: "error", message: "settled" },
                }),
            ),
          );
        }) as never,
      });
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection,
        runtimePolicy,
      });
      const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(emitted, event)),
        Effect.forkScoped,
      );
      const settle = Effect.gen(function* () {
        while ((yield* Queue.take(emitted)).type !== "turn.terminal") {
          // Drain until the turn reports its terminal.
        }
      });
      const providerThread = yield* ensureThread(runtime);

      yield* startTurn(runtime, providerThread);
      yield* settle;
      expect(launches).toHaveLength(1);

      stamp = "rows-b";
      yield* startTurn(runtime, providerThread);
      yield* settle;
      // The process reads its config once, so the new rows need a new one.
      expect(launches).toEqual(["/state/minimax/instance", "/state/minimax/instance"]);

      yield* startTurn(runtime, providerThread);
      yield* settle;
      expect(launches).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 channel routing", () => {
  it.effect("routes a channel row to the provider T3 injected", () =>
    Effect.gen(function* () {
      const calls: Array<RecordedCall> = [];
      const adapter = yield* makeMiniMaxAdapterV2({
        instanceId: INSTANCE_ID,
        settings: SETTINGS,
        environment: {},
        resolveChannelModels: () =>
          Effect.succeed([
            {
              channelId: ChannelId.make("nas33"),
              modelId: "qwen4-35b-a3b",
              slug: "qwen4-35b-a3b@nas33",
            },
          ]),
        makeConnection: (() =>
          Effect.succeed(makeFakeConnection(defaultResponses(), calls))) as never,
      });
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* ensureThread(runtime);
      yield* runtime.startTurn({
        appThread: yield* makeAppThread(),
        threadId: THREAD_ID,
        runId: RunId.make("run:minimax:channel"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("run-attempt:minimax:channel"),
        rootNodeId: NodeId.make("node:minimax:root"),
        providerThread,
        message: {
          messageId: "message:minimax:channel" as never,
          text: "Hello channel",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: {
          instanceId: INSTANCE_ID,
          model: "qwen4-35b-a3b@nas33",
          options: [{ id: "effort", value: "high" }],
        },
        runtimePolicy,
      });
      const send = callFor(calls, "POST", `/session/${NATIVE_SESSION_ID}/message`);
      const body = send?.body as Record<string, unknown> | undefined;
      expect(body?.["model"]).toEqual({
        provider_id: "custom_provider:t3-nas33",
        model_id: "qwen4-35b-a3b",
        thinking: { effort: "high" },
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 session data directory", () => {
  const SESSION_GET = `GET /session/${NATIVE_SESSION_ID}`;
  const SESSION_ABORT = `POST /session/${NATIVE_SESSION_ID}/abort`;

  const openAdapter = Effect.fnUntraced(function* (
    failing: (launch: number) => ReadonlySet<string>,
  ) {
    const calls: Array<RecordedCall> = [];
    const launches: Array<string | undefined> = [];
    let launch = 0;
    const adapter = yield* makeMiniMaxAdapterV2({
      instanceId: INSTANCE_ID,
      settings: SETTINGS,
      environment: {},
      prepareLaunch: () => Effect.succeed({ dataDir: "/state/minimax/instance" }),
      makeConnection: ((input: { dataDir?: string | undefined }) => {
        launch += 1;
        launches.push(input.dataDir);
        const broken = failing(launch);
        const fake = makeFakeConnection(defaultResponses(), calls);
        const connection: MiniMaxConnection = {
          ...fake,
          call: (decode, request) =>
            broken.has(`${request.method} ${request.path}`)
              ? Effect.fail(new MiniMaxConnectionError({ detail: "no such session" }))
              : fake.call(decode, request),
        };
        return Effect.succeed(connection);
      }) as never,
    });
    const runtime = yield* adapter.openSession({
      threadId: THREAD_ID,
      providerSessionId: SESSION_ID,
      modelSelection,
      runtimePolicy,
    });
    return { runtime, calls, launches };
  });

  it.effect("reopens the desktop data directory for a session the prepared one lacks", () =>
    Effect.gen(function* () {
      const { runtime, launches } = yield* openAdapter((launch) =>
        launch === 1 ? new Set([SESSION_GET]) : new Set(),
      );
      const created = yield* ensureThread(runtime);
      yield* runtime.resumeThread({ providerThread: created, modelSelection, runtimePolicy });
      expect(launches).toEqual(["/state/minimax/instance", undefined]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails a turn whose session no data directory has", () =>
    Effect.gen(function* () {
      const { runtime } = yield* openAdapter(() => new Set([SESSION_GET]));
      const providerThread = yield* ensureThread(runtime);
      const result = yield* Effect.result(
        runtime.startTurn({
          appThread: yield* makeAppThread(),
          threadId: THREAD_ID,
          runId: RunId.make("run:minimax:unknown"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("run-attempt:minimax:unknown"),
          rootNodeId: NodeId.make("node:minimax:root"),
          providerThread,
          message: {
            messageId: "message:minimax:unknown" as never,
            text: "Hello",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        }),
      );
      expect(result._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops a turn even when the app-server cannot be told to", () =>
    Effect.gen(function* () {
      const { runtime } = yield* openAdapter(() => new Set([SESSION_ABORT]));
      const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(emitted, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      let providerTurnId: OrchestrationV2ProviderTurn["id"] | undefined;
      while (providerTurnId === undefined) {
        const event = yield* Queue.take(emitted);
        if (event.type === "provider_turn.updated") providerTurnId = event.providerTurn.id;
      }
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId,
      });
      let terminal: string | undefined;
      while (terminal === undefined) {
        const event = yield* Queue.take(emitted);
        if (event.type === "turn.terminal") terminal = event.status;
      }
      expect(terminal).toBe("interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 prompt suggestions", () => {
  const globalEvent = (type: string, payload: Record<string, unknown>): MiniMaxEvent => ({
    kind: "event",
    type,
    payload_json: JSON.stringify(payload),
  });

  const start = (turnId: string) =>
    globalEvent("session.start", { sessionId: NATIVE_SESSION_ID, turnId });
  const finish = (turnId: string) =>
    globalEvent("session.finish", {
      sessionId: NATIVE_SESSION_ID,
      turnId,
      status: "finished",
    });
  const suggestion = (payload: Record<string, unknown>) =>
    globalEvent("turn.prompt_suggestion.generated", payload);

  const open = Effect.fnUntraced(function* (promptSuggestions: boolean) {
    const events = yield* Queue.unbounded<MiniMaxEvent>();
    const harness = yield* openRuntime(defaultResponses(), {
      events: Stream.fromQueue(events),
      promptSuggestions,
    });
    return { ...harness, events };
  });

  it.effect("offers the prediction MiniMax announces after a completed turn", () =>
    Effect.gen(function* () {
      const { runtime, events, takeEvent } = yield* open(true);
      const providerThread = yield* ensureThread(runtime);
      const { runId } = yield* startTurn(runtime, providerThread);
      yield* Queue.offer(events, start("turn-1"));
      yield* Queue.offer(events, finish("turn-1"));
      yield* takeEvent("turn.terminal");
      yield* Queue.offer(
        events,
        suggestion({
          sessionId: NATIVE_SESSION_ID,
          turnId: "turn-1",
          suggestion: "  add tests for subtract\n",
        }),
      );
      const offered = yield* takeEvent("prompt_suggestion.updated");
      expect(offered.threadId).toBe(THREAD_ID);
      expect(offered.runId).toBe(runId);
      expect(offered.text).toBe("add tests for subtract");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers nothing while the Labs flag is off", () =>
    Effect.gen(function* () {
      const { runtime, events, takeEventsUntil } = yield* open(false);
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      yield* Queue.offer(events, start("turn-1"));
      yield* Queue.offer(events, finish("turn-1"));
      yield* takeEventsUntil("turn.terminal");
      yield* Queue.offer(
        events,
        suggestion({ sessionId: NATIVE_SESSION_ID, turnId: "turn-1", suggestion: "next" }),
      );
      // The next turn's terminal proves the prediction frame was already handled.
      yield* startTurn(runtime, providerThread);
      yield* Queue.offer(events, start("turn-2"));
      yield* Queue.offer(events, finish("turn-2"));
      const drained = yield* takeEventsUntil("turn.terminal");
      expect(drained.some((event) => event.type === "prompt_suggestion.updated")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ignores a prediction that arrives while a turn is running", () =>
    Effect.gen(function* () {
      const { runtime, events, takeEventsUntil } = yield* open(true);
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      yield* Queue.offer(events, start("turn-1"));
      yield* Queue.offer(
        events,
        suggestion({ sessionId: NATIVE_SESSION_ID, turnId: "turn-1", suggestion: "next" }),
      );
      yield* Queue.offer(events, finish("turn-1"));
      const drained = yield* takeEventsUntil("turn.terminal");
      expect(drained.some((event) => event.type === "prompt_suggestion.updated")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ignores a prediction for another session", () =>
    Effect.gen(function* () {
      const { runtime, events, takeEventsUntil } = yield* open(true);
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      yield* Queue.offer(events, start("turn-1"));
      yield* Queue.offer(events, finish("turn-1"));
      yield* takeEventsUntil("turn.terminal");
      yield* Queue.offer(
        events,
        suggestion({ sessionId: "native-session-2", turnId: "turn-1", suggestion: "next" }),
      );
      yield* startTurn(runtime, providerThread);
      yield* Queue.offer(events, start("turn-2"));
      yield* Queue.offer(events, finish("turn-2"));
      const drained = yield* takeEventsUntil("turn.terminal");
      expect(drained.some((event) => event.type === "prompt_suggestion.updated")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ignores a prediction for an older turn of the same session", () =>
    Effect.gen(function* () {
      const { runtime, events, takeEventsUntil } = yield* open(true);
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      yield* Queue.offer(events, start("turn-2"));
      yield* Queue.offer(events, finish("turn-2"));
      yield* takeEventsUntil("turn.terminal");
      yield* Queue.offer(
        events,
        suggestion({ sessionId: NATIVE_SESSION_ID, turnId: "turn-1", suggestion: "next" }),
      );
      yield* startTurn(runtime, providerThread);
      yield* Queue.offer(events, start("turn-3"));
      yield* Queue.offer(events, finish("turn-3"));
      const drained = yield* takeEventsUntil("turn.terminal");
      expect(drained.some((event) => event.type === "prompt_suggestion.updated")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 session failures", () => {
  const globalEvent = (type: string, payload: Record<string, unknown>): MiniMaxEvent => ({
    kind: "event",
    type,
    payload_json: JSON.stringify(payload),
  });

  it.effect("reports the app-server's own reason for a failed turn", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<MiniMaxEvent>();
      const { runtime, takeEvent } = yield* openRuntime(defaultResponses(), {
        events: Stream.fromQueue(events),
      });
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      yield* Queue.offer(
        events,
        globalEvent("session.start", { sessionId: NATIVE_SESSION_ID, turnId: "turn-1" }),
      );
      yield* Queue.offer(
        events,
        globalEvent("session.error", {
          sessionId: NATIVE_SESSION_ID,
          turnId: "turn-1",
          status: "error",
          error: 'LocalModelResolver: managed OAuth bearer is not synced for provider "minimax".',
        }),
      );
      const terminal = yield* takeEvent("turn.terminal");
      expect(terminal.status).toBe("failed");
      // The host redacts the word after "bearer", so the claim is the resolver's.
      expect(terminal.failure?.message).toContain("LocalModelResolver");
      expect(terminal.failure?.message).not.toBe(
        "MiniMax Code stopped this turn because of an error.",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 subagents", () => {
  const CHILD_SESSION_ID = "child-session-1";
  const TREE_PATH = "GET /agent/mavis/session/tree?limit=200";
  const CHILD_MESSAGES_PATH = `GET /session/${CHILD_SESSION_ID}/message?limit=200`;

  const sessionTree = (child: Record<string, unknown>) => ({
    sessions: [
      {
        session: { session_id: NATIVE_SESSION_ID, agent_name: "mavis" },
        child_sessions: [child],
      },
    ],
  });

  const taskChild = (statusType: string) => ({
    session_id: CHILD_SESSION_ID,
    agent_name: "worker",
    title: "Answer a number",
    session_kind: "task",
    status: { status_type: statusType },
  });

  const childMessages = {
    messages: [
      { msg_id: "m1", role: "user", msg_content: "Answer a number" },
      { msg_id: "m2", role: "assistant", msg_content: "42" },
    ],
  };

  it.effect("projects a task child session as a provider-native subagent", () =>
    Effect.gen(function* () {
      const { runtime, takeEvent } = yield* openRuntime(
        defaultResponses({
          [TREE_PATH]: sessionTree(taskChild("running")),
          [CHILD_MESSAGES_PATH]: childMessages,
        }),
      );
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const childThread = yield* takeEvent("app_thread.created");
      const prompt = yield* takeEvent("message.updated");
      const subagent = yield* takeEvent("subagent.updated");

      expect(childThread.appThread.lineage.relationshipToParent).toBe("subagent");
      expect(childThread.appThread.title).toBe("Answer a number");
      expect(prompt.message.threadId).toBe(childThread.appThread.id);
      expect(prompt.message.role).toBe("user");
      expect(subagent.subagent.origin).toBe("provider_native");
      expect(subagent.subagent.childThreadId).toBe(childThread.appThread.id);
      expect(subagent.subagent.prompt).toBe("Answer a number");
      expect(subagent.subagent.result).toBe("42");
      expect(subagent.subagent.status).toBe("running");
      expect(subagent.subagent.completedAt).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles a finished child with its own answer", () =>
    Effect.gen(function* () {
      const { runtime, takeEvent } = yield* openRuntime(
        defaultResponses({
          [TREE_PATH]: sessionTree(taskChild("finished")),
          [CHILD_MESSAGES_PATH]: childMessages,
        }),
      );
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const subagent = yield* takeEvent("subagent.updated");
      expect(subagent.subagent.status).toBe("completed");
      expect(subagent.subagent.result).toBe("42");
      expect(subagent.subagent.completedAt).not.toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ignores a child session that is not a delegated task", () =>
    Effect.gen(function* () {
      const { runtime, calls } = yield* openRuntime(
        defaultResponses({
          [TREE_PATH]: sessionTree({
            session_id: "peek-session-1",
            session_kind: "peek",
            status: { status_type: "running" },
          }),
        }),
      );
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      expect(callFor(calls, "GET", "/session/peek-session-1/message?limit=200")).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("projects a child session the tree reports without a session kind", () =>
    Effect.gen(function* () {
      const { runtime, takeEvent } = yield* openRuntime(
        defaultResponses({
          [TREE_PATH]: {
            sessions: [
              {
                session: { session_id: NATIVE_SESSION_ID, agent_name: "mavis" },
                children: [
                  {
                    session_id: CHILD_SESSION_ID,
                    agent_name: "mavis",
                    title: "Answer a number",
                    purpose: "local-task:turn_2:call_1",
                    status: { status_type: "running" },
                  },
                ],
              },
            ],
          },
          [CHILD_MESSAGES_PATH]: childMessages,
        }),
      );
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const childThread = yield* takeEvent("app_thread.created");
      const subagent = yield* takeEvent("subagent.updated");

      expect(childThread.appThread.lineage.relationshipToParent).toBe("subagent");
      expect(subagent.subagent.childThreadId).toBe(childThread.appThread.id);
      expect(subagent.subagent.result).toBe("42");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles a child when the task tool reports it finished", () =>
    Effect.gen(function* () {
      const taskResult = `<task_result task_id="bg_1" session_id="${CHILD_SESSION_ID}">
run_status: succeeded
requested_agent_name: mavis
final_text:
42
error_message: 
</task_result>`;
      const { runtime, takeEvent } = yield* openRuntime(
        defaultResponses({
          [TREE_PATH]: sessionTree(taskChild("running")),
          [CHILD_MESSAGES_PATH]: childMessages,
        }),
        {
          send: () =>
            Stream.make({
              type: 2,
              agent_message: {
                role: "assistant",
                msg_id: "m2",
                msg_type: 2,
                tool_calls: [
                  {
                    tool_name: "task",
                    tool_call_id: "c1",
                    tool_call_status: 2,
                    tool_call_args: JSON.stringify({
                      agent_name: "mavis",
                      description: "Answer a number",
                      prompt: "Answer a number",
                    }),
                    tool_call_result_data: JSON.stringify({
                      content: [{ type: "text", text: taskResult }],
                    }),
                  },
                ],
              },
            }),
        },
      );
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const completed = yield* Effect.gen(function* () {
        while (true) {
          const event = yield* takeEvent("subagent.updated");
          if (event.subagent.status === "completed") return event;
        }
      });

      expect(completed.subagent.childThreadId).not.toBeNull();
      expect(completed.subagent.result).toBe("42");
      expect(completed.subagent.completedAt).not.toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("MiniMaxAdapterV2 questions", () => {
  const PENDING_PATH = `GET /agent/mavis/questionnaire/pending?session_id=${NATIVE_SESSION_ID}`;
  const REPLY_PATH = "POST /agent/mavis/questionnaire/questionnaire-1/reply";

  const pendingQuestionnaire = {
    schema_version: "1",
    id: "questionnaire-1",
    title: "Pick a title",
    requester: { session_id: NATIVE_SESSION_ID, agent_name: "mavis" },
    presentation: {
      replace_composer: false,
      show_progress: true,
      allow_back_navigation: false,
    },
    steps: [
      {
        id: "step-1",
        header: "Commit title",
        question: "Which title?",
        selection_mode: "single",
        allow_other: true,
        other_placeholder: "Something else",
        required: true,
        options: [
          { id: "opt-1", label: "feat: subagents" },
          { id: "opt-2", label: "fix: questions" },
        ],
      },
    ],
  };

  const answered = {
    ok: true,
    request_id: "questionnaire-1",
    session_id: NATIVE_SESSION_ID,
    answered_at: 1,
  };

  const withQuestionnaire = (reply: unknown = answered) =>
    openRuntime(
      defaultResponses({
        [PENDING_PATH]: { request: pendingQuestionnaire },
        [REPLY_PATH]: reply,
      }),
    );

  it.effect("shows a pending questionnaire as a question card", () =>
    Effect.gen(function* () {
      const { runtime, takeEvent } = yield* withQuestionnaire();
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const request = yield* takeEvent("runtime_request.updated");
      const item = yield* takeEvent("turn_item.updated");

      expect(request.runtimeRequest.kind).toBe("user_input");
      const card = item.turnItem as Extract<
        OrchestrationV2TurnItem,
        { type: "user_input_request" }
      >;
      expect(card.type).toBe("user_input_request");
      expect(card.questions.map((question) => question.question)).toEqual(["Which title?"]);
      expect(card.questions[0]?.options.map((option) => option.value)).toEqual(["opt-1", "opt-2"]);
      expect(card.questions[0]?.allowCustomAnswer).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("answers a questionnaire through MiniMax's reply route", () =>
    Effect.gen(function* () {
      const { runtime, calls, takeEvent } = yield* withQuestionnaire();
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const request = yield* takeEvent("runtime_request.updated");
      yield* runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        answers: { "step-1": "fix: questions" },
      });

      const reply = callFor(calls, "POST", "/agent/mavis/questionnaire/questionnaire-1/reply");
      expect(reply?.body).toEqual({
        schema_version: "1",
        answers: [{ step_id: "step-1", selected_option_ids: ["opt-2"] }],
      });
      const resolved = yield* takeEvent("runtime_request.updated");
      expect(resolved.runtimeRequest.status).toBe("resolved");
      expect(resolved.runtimeRequest.answers).toEqual({ "step-1": "fix: questions" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the question pending when the app-server did not apply the answer", () =>
    Effect.gen(function* () {
      const { runtime, takeEvent } = yield* withQuestionnaire({ ...answered, ok: false });
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      const request = yield* takeEvent("runtime_request.updated");
      const exit = yield* runtime
        .respondToRuntimeRequest({
          requestId: request.runtimeRequest.id,
          answers: { "step-1": "feat: subagents" },
        })
        .pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ignores a questionnaire that was already answered", () =>
    Effect.gen(function* () {
      const { runtime, calls } = yield* openRuntime(
        defaultResponses({
          [PENDING_PATH]: {
            request: { ...pendingQuestionnaire, status: "answered" },
          },
        }),
      );
      const providerThread = yield* ensureThread(runtime);
      yield* startTurn(runtime, providerThread);
      expect(
        callFor(calls, "POST", "/agent/mavis/questionnaire/questionnaire-1/reply"),
      ).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
