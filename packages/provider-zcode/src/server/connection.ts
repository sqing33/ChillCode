// Drives `zcode app-server` over stdio. ZCode asks the client for runtime
// preferences before it materializes a session, so the connection answers its
// requests rather than only reading notifications.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import {
  makeStdioJsonRpc,
  StdioJsonRpcError,
  type StdioJsonRpcConnection,
  type StdioJsonRpcRequest,
  type StdioJsonRpcRequestResult,
} from "@t3tools/provider-core/server/stdioJsonRpc";

import {
  decodeZCodeLifecycle,
  decodeZCodePermissionRequest,
  decodeZCodeSessionEvent,
  decodeZCodeUserInputRequest,
  ZCODE_PROTOCOL_NAME,
  ZCODE_PROTOCOL_VERSION,
  type ZCodeLifecycleNotification,
  type ZCodePermissionRequest,
  type ZCodeSessionEvent,
  type ZCodeUserInputRequest,
} from "./protocol.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class ZCodeConnectionError extends Schema.TaggedError<ZCodeConnectionError>()(
  "ZCodeConnectionError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

/** What the adapter needs to answer ZCode's client-bound requests. */
export interface ZCodeClientResponder {
  readonly runtimePreferences: (input: {
    readonly sessionId: string | undefined;
    readonly scope: string;
  }) => Effect.Effect<Record<string, unknown>>;
  readonly permission: (
    request: ZCodePermissionRequest,
  ) => Effect.Effect<StdioJsonRpcRequestResult>;
  readonly userInput: (request: ZCodeUserInputRequest) => Effect.Effect<StdioJsonRpcRequestResult>;
}

export interface ZCodeConnection {
  readonly request: (
    method: string,
    params?: unknown,
  ) => Effect.Effect<unknown, ZCodeConnectionError>;
  readonly notify: (method: string, params?: unknown) => Effect.Effect<void, ZCodeConnectionError>;
  readonly lifecycle: Stream.Stream<ZCodeLifecycleNotification>;
  readonly sessionEvents: Stream.Stream<ZCodeSessionEvent>;
  readonly notifications: Stream.Stream<{ readonly method: string; readonly params: unknown }>;
  readonly close: Effect.Effect<void>;
}

export interface MakeZCodeConnectionInput {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly responder: ZCodeClientResponder;
  /**
   * Replaces the stdio wire, for replay and recording. The client-bound request
   * handling stays here, so a replacement wire must not answer requests itself.
   */
  readonly makeWire?: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly onRequest: (request: StdioJsonRpcRequest) => Effect.Effect<StdioJsonRpcRequestResult>;
  }) => Effect.Effect<
    StdioJsonRpcConnection,
    StdioJsonRpcError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >;
}

/**
 * Starts the app-server and completes its handshake. `startup/storageState`
 * arrives before any request is accepted, so the connection simply waits for
 * `phase: "ready"` before the caller creates a session.
 */
export const makeZCodeConnection = Effect.fn("makeZCodeConnection")(function* (
  input: MakeZCodeConnectionInput,
) {
  const parentScope = yield* Effect.scope;
  const scope = yield* Scope.make();
  yield* Scope.addFinalizer(parentScope, Scope.close(scope, Exit.void));

  const onRequest = (request: StdioJsonRpcRequest): Effect.Effect<StdioJsonRpcRequestResult> => {
    const params =
      typeof request.params === "object" && request.params !== null
        ? (request.params as Record<string, unknown>)
        : {};
    const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;

    switch (request.method) {
      case "session/requestRuntimePreferences":
        return input.responder
          .runtimePreferences({
            sessionId,
            scope:
              typeof params["scope"] === "string" ? params["scope"] : "runtime-materialization",
          })
          .pipe(
            Effect.map((result) => ({ type: "result" as const, result })),
            // A refused handshake leaves the session unloaded, which the caller reports.
            Effect.catchDefect((defect: unknown) =>
              Effect.succeed<StdioJsonRpcRequestResult>({
                type: "error",
                code: -32603,
                message: String(defect),
              }),
            ),
          );
      case "interaction/requestPermission":
        return input.responder.permission(
          Option.getOrElse(decodeZCodePermissionRequest(params), () => ({})),
        );
      case "interaction/requestUserInput":
        return input.responder.userInput(
          Option.getOrElse(decodeZCodeUserInputRequest(params), () => ({})),
        );
      case "session/readReplyLanguage":
        // ZCode asks mid-turn which language to reply in; T3 has no preference to give.
        return Effect.succeed<StdioJsonRpcRequestResult>({ type: "result", result: {} });
      case "interaction/requestOfficialMcpAuthHeaders":
      case "interaction/requestCredentialCipher":
        // ZCode's own bundled plugins ask for these; T3 has no credential to give.
        return Effect.succeed<StdioJsonRpcRequestResult>({
          type: "error",
          code: -32001,
          message: "T3 Code does not supply ZCode plugin credentials.",
        });
      default:
        return Effect.succeed<StdioJsonRpcRequestResult>({
          type: "error",
          code: -32601,
          message: `Method not found: ${request.method}`,
        });
    }
  };

  const makeWire = input.makeWire ?? makeStdioJsonRpc;
  const rpc = yield* makeWire({
    command: input.binaryPath,
    args: ["app-server"],
    cwd: input.cwd,
    environment: input.environment,
    env: input.environment,
    onRequest,
    // `zcode` re-execs through Electron, whose stdout a detached spawner never
    // receives; an attached child is the only shape that reads its frames.
    detached: false,
    // ZCode's app-server validates its own strict frame union and rejects any
    // frame carrying the `jsonrpc` envelope key.
    jsonRpcEnvelope: false,
  } as never).pipe(
    Effect.mapError(
      (cause) =>
        new ZCodeConnectionError({
          detail: "Failed to start the ZCode app-server.",
          cause,
        }),
    ),
    Effect.provideService(Scope.Scope, scope),
  );

  const request = (
    method: string,
    params?: unknown,
  ): Effect.Effect<unknown, ZCodeConnectionError> =>
    rpc.request(method, params).pipe(
      Effect.mapError(
        (cause) =>
          new ZCodeConnectionError({
            detail:
              cause._tag === "StdioJsonRpcClosedError"
                ? `${cause.detail}${cause.stderrTail === undefined ? "" : ` ${cause.stderrTail.slice(-400)}`}`
                : cause.detail,
            cause,
          }),
      ),
    );

  const notify = (method: string, params?: unknown): Effect.Effect<void, ZCodeConnectionError> =>
    rpc
      .notify(method, params)
      .pipe(
        Effect.mapError(
          (cause: StdioJsonRpcError) => new ZCodeConnectionError({ detail: cause.detail, cause }),
        ),
      );

  const notifications = rpc.notifications;

  const lifecycle = notifications.pipe(
    Stream.filter((notification) => notification.method === "session/lifecycle/changed"),
    Stream.map((notification) => Option.getOrUndefined(decodeZCodeLifecycle(notification.params))),
    Stream.filter((value): value is ZCodeLifecycleNotification => value !== undefined),
  );

  const sessionEvents = notifications.pipe(
    Stream.filter(
      (notification) =>
        notification.method === "session/event" || notification.method === "session/events",
    ),
    Stream.map((notification) =>
      Option.getOrUndefined(decodeZCodeSessionEvent(notification.params)),
    ),
    Stream.filter((value): value is ZCodeSessionEvent => value !== undefined),
  );

  const connection: ZCodeConnection = {
    request,
    notify,
    lifecycle,
    sessionEvents,
    notifications,
    close: Scope.close(scope, Exit.void),
  };
  return connection;
});

/** ZCode reports its protocol in `session/create`; T3 refuses an unknown one. */
export const assertZCodeProtocol = (result: { readonly protocol?: unknown }) => {
  const protocol = result.protocol;
  if (typeof protocol !== "object" || protocol === null) return true;
  const record = protocol as Record<string, unknown>;
  if (record["name"] !== undefined && record["name"] !== ZCODE_PROTOCOL_NAME) return false;
  const version = record["version"];
  return version === undefined || version === ZCODE_PROTOCOL_VERSION;
};

export { encodeJson as encodeZCodeJson };
export type { StdioJsonRpcConnection, StdioJsonRpcRequest, StdioJsonRpcRequestResult };
