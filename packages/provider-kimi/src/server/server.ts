// Owns the Kimi Code server this driver talks to. Prefers a live instance the
// CLI or Kimi Code Desktop already registered under the home directory, so both
// surfaces share one process and one session store; otherwise it starts its own.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

import {
  decodeKimiServerInstance,
  decodeKimiSocketFrame,
  KIMI_DEFAULT_PORT,
  KIMI_WS_PATH,
  KimiEnvelope,
  KimiMeta,
  KimiModel,
  KimiPromptReceipt,
  KimiServerInstance,
  KimiSessionSummary,
  type KimiSocketFrame,
} from "./protocol.ts";

const SERVER_READY_TIMEOUT = "60 seconds";
const HEALTH_POLL_INTERVAL = "300 millis";
const MAX_OUTPUT_TAIL_BYTES = 32 * 1024;

export class KimiServerError extends Schema.TaggedError<KimiServerError>()("KimiServerError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const KimiMetaEnvelope = KimiEnvelope(Schema.NullOr(KimiMeta));
export const KimiModelsEnvelope = KimiEnvelope(
  Schema.Struct({ items: Schema.optional(Schema.Array(KimiModel)) }),
);
export const KimiSessionsEnvelope = KimiEnvelope(
  Schema.Struct({ items: Schema.optional(Schema.Array(KimiSessionSummary)) }),
);
export const KimiSessionEnvelope = KimiEnvelope(KimiSessionSummary);
export const KimiPromptEnvelope = KimiEnvelope(KimiPromptReceipt);

export const decodeKimiMetaEnvelope = Schema.decodeUnknownOption(KimiMetaEnvelope);
export const decodeKimiModelsEnvelope = Schema.decodeUnknownOption(KimiModelsEnvelope);
export const decodeKimiSessionsEnvelope = Schema.decodeUnknownOption(KimiSessionsEnvelope);
export const decodeKimiSessionEnvelope = Schema.decodeUnknownOption(KimiSessionEnvelope);
export const decodeKimiPromptEnvelope = Schema.decodeUnknownOption(KimiPromptEnvelope);

export interface KimiServerHandle {
  readonly baseUrl: string;
  readonly wsUrl: string;
  /** True when this driver adopted a server another process started. */
  readonly adopted: boolean;
  readonly version: string;
  /** The bearer token the server accepts; a recorder needs it for its own calls. */
  readonly token: string;
  /** Sends one request and decodes its `data` member. */
  readonly data: <A>(
    decode: (value: unknown) => A | undefined,
    path: string,
    init?: { readonly method?: string; readonly body?: unknown },
  ) => Effect.Effect<A, KimiServerError>;
  readonly streamTranscript: (input: {
    readonly sessionId: string;
    readonly agentId: string;
    readonly grade: "off" | "turn" | "block" | "delta";
  }) => Stream.Stream<KimiSocketFrame, KimiServerError>;
  /**
   * Sends one control frame on a session's transcript socket. Kimi aborts a
   * prompt this way, so the socket is shared with the subscription.
   */
  readonly sendControl: (frame: Record<string, unknown>) => Effect.Effect<void, KimiServerError>;
  readonly close: Effect.Effect<void>;
}

const readToken = Effect.fn("KimiServer.readToken")(function* (
  fileSystem: FileSystem.FileSystem,
  tokenPath: string,
) {
  const exists = yield* fileSystem.exists(tokenPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return Option.none<string>();
  const contents = yield* fileSystem.readFileString(tokenPath).pipe(Effect.orElseSucceed(() => ""));
  const trimmed = contents.trim();
  return trimmed.length === 0 ? Option.none<string>() : Option.some(trimmed);
});

/** Live instances another process registered, oldest first. */
const listLiveInstances = Effect.fn("KimiServer.listLiveInstances")(function* (
  fileSystem: FileSystem.FileSystem,
  instancesDir: string,
) {
  const path = yield* Path.Path;
  const entries = yield* fileSystem
    .readDirectory(instancesDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const decoded = yield* Effect.forEach(
    entries.filter((entry) => entry.endsWith(".json")),
    (entry) =>
      fileSystem.readFileString(path.join(instancesDir, entry)).pipe(
        Effect.map((contents) => Option.getOrUndefined(decodeKimiServerInstance(contents))),
        Effect.orElseSucceed(() => undefined),
      ),
    { concurrency: 4 },
  );
  const live: Array<KimiServerInstance> = [];
  for (const instance of decoded) {
    if (instance === undefined) continue;
    // The registry keeps dead rows until someone prunes them; signal 0 is the cheap probe.
    const alive = yield* Effect.sync(() => {
      try {
        process.kill(instance.pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (alive) live.push(instance);
  }
  return live.sort((left, right) => left.started_at - right.started_at);
});

/** Parses the `token=…` and `Local: http://host:port` the server prints on startup. */
const parseStartupOutput = (chunk: string) => {
  const baseUrl = /Local:\s+(http:\/\/[^\s/]+)/.exec(chunk)?.[1];
  return baseUrl === undefined ? {} : { baseUrl };
};

const readHealth = (httpClient: HttpClient.HttpClient, baseUrl: string, token: string) =>
  httpClient
    .execute(
      HttpClientRequest.get(`${baseUrl}/api/v1/healthz`).pipe(HttpClientRequest.bearerToken(token)),
    )
    .pipe(
      Effect.map((response) => response.status >= 200 && response.status < 300),
      Effect.orElseSucceed(() => false),
      Effect.timeoutOption("3 seconds"),
      Effect.map(Option.getOrElse(() => false)),
    );

const readVersion = (
  httpClient: HttpClient.HttpClient,
  baseUrl: string,
  token: string,
): Effect.Effect<string> =>
  httpClient
    .execute(
      HttpClientRequest.get(`${baseUrl}/api/v1/meta`).pipe(HttpClientRequest.bearerToken(token)),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.map((text) => {
        const decoded = Option.getOrUndefined(decodeUnknownJson(text));
        const meta =
          decoded === undefined
            ? undefined
            : Option.getOrUndefined(decodeKimiMetaEnvelope(decoded));
        return meta?.data?.server_version ?? "unknown";
      }),
      Effect.orElseSucceed(() => "unknown"),
    );

export interface MakeKimiServerInput {
  readonly binaryPath: string;
  readonly homePath: string | undefined;
  readonly port: number;
  readonly reuseRunningServer: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
}

/**
 * Resolves a reachable Kimi server. The returned handle is scoped: a server this
 * driver started is stopped when the scope closes; an adopted one is left alone.
 */
export const makeKimiServer = Effect.fn("makeKimiServer")(function* (input: MakeKimiServerInput) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const parentScope = yield* Effect.scope;
  const scope = yield* Scope.make();
  yield* Scope.addFinalizer(parentScope, Scope.close(scope, Exit.void));

  // The CLI reads its home from the environment, so a configured home has to reach the child too.
  const configuredHome =
    input.homePath !== undefined && input.homePath.length > 0 ? input.homePath : undefined;
  const envHome = input.environment["KIMI_CODE_HOME"];
  const home =
    configuredHome ??
    (envHome !== undefined && envHome.length > 0
      ? envHome
      : path.join(input.environment["HOME"] ?? ".", ".kimi-code"));
  const childEnv =
    configuredHome === undefined
      ? input.environment
      : { ...input.environment, KIMI_CODE_HOME: configuredHome };
  const tokenPath = path.join(home, "server.token");
  const instancesDir = path.join(home, "server", "instances");

  const token = yield* readToken(fileSystem, tokenPath);
  if (Option.isNone(token)) {
    return yield* new KimiServerError({
      detail:
        "Kimi Code has no server token yet. Run `kimi web` once, or open Kimi Code Desktop, so the home directory has server.token.",
    });
  }

  if (input.reuseRunningServer) {
    const instances = yield* listLiveInstances(fileSystem, instancesDir);
    for (const instance of instances) {
      const baseUrl = `http://${instance.host}:${instance.port}`;
      if (yield* readHealth(httpClient, baseUrl, token.value)) {
        const version = yield* readVersion(httpClient, baseUrl, token.value);
        return makeHandle({
          baseUrl,
          token: token.value,
          adopted: true,
          version,
          httpClient,
          scope,
        });
      }
    }
  }

  const args = [
    "web",
    "--no-open",
    "--port",
    String(input.port === 0 ? KIMI_DEFAULT_PORT : input.port),
  ];
  const child = yield* spawner
    .spawn(
      ChildProcess.make(input.binaryPath, args, {
        cwd: input.cwd,
        env: childEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new KimiServerError({
            detail: `Failed to start \`${input.binaryPath} web\`.`,
            cause,
          }),
      ),
      Effect.provideService(Scope.Scope, scope),
    );

  const startup = yield* Ref.make<{ readonly baseUrl?: string }>({});
  let stdoutTail = "";
  let stderrTail = "";

  yield* Effect.forkIn(
    child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          stdoutTail = `${stdoutTail}${chunk}`.slice(-MAX_OUTPUT_TAIL_BYTES);
          const parsed = parseStartupOutput(stdoutTail);
          if (parsed.baseUrl !== undefined) {
            yield* Ref.set(startup, { baseUrl: parsed.baseUrl });
          }
        }),
      ),
      Effect.ignore,
    ),
    scope,
  );
  yield* Effect.forkIn(
    child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          stderrTail = `${stderrTail}${chunk}`.slice(-MAX_OUTPUT_TAIL_BYTES);
        }),
      ),
      Effect.ignore,
    ),
    scope,
  );

  const baseUrl = yield* Effect.retry(
    Ref.get(startup).pipe(
      Effect.filterOrFail(
        (current): current is { readonly baseUrl: string } => current.baseUrl !== undefined,
        () => new KimiServerError({ detail: "The Kimi server has not reported an address yet." }),
      ),
      Effect.map((current) => current.baseUrl),
    ),
    Schedule.spaced(HEALTH_POLL_INTERVAL),
  ).pipe(
    Effect.timeout(SERVER_READY_TIMEOUT),
    Effect.catch(
      () =>
        new KimiServerError({
          detail: `The Kimi server did not report an address in time.${
            stderrTail.length === 0 ? "" : ` stderr: ${stderrTail.slice(-500)}`
          }`,
        }),
    ),
  );

  yield* Effect.retry(
    readHealth(httpClient, baseUrl, token.value).pipe(
      Effect.filterOrFail(
        (ok) => ok,
        () => new KimiServerError({ detail: "The Kimi server is not healthy yet." }),
      ),
    ),
    Schedule.spaced(HEALTH_POLL_INTERVAL),
  ).pipe(
    Effect.timeout(SERVER_READY_TIMEOUT),
    Effect.catch(
      () => new KimiServerError({ detail: `The Kimi server at ${baseUrl} never became healthy.` }),
    ),
  );

  yield* Scope.addFinalizer(
    scope,
    Effect.gen(function* () {
      const pid = child.pid;
      if (pid !== undefined) {
        yield* Effect.sync(() => {
          try {
            signalProcessGroup(pid, "SIGTERM");
          } catch {
            // The group is already gone.
          }
        });
      }
      yield* child.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore);
    }).pipe(Effect.ignore),
  );

  const version = yield* readVersion(httpClient, baseUrl, token.value);
  return makeHandle({ baseUrl, token: token.value, adopted: false, version, httpClient, scope });
});

/** Control frames carry their session in `payload.session_id`. */
const asControlSessionId = (frame: Record<string, unknown>): string => {
  const payload = frame["payload"];
  if (typeof payload === "object" && payload !== null) {
    const sessionId = (payload as Record<string, unknown>)["session_id"];
    if (typeof sessionId === "string" && sessionId.length > 0) return sessionId;
  }
  return "";
};

const makeHandle = (input: {
  readonly baseUrl: string;
  /** The bearer token the server accepts; a recorder needs it for its own calls. */
  readonly token: string;
  readonly adopted: boolean;
  readonly version: string;
  readonly httpClient: HttpClient.HttpClient;
  readonly scope: Scope.Closeable;
}): KimiServerHandle => {
  const wsBase = input.baseUrl.replace(/^http/, "ws");

  const data = <A>(
    decode: (value: unknown) => A | undefined,
    path: string,
    init?: { readonly method?: string; readonly body?: unknown },
  ): Effect.Effect<A, KimiServerError> => {
    const request =
      (init?.method ?? "GET") === "POST"
        ? HttpClientRequest.post(`${input.baseUrl}${path}`)
        : HttpClientRequest.get(`${input.baseUrl}${path}`);
    const withAuth = request.pipe(HttpClientRequest.bearerToken(input.token));
    const withBody =
      init?.body === undefined
        ? withAuth
        : withAuth.pipe(HttpClientRequest.bodyText(encodeJson(init.body), "application/json"));
    return input.httpClient.execute(withBody).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.mapError(
        (cause) =>
          new KimiServerError({
            detail: `Kimi request ${init?.method ?? "GET"} ${path} failed.`,
            cause,
          }),
      ),
      Effect.flatMap((text) => {
        const parsed = Option.getOrUndefined(decodeUnknownJson(text));
        const decoded = parsed === undefined ? undefined : decode(parsed);
        return decoded === undefined
          ? Effect.fail(
              new KimiServerError({
                detail: `Kimi request ${init?.method ?? "GET"} ${path} returned an unreadable body.`,
              }),
            )
          : Effect.succeed(decoded);
      }),
    );
  };

  /** Open transcript sockets, keyed by session, so control frames reuse them. */
  const sockets = new Map<string, WebSocket>();

  // oxlint-disable-next-line t3code/prefer-effect-fn -- inline field, not a reusable function
  const openSocket = (sessionId: string): Effect.Effect<WebSocket, KimiServerError> =>
    Effect.gen(function* () {
      const existing = sockets.get(sessionId);
      if (existing !== undefined && existing.readyState === 1) return existing;
      const socket = yield* Effect.try({
        try: () =>
          new WebSocket(`${wsBase}${KIMI_WS_PATH}`, {
            headers: { Authorization: `Bearer ${input.token}` },
          } as never),
        catch: (cause) =>
          new KimiServerError({ detail: "Failed to open the Kimi transcript socket.", cause }),
      });
      sockets.set(sessionId, socket);
      return socket;
    });

  const streamTranscript = (options: {
    readonly sessionId: string;
    readonly agentId: string;
    readonly grade: "off" | "turn" | "block" | "delta";
  }): Stream.Stream<KimiSocketFrame, KimiServerError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const frames = yield* Queue.unbounded<KimiSocketFrame, KimiServerError>();
        const socket = yield* openSocket(options.sessionId);

        let sequence = 0;
        const nextId = () => `t3-${++sequence}`;
        // The socket callbacks fire outside the Effect runtime, so they hand the
        // runtime plain promises rather than Effects that need services.
        const context = yield* Effect.context<never>();
        const offerFrame = (frame: KimiSocketFrame) =>
          Effect.runPromiseWith(context)(Queue.offer(frames, frame).pipe(Effect.ignore));
        const failFrames = (error: KimiServerError) =>
          Effect.runPromiseWith(context)(Queue.fail(frames, error).pipe(Effect.ignore));

        const subscribe = () => {
          socket.send(
            encodeJson({ type: "client_hello", id: nextId(), payload: { client: "t3code" } }),
          );
          socket.send(
            encodeJson({
              type: "subscribe_v2",
              id: nextId(),
              payload: {
                session_id: options.sessionId,
                transcript: { [options.agentId]: options.grade },
              },
            }),
          );
        };

        socket.onopen = subscribe;
        socket.onmessage = (event: MessageEvent) => {
          const raw = typeof event.data === "string" ? event.data : String(event.data);
          const frame = Option.getOrUndefined(decodeKimiSocketFrame(raw));
          if (frame === undefined) return;
          if (frame.type === "ping") {
            socket.send(encodeJson({ type: "pong" }));
            return;
          }
          // Handshake and acknowledgement frames carry no transcript content.
          if (frame.type === "ack" || frame.type === "server_hello") return;
          void offerFrame(frame);
        };
        socket.onerror = () => {
          void failFrames(
            new KimiServerError({ detail: "The Kimi transcript socket reported an error." }),
          );
        };
        socket.onclose = () => {
          sockets.delete(options.sessionId);
          void failFrames(new KimiServerError({ detail: "The Kimi transcript socket closed." }));
        };

        // A socket adopted from an earlier subscription is already open.
        if (socket.readyState === 1) subscribe();

        return Stream.fromQueue(frames);
      }),
    );

  // oxlint-disable-next-line t3code/prefer-effect-fn -- inline field, not a reusable function
  const sendControl = (frame: Record<string, unknown>): Effect.Effect<void, KimiServerError> =>
    Effect.gen(function* () {
      const sessionId = asControlSessionId(frame);
      const socket = yield* openSocket(sessionId);
      if (socket.readyState !== 1) {
        return yield* new KimiServerError({
          detail: "The Kimi transcript socket is not open for a control frame.",
        });
      }
      yield* Effect.try({
        try: () => socket.send(encodeJson(frame)),
        catch: (cause) =>
          new KimiServerError({ detail: "Failed to send a Kimi control frame.", cause }),
      });
    });

  return {
    baseUrl: input.baseUrl,
    wsUrl: `${wsBase}${KIMI_WS_PATH}`,
    adopted: input.adopted,
    version: input.version,
    token: input.token,
    data,
    streamTranscript,
    sendControl,
    close: Effect.gen(function* () {
      for (const socket of sockets.values()) {
        yield* Effect.sync(() => {
          try {
            socket.close();
          } catch {
            // Already closing.
          }
        });
      }
      sockets.clear();
      yield* Scope.close(input.scope, Exit.void);
    }),
  };
};
