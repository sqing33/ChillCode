// Line-delimited JSON-RPC 2.0 over a child process's stdio, for providers whose
// first-party protocol is a stdio server (MiniMax Code's app-server, ZCode's
// app-server). Unlike an ACP runtime these servers also send client-bound
// requests, so the peer surface carries a request handler.
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process";

import { signalProcessGroup } from "./processGroup.ts";

/** Bound a single frame so a runaway provider cannot exhaust memory. */
const MAX_FRAME_BYTES = 128 * 1024 * 1024;
const MAX_STDERR_TAIL_BYTES = 64 * 1024;

const encoder = new TextEncoder();
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export class StdioJsonRpcError extends Schema.TaggedError<StdioJsonRpcError>()(
  "StdioJsonRpcError",
  {
    detail: Schema.String,
    /** The provider's JSON-RPC error code, when it answered with one. */
    code: Schema.optional(Schema.Number),
    data: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.code === undefined ? this.detail : `${this.detail} (code ${this.code})`;
  }
}

export class StdioJsonRpcClosedError extends Schema.TaggedError<StdioJsonRpcClosedError>()(
  "StdioJsonRpcClosedError",
  {
    detail: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    stderrTail: Schema.optional(Schema.String),
  },
) {}

const JsonRpcId = Schema.Union([Schema.String, Schema.Number]);
type JsonRpcId = typeof JsonRpcId.Type;

const JsonRpcErrorBody = Schema.Struct({
  code: Schema.optional(Schema.Number),
  message: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Unknown),
});

const decodeErrorBody = Schema.decodeUnknownOption(JsonRpcErrorBody);

interface PendingRequest {
  readonly deferred: Deferred.Deferred<unknown, StdioJsonRpcError | StdioJsonRpcClosedError>;
}

export interface StdioJsonRpcRequest {
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params: unknown;
}

/** The result a client-bound request handler returns, or a JSON-RPC error. */
export type StdioJsonRpcRequestResult =
  | { readonly type: "result"; readonly result: unknown }
  | {
      readonly type: "error";
      readonly code: number;
      readonly message: string;
      readonly data?: unknown;
    };

export interface StdioJsonRpcConnection {
  readonly request: (
    method: string,
    params?: unknown,
  ) => Effect.Effect<unknown, StdioJsonRpcError | StdioJsonRpcClosedError>;
  readonly notify: (method: string, params?: unknown) => Effect.Effect<void, StdioJsonRpcError>;
  /** Server-to-client requests. Absent when the caller installs no handler. */
  readonly incomingRequests: Stream.Stream<StdioJsonRpcRequest>;
  /** Server-to-client notifications, in arrival order. */
  readonly notifications: Stream.Stream<{ readonly method: string; readonly params: unknown }>;
  readonly stderrTail: Effect.Effect<string>;
  readonly closed: Effect.Effect<Exit.Exit<void, StdioJsonRpcClosedError>>;
  /** Ends the process group; the scope's finalizer does this too. */
  readonly close: Effect.Effect<void>;
}

export interface MakeStdioJsonRpcInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /**
   * Detaching lets a group signal reach the provider's own children. Desktop
   * bundle shims that re-exec through Electron must stay attached: a detached
   * child does not hand its stdout to the spawner, so nothing is ever read.
   */
  readonly detached?: boolean;
  /**
   * Whether frames carry the `jsonrpc: "2.0"` envelope. MiniMax Code requires it;
   * ZCode's app-server validates its own strict union and rejects any frame that
   * has it. Inbound frames are read either way.
   */
  readonly jsonRpcEnvelope?: boolean;
  /** Runs the command through cmd.exe, for a `.cmd` shim Windows cannot spawn directly. */
  readonly shell?: boolean;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /**
   * Answers a server-to-client request. Returning a defect or failing sends a
   * JSON-RPC internal error; the provider decides whether that is fatal.
   */
  readonly onRequest?: (request: StdioJsonRpcRequest) => Effect.Effect<StdioJsonRpcRequestResult>;
}

const parseFrame = (line: string): unknown | undefined => {
  const text = line.trim();
  if (text.length === 0) return undefined;
  return Option.getOrUndefined(decodeJsonLine(text));
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Starts the process and wires both directions. The returned connection is
 * scoped: closing the scope stops the reader, fails pending requests, and
 * signals the process group.
 */
export const makeStdioJsonRpc = Effect.fn("makeStdioJsonRpc")(function* (
  input: MakeStdioJsonRpcInput,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const parentScope = yield* Effect.scope;
  // Owned so `close` can end the process without waiting for the caller's scope.
  const scope = yield* Scope.make();
  yield* Scope.addFinalizer(parentScope, Scope.close(scope, Exit.void));

  const command = ChildProcess.make(input.command, input.args, {
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.env === undefined ? {} : { env: input.env }),
    // A finished frame stream must not end the child's stdin: the provider reads
    // it for the whole session, and closing it makes it report "Protocol input closed".
    stdin: { stream: "pipe", endOnDone: false },
    stdout: "pipe",
    stderr: "pipe",
    detached: input.detached ?? true,
    // A detached Windows child otherwise gets its own console window; a shell's
    // children inherit the hidden one this asks for.
    windowsHide: true,
    ...(input.shell === true ? { shell: true } : {}),
  });
  const child = yield* spawner.spawn(command).pipe(
    Effect.mapError(
      (cause) =>
        new StdioJsonRpcError({
          detail: `Failed to start ${input.command}.`,
          cause,
        }),
    ),
    // The child belongs to this connection's scope, not the caller's: a caller
    // that closes its own scope after opening must not kill the provider.
    Effect.provideService(Scope.Scope, scope),
  );

  /** The envelope a frame carries, so a strict server never sees a key it rejects. */
  const envelope = input.jsonRpcEnvelope === false ? {} : { jsonrpc: "2.0" as const };

  const pending = new Map<string, PendingRequest>();
  // Several consumers read notifications (lifecycle, session events, telemetry), so
  // they must broadcast: a queue would hand each frame to whichever one asks first.
  const notificationPubSub = yield* PubSub.unbounded<{
    readonly method: string;
    readonly params: unknown;
  }>({
    // Consumers subscribe at different points in a session, so a late one must
    // still see the frames a provider pushed before it started reading.
    replay: Number.POSITIVE_INFINITY,
  });
  const requestQueue = yield* Queue.unbounded<StdioJsonRpcRequest>();
  let nextRequestId = 1;
  let stderrTail = "";
  let closedCause: StdioJsonRpcClosedError | undefined;
  let exitCode: number | undefined;

  const failPending = (error: StdioJsonRpcError | StdioJsonRpcClosedError) =>
    Effect.forEach(
      [...pending.values()],
      (entry) => Deferred.fail(entry.deferred, error).pipe(Effect.ignore),
      { discard: true },
    ).pipe(Effect.andThen(Effect.sync(() => pending.clear())));

  const sendFrame = (frame: unknown) =>
    Effect.suspend(() => {
      const encoded = encodeJsonLine(frame);
      if (encoded.length > MAX_FRAME_BYTES) {
        return Effect.fail(
          new StdioJsonRpcError({
            detail: "The outgoing frame exceeds the size bound.",
          }),
        );
      }
      return Stream.run(
        Stream.make(encoder.encode(`${encoded}\n`)),
        // The spawner exposes stdin as a Sink; one chunk per frame keeps frames atomic.
        Sink.mapInput(child.stdin, (chunk: string | Uint8Array) =>
          typeof chunk === "string" ? encoder.encode(chunk) : chunk,
        ),
      ).pipe(
        Effect.mapError(
          (cause) => new StdioJsonRpcError({ detail: "Failed to write to the provider.", cause }),
        ),
      );
    });

  const respondToRequest = (request: StdioJsonRpcRequest): Effect.Effect<void> => {
    const handler = input.onRequest;
    if (handler === undefined) {
      return sendFrame({
        ...envelope,
        id: request.id,
        error: { code: -32601, message: `Method not found: ${request.method}` },
      }).pipe(Effect.ignore);
    }
    return handler(request).pipe(
      Effect.catchDefect((defect: unknown) =>
        Effect.succeed<StdioJsonRpcRequestResult>({
          type: "error",
          code: -32603,
          message: Cause.pretty(Cause.die(defect)),
        }),
      ),
      Effect.flatMap((result) =>
        result.type === "result"
          ? sendFrame({ ...envelope, id: request.id, result: result.result })
          : sendFrame({
              ...envelope,
              id: request.id,
              error: {
                code: result.code,
                message: result.message,
                ...(result.data === undefined ? {} : { data: result.data }),
              },
            }),
      ),
      Effect.ignore,
    );
  };

  const handleFrame = Effect.fn("StdioJsonRpc.handleFrame")(function* (raw: unknown) {
    if (!isRecord(raw)) return;
    const id = raw["id"];
    const method = raw["method"];
    const hasId = typeof id === "string" || typeof id === "number";

    if (typeof method === "string") {
      const params = raw["params"] ?? {};
      if (hasId) {
        yield* Queue.offer(requestQueue, { id: id as JsonRpcId, method, params });
        yield* respondToRequest({ id: id as JsonRpcId, method, params });
        return;
      }
      yield* PubSub.publish(notificationPubSub, { method, params });
      return;
    }

    if (!hasId) return;
    const key = String(id);
    const entry = pending.get(key);
    if (entry === undefined) return;
    pending.delete(key);

    if ("error" in raw) {
      const body = Option.getOrUndefined(decodeErrorBody(raw["error"]));
      yield* Deferred.fail(
        entry.deferred,
        new StdioJsonRpcError({
          detail: body?.message ?? "The provider returned an error.",
          ...(body?.code === undefined ? {} : { code: body.code }),
          ...(body?.data === undefined ? {} : { data: body.data }),
        }),
      );
      return;
    }
    yield* Deferred.succeed(entry.deferred, raw["result"]);
  });

  const readStdout = child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => parseFrame(line)),
    Stream.filter((frame): frame is unknown => frame !== undefined),
    Stream.runForEach(handleFrame),
    Effect.catch((cause: unknown) =>
      Effect.gen(function* () {
        closedCause ??= new StdioJsonRpcClosedError({
          detail: "The provider stopped sending output.",
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(stderrTail.length === 0 ? {} : { stderrTail }),
        });
        yield* failPending(closedCause);
        yield* PubSub.shutdown(notificationPubSub);
        yield* Queue.shutdown(requestQueue);
        return yield* Effect.logDebug("stdio JSON-RPC reader ended").pipe(
          Effect.annotateLogs({ cause: Cause.pretty(Cause.die(cause)) }),
        );
      }),
    ),
  );

  const readStderr = child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderrTail = `${stderrTail}${chunk}`.slice(-MAX_STDERR_TAIL_BYTES);
      }),
    ),
    Effect.ignore,
  );

  const readerFiber = yield* Effect.forkIn(readStdout, scope, { startImmediately: true });
  yield* Effect.forkIn(readStderr, scope, { startImmediately: true });

  const exitFiber = yield* Effect.forkIn(
    child.exitCode.pipe(
      Effect.flatMap((code) =>
        Effect.gen(function* () {
          exitCode = code;
          closedCause ??= new StdioJsonRpcClosedError({
            detail:
              code === 0
                ? "The provider exited."
                : `The provider exited with code ${String(code)}.`,
            exitCode: code,
            ...(stderrTail.length === 0 ? {} : { stderrTail }),
          });
          yield* failPending(closedCause);
          yield* PubSub.shutdown(notificationPubSub);
          yield* Queue.shutdown(requestQueue);
        }),
      ),
      Effect.ignore,
    ),
    scope,
    { startImmediately: true },
  );

  const finalize = Effect.gen(function* () {
    yield* Fiber.interrupt(readerFiber).pipe(Effect.ignore);
    yield* Fiber.interrupt(exitFiber).pipe(Effect.ignore);
    const error =
      closedCause ??
      new StdioJsonRpcClosedError({
        detail: "The provider connection closed.",
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(stderrTail.length === 0 ? {} : { stderrTail }),
      });
    yield* failPending(error);
    yield* PubSub.shutdown(notificationPubSub);
    yield* Queue.shutdown(requestQueue);
    // The provider may have spawned its own children, so signal the whole group.
    const pid = child.pid;
    if (pid !== undefined) {
      yield* Effect.sync(() => {
        try {
          signalProcessGroup(pid, "SIGTERM");
        } catch {
          // The group is already gone, or the spawner did not detach it.
        }
      });
    }
    yield* child.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore);
  }).pipe(Effect.ignore);

  yield* Scope.addFinalizer(scope, finalize);

  const connection: StdioJsonRpcConnection = {
    request: Effect.fn("StdioJsonRpc.request")(function* (method: string, params?: unknown) {
      if (closedCause !== undefined) {
        return yield* closedCause;
      }
      const id = nextRequestId++;
      const deferred = yield* Deferred.make<unknown, StdioJsonRpcError | StdioJsonRpcClosedError>();
      pending.set(String(id), { deferred });
      yield* sendFrame({
        ...envelope,
        id,
        method,
        ...(params === undefined ? {} : { params }),
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            pending.delete(String(id));
          }),
        ),
      );
      return yield* Deferred.await(deferred);
    }),
    notify: (method: string, params?: unknown): Effect.Effect<void, StdioJsonRpcError> =>
      sendFrame({
        ...envelope,
        method,
        ...(params === undefined ? {} : { params }),
      }).pipe(Effect.asVoid),
    incomingRequests: Stream.fromQueue(requestQueue),
    notifications: Stream.fromPubSub(notificationPubSub),
    stderrTail: Effect.sync(() => stderrTail),
    closed: Effect.suspend((): Effect.Effect<Exit.Exit<void, StdioJsonRpcClosedError>> =>
      closedCause === undefined
        ? Effect.succeed(Exit.void)
        : Effect.succeed(Exit.fail(closedCause)),
    ),
    close: Scope.close(scope, Exit.void),
  };

  return connection;
});
