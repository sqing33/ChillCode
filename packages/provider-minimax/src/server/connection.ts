// Drives `mcode app-server --stdio`. Every business call is an HTTP-shaped frame
// carried by `desktopService/transport`, so this module owns the handshake, the
// frame correlation, and the SSE decoder for the event stream.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Cause from "effect/Cause";
import { ChildProcessSpawner } from "effect/process";

import {
  makeStdioJsonRpc,
  StdioJsonRpcError,
  type StdioJsonRpcConnection,
  type StdioJsonRpcRequest,
  type StdioJsonRpcRequestResult,
} from "@t3tools/provider-core/server/stdioJsonRpc";

import {
  decodeMiniMaxEvent,
  decodeMiniMaxInitialize,
  decodeMiniMaxResponseFrame,
  MINIMAX_API_PREFIX,
  MINIMAX_PROTOCOL_VERSION,
  MINIMAX_TRANSPORT_METHOD,
  MINIMAX_TRANSPORT_PROTOCOL_VERSION,
  type MiniMaxEvent,
  type MiniMaxInitializeResult,
  type MiniMaxRequestFrame,
  type MiniMaxResponseFrame,
} from "./protocol.ts";
import { resolveMiniMaxSpawnCommand } from "./spawn.ts";
import type { MiniMaxAuthContext } from "./auth.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
/** One decoded SSE payload, which is always an object. */
const asFrameRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** A frame entry whose SSE body is split into whole `data:` lines as they arrive. */
interface SseFrameEntry {
  readonly queue: Queue.Queue<MiniMaxResponseFrame, MiniMaxConnectionError | Cause.Done>;
  status: number | undefined;
  /** Whether the reader consumes `data:` lines; `call` reads the whole body instead. */
  readonly sse: boolean;
  /** The whole response body, for `call`. */
  body: string;
  /** The body's tail that no terminator has closed yet. */
  carry: string;
  /** The `data:` payloads decoded since the reader last drained them. */
  pending: Array<unknown>;
}

/**
 * Decodes every complete `data:` line in `carry` and moves the unterminated tail
 * into `entry.carry`. The app-server cuts a transport chunk wherever its byte
 * budget runs out, so a payload can straddle two chunks; splitting the whole
 * body per chunk dropped those payloads.
 */
const decodeSseLines = (entry: SseFrameEntry): void => {
  const lines = entry.carry.split("\n");
  entry.carry = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (payload.length === 0 || payload === "[DONE]") continue;
    const parsed = Option.getOrUndefined(decodeUnknownJson(payload));
    if (parsed !== undefined) entry.pending.push(parsed);
  }
};

/** The events decoded since the last drain; the caller takes them once. */
const drainSseEvents = (entry: SseFrameEntry): ReadonlyArray<unknown> => {
  const events = entry.pending;
  entry.pending = [];
  return events;
};

/**
 * The runtime wraps each event as `{ cursor, data_json }`, where `data_json` is
 * the event itself as a JSON string. Everything T3 reads — assistant chunks, the
 * `session_status` terminal — lives in there, so it is unwrapped here once
 * instead of every consumer re-parsing it.
 */
const unwrapRuntimeEvent = (record: Record<string, unknown>): Record<string, unknown> => {
  const inner = record["data_json"];
  if (typeof inner !== "string") return record;
  const parsed = Option.getOrUndefined(decodeUnknownJson(inner));
  return parsed === undefined ? record : (asFrameRecord(parsed) ?? record);
};

/** Bound one response body; a runaway stream must not exhaust memory. */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export class MiniMaxConnectionError extends Schema.TaggedError<MiniMaxConnectionError>()(
  "MiniMaxConnectionError",
  {
    detail: Schema.String,
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.status === undefined ? this.detail : `${this.detail} (HTTP ${this.status})`;
  }
}

export interface MiniMaxConnection {
  readonly initialize: MiniMaxInitializeResult;
  readonly version: string;
  /** One tunneled HTTP call; the body is decoded JSON. */
  readonly call: <A>(
    decode: (value: unknown) => A | undefined,
    input: {
      readonly method: string;
      readonly path: string;
      readonly body?: unknown;
      /** SSE endpoints stay open; the stream ends when the caller stops it. */
      readonly accept?: string;
    },
  ) => Effect.Effect<A, MiniMaxConnectionError>;
  /** The `/events` SSE stream, decoded into events. */
  readonly events: Stream.Stream<MiniMaxEvent, MiniMaxConnectionError>;
  /**
   * A call whose response is an SSE stream. `SendMessage` answers this way, so
   * the prompt's own frames arrive on the request that started the turn.
   */
  readonly stream: (input: {
    readonly method: string;
    readonly path: string;
    readonly body?: unknown;
  }) => Stream.Stream<Record<string, unknown>, MiniMaxConnectionError>;
  readonly close: Effect.Effect<void>;
}

export interface MakeMiniMaxConnectionInput {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly region: "cn" | "global";
  readonly workspace?: string | undefined;
  /**
   * The data directory the app-server reads its config and sessions from. T3
   * passes its own directory when an instance's models come from channels, so
   * the desktop app's `~/.minimax` is never written.
   */
  readonly dataDir?: string | undefined;
  /**
   * The credential the desktop app holds, handed to the app-server so it can
   * call MiniMax's own models from a data directory of ours. Without it the
   * app-server finds no credential of its own and refuses those models.
   */
  readonly authContext?: MiniMaxAuthContext | undefined;
  /**
   * Replaces the stdio wire, for replay and recording. The handshake, frame
   * decoding and tunnel handling stay here, so a replacement wire must not
   * answer requests itself.
   */
  readonly makeWire?: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly shell: boolean;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv | undefined;
    readonly onRequest: (request: StdioJsonRpcRequest) => Effect.Effect<StdioJsonRpcRequestResult>;
  }) => Effect.Effect<
    StdioJsonRpcConnection,
    StdioJsonRpcError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >;
}

/**
 * Starts the app-server and completes its handshake. The transport version must
 * match: a mismatch is reported by the server as `unsupportedTransport`.
 */
export const makeMiniMaxConnection = Effect.fn("makeMiniMaxConnection")(function* (
  input: MakeMiniMaxConnectionInput,
) {
  const parentScope = yield* Effect.scope;
  const scope = yield* Scope.make();
  yield* Scope.addFinalizer(parentScope, Scope.close(scope, Exit.void));

  const onRequest = (_request: StdioJsonRpcRequest): Effect.Effect<StdioJsonRpcRequestResult> =>
    // The app-server sends no client-bound requests over the tunnel.
    Effect.succeed({
      type: "error" as const,
      code: -32601,
      message: "T3 Code does not serve MiniMax app-server requests.",
    });

  const makeWire = input.makeWire ?? makeStdioJsonRpc;
  // A credential is only handed over in the app-server's `desktop` mode, which
  // is what a second app-server — one the desktop app does not run — uses.
  // Its own default, `remote-oauth`, reads a credential from the data
  // directory it runs from, and a directory of ours holds none.
  const transfersCredentials = input.authContext !== undefined;
  const args = [
    "app-server",
    "--stdio",
    ...(input.workspace === undefined ? [] : ["--workspace", input.workspace]),
    ...(input.dataDir === undefined ? [] : ["--data-dir", input.dataDir]),
    "--region",
    input.region,
    ...(transfersCredentials ? ["--auth-mode", "desktop"] : []),
  ];
  const spawnCommand = yield* resolveMiniMaxSpawnCommand(input.binaryPath, args, {
    env: input.environment,
  });
  const rpc = yield* makeWire({
    command: spawnCommand.command,
    args: spawnCommand.args,
    shell: spawnCommand.shell,
    cwd: input.cwd,
    env: input.environment,
    onRequest,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new MiniMaxConnectionError({
          detail: "Failed to start the MiniMax Code app-server.",
          cause,
        }),
    ),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      yield* ChildProcessSpawner.ChildProcessSpawner,
    ),
    Effect.provideService(Scope.Scope, scope),
  );

  const initializeRaw = yield* rpc
    .request("initialize", {
      protocolVersion: MINIMAX_PROTOCOL_VERSION,
      clientInfo: { name: "t3code", title: "T3 Code", version: "1" },
      capabilities: {
        desktopService: { transportProtocolVersion: MINIMAX_TRANSPORT_PROTOCOL_VERSION },
      },
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new MiniMaxConnectionError({
            detail: `The MiniMax app-server rejected the handshake: ${cause.detail}`,
            cause,
          }),
      ),
    );

  const initialize = Option.getOrUndefined(decodeMiniMaxInitialize(initializeRaw));
  if (initialize === undefined) {
    return yield* new MiniMaxConnectionError({
      detail: "The MiniMax app-server returned an unreadable handshake.",
      cause: initializeRaw,
    });
  }

  yield* rpc
    .notify("initialized", {})
    .pipe(
      Effect.mapError(
        (cause: StdioJsonRpcError) => new MiniMaxConnectionError({ detail: cause.detail, cause }),
      ),
    );

  // The app-server holds no credential of its own in this mode, so it needs
  // one before it can call MiniMax's own models. Without this every turn on
  // an official model fails with "managed OAuth bearer is not synced".
  if (input.authContext !== undefined) {
    yield* rpc
      .notify("runtime/authContext", {
        context: {
          authState: "authenticated",
          accessToken: input.authContext.accessToken,
          realUserID: input.authContext.realUserID,
          ...(input.authContext.expiresAtMs === undefined
            ? {}
            : { expiresAtMs: input.authContext.expiresAtMs }),
        },
      })
      .pipe(
        Effect.mapError(
          (cause: StdioJsonRpcError) =>
            new MiniMaxConnectionError({
              detail: `The MiniMax app-server refused the MiniMax credential: ${cause.detail}`,
              cause,
            }),
        ),
      );
  }

  const nextFrameId = yield* Ref.make(1);
  /** Per-request accumulators for the streamed response frames. */
  const inflight = new Map<string, SseFrameEntry>();

  yield* Effect.forkIn(
    rpc.notifications.pipe(
      Stream.runForEach((notification) =>
        Effect.gen(function* () {
          if (notification.method !== MINIMAX_TRANSPORT_METHOD) return;
          const params = notification.params;
          const raw =
            typeof params === "object" && params !== null
              ? (params as Record<string, unknown>)["frame"]
              : undefined;
          const frame = Option.getOrUndefined(decodeMiniMaxResponseFrame(raw));
          if (frame === undefined) return;
          const entry = inflight.get(frame.id);
          if (entry === undefined) return;
          if (frame.type === "response-start") {
            entry.status = frame.status;
            return;
          }
          if (frame.type === "stream-chunk") {
            const payload = frame.payload;
            const chunk =
              typeof payload === "string"
                ? payload
                : typeof payload === "object" &&
                    payload !== null &&
                    (payload as Record<string, unknown>)["encoding"] === "base64" &&
                    typeof (payload as Record<string, unknown>)["data"] === "string"
                  ? Buffer.from(
                      (payload as Record<string, unknown>)["data"] as string,
                      "base64",
                    ).toString("utf8")
                  : payload === undefined
                    ? ""
                    : encodeJson(payload);
            // A rejected SSE request answers with a plain body, and its status is
            // the only thing that says so; the prompt stream itself needs no copy.
            if (!entry.sse || entry.status !== 200) {
              if (entry.body.length + chunk.length <= MAX_RESPONSE_BYTES) entry.body += chunk;
            }
            if (!entry.sse) return;
            // An SSE response stays open, so every chunk that completed a line
            // wakes the reader; a payload straddling two chunks is joined by the
            // reader's own line buffer, which is the only lossless way to decode it.
            entry.carry += chunk;
            // A line the server never terminates would grow without bound; it is
            // undecodable either way, so it is dropped rather than kept.
            if (entry.carry.length > MAX_RESPONSE_BYTES) entry.carry = "";
            if (entry.status !== 200) return;
            decodeSseLines(entry);
            if (entry.pending.length > 0) {
              yield* Queue.offer(entry.queue, frame).pipe(Effect.ignore);
            }
            return;
          }
          if (entry.sse && entry.status === 200) {
            // A terminal frame can cut the last line short of its terminator, and
            // that tail is still a whole payload: decode it before the reader is
            // woken for the last time.
            entry.carry += "\n";
            decodeSseLines(entry);
          }
          // The terminal frame ends the reader's stream once the frames it already
          // queued are drained, so a lost tail is not left open forever.
          yield* Queue.offer(entry.queue, frame).pipe(Effect.ignore);
          yield* Queue.end(entry.queue).pipe(Effect.ignore);
        }),
      ),
      Effect.ignore,
    ),
    scope,
  );

  const openFrame = Effect.fn("MiniMaxConnection.openFrame")(function* (
    frame: MiniMaxRequestFrame,
  ) {
    const queue = yield* Queue.unbounded<
      MiniMaxResponseFrame,
      MiniMaxConnectionError | Cause.Done
    >();
    inflight.set(frame.id, {
      queue,
      status: undefined,
      sse: frame.headers["accept"] === "text/event-stream",
      body: "",
      carry: "",
      pending: [],
    });
    yield* rpc
      .notify(MINIMAX_TRANSPORT_METHOD, { frame })
      .pipe(
        Effect.mapError(
          (cause: StdioJsonRpcError) => new MiniMaxConnectionError({ detail: cause.detail, cause }),
        ),
      );
    return queue;
  });

  const settleFrame = (id: string) =>
    Effect.sync(() => {
      inflight.delete(id);
    });

  // oxlint-disable-next-line t3code/prefer-effect-fn -- inline field, not a reusable function
  const call = <A>(
    decode: (value: unknown) => A | undefined,
    request: {
      readonly method: string;
      readonly path: string;
      readonly body?: unknown;
      readonly accept?: string;
    },
  ): Effect.Effect<A, MiniMaxConnectionError> =>
    Effect.gen(function* () {
      const id = `t3-${yield* Ref.getAndUpdate(nextFrameId, (value) => value + 1)}`;
      // DesktopService routes all live under the API prefix; callers pass the
      // route alone, so the prefix is always applied.
      const url = request.path.startsWith(MINIMAX_API_PREFIX)
        ? request.path
        : `${MINIMAX_API_PREFIX}${request.path.startsWith("/") ? request.path : `/${request.path}`}`;
      const frame: MiniMaxRequestFrame = {
        type: "request",
        id,
        method: request.method,
        url,
        headers: {
          ...(request.body === undefined ? {} : { "content-type": "application/json" }),
          ...(request.accept === undefined ? {} : { accept: request.accept }),
        },
        ...(request.body === undefined ? {} : { body: encodeJson(request.body) }),
      };
      const queue = yield* openFrame(frame);
      const terminal = yield* Effect.filterOrFail(
        Stream.fromQueue(queue).pipe(Stream.runHead),
        (value) => Option.isSome(value),
        () =>
          new MiniMaxConnectionError({
            detail: `The MiniMax app-server closed ${request.method} ${url} without a terminal frame.`,
          }),
      ).pipe(Effect.map((value) => Option.getOrThrow(value)));

      const entry = inflight.get(id);
      const status = entry?.status ?? 0;
      const body = entry?.body ?? "";
      yield* settleFrame(id);

      if (terminal.type === "stream-error") {
        return yield* new MiniMaxConnectionError({
          detail: `The MiniMax app-server failed ${request.method} ${url}.`,
          status,
          cause: terminal.error,
        });
      }
      if (status < 200 || status >= 300) {
        return yield* new MiniMaxConnectionError({
          detail: `MiniMax request ${request.method} ${url} failed: ${body.slice(0, 400)}`,
          status,
        });
      }
      const parsed = body.length === 0 ? undefined : Option.getOrUndefined(decodeUnknownJson(body));
      const decoded = parsed === undefined ? undefined : decode(parsed);
      if (decoded === undefined) {
        return yield* new MiniMaxConnectionError({
          detail: `MiniMax request ${request.method} ${url} returned an unreadable body.`,
          status,
        });
      }
      return decoded;
    });

  const stream = (request: {
    readonly method: string;
    readonly path: string;
    readonly body?: unknown;
  }): Stream.Stream<Record<string, unknown>, MiniMaxConnectionError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const id = `t3-s-${yield* Ref.getAndUpdate(nextFrameId, (value) => value + 1)}`;
        const url = request.path.startsWith(MINIMAX_API_PREFIX)
          ? request.path
          : `${MINIMAX_API_PREFIX}${request.path.startsWith("/") ? request.path : `/${request.path}`}`;
        const queue = yield* openFrame({
          type: "request",
          id,
          method: request.method,
          url,
          headers: {
            accept: "text/event-stream",
            ...(request.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(request.body === undefined ? {} : { body: encodeJson(request.body) }),
        });
        // Each chunk wakes the reader once; the payloads it completed are taken
        // here, so a line cut between two chunks is never decoded half-way.
        /**
         * A rejected request carries no `data:` line, and an open SSE queue never
         * ends, so the status has to be read off the frames themselves. Without
         * this a 503 is indistinguishable from a stream that has not spoken yet.
         */
        const rejectionOf = (frame: MiniMaxResponseFrame): MiniMaxConnectionError | undefined => {
          const entry = inflight.get(id);
          const status = entry?.status;
          if (frame.type === "stream-error") {
            return new MiniMaxConnectionError({
              detail: `The MiniMax app-server failed ${request.method} ${url}.`,
              ...(status === undefined ? {} : { status }),
              cause: frame.error,
            });
          }
          if (
            frame.type === "stream-done" &&
            status !== undefined &&
            (status < 200 || status >= 300)
          ) {
            return new MiniMaxConnectionError({
              detail: `MiniMax request ${request.method} ${url} failed: ${(entry?.body ?? "").slice(0, 400)}`,
              status,
            });
          }
          return undefined;
        };
        return Stream.fromQueue(queue).pipe(
          Stream.mapEffect((frame) =>
            Effect.gen(function* () {
              const rejection = rejectionOf(frame);
              if (rejection !== undefined) return yield* rejection;
              const entry = inflight.get(id);
              if (entry === undefined) return [];
              return drainSseEvents(entry).flatMap((parsed) => {
                const record = asFrameRecord(parsed);
                return record === undefined ? [] : [unwrapRuntimeEvent(record)];
              });
            }),
          ),
          Stream.flatMap((batch) => Stream.fromIterable(batch)),
          Stream.ensuring(settleFrame(id)),
        );
      }),
    );

  const events = Stream.unwrap(
    Effect.gen(function* () {
      const id = `t3-events-${yield* Ref.getAndUpdate(nextFrameId, (value) => value + 1)}`;
      const queue = yield* openFrame({
        type: "request",
        id,
        method: "GET",
        url: `${MINIMAX_API_PREFIX}/events`,
        headers: { accept: "text/event-stream" },
      });
      // A terminal frame ends the reader after the frames already queued, so a
      // lost tail cannot leave the stream open forever.
      return Stream.fromQueue(queue).pipe(
        Stream.mapEffect(() =>
          Effect.sync(() => {
            const entry = inflight.get(id);
            if (entry === undefined) return [];
            return drainSseEvents(entry).flatMap((parsed) => {
              const event = Option.getOrUndefined(decodeMiniMaxEvent(parsed));
              return event === undefined ? [] : [event];
            });
          }),
        ),
        Stream.flatMap((batch) => Stream.fromIterable(batch)),
        Stream.ensuring(settleFrame(id)),
      );
    }),
  );

  const connection: MiniMaxConnection = {
    initialize,
    version: initialize.serverInfo?.version ?? "unknown",
    call,
    events,
    stream,
    close: Scope.close(scope, Exit.void),
  };
  return connection;
});

export type { StdioJsonRpcConnection };
