// Owns the `dsh-mobile-plugin` headless host this driver talks to. The plugin
// boots the same dsh-base + dsh-web-app composition the desktop app runs, so a
// session started here is the same session the desktop app shows.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

import {
  decodeDshHealth,
  DSH_API_PREFIX,
  DSH_DEFAULT_PORT,
  type DshStreamFrame,
  decodeDshStreamFrame,
} from "./protocol.ts";

const HOST_READY_TIMEOUT = "90 seconds";
const HEALTH_POLL_INTERVAL = "400 millis";
const MAX_OUTPUT_TAIL_BYTES = 32 * 1024;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export class DshHostError extends Schema.TaggedError<DshHostError>()("DshHostError", {
  detail: Schema.String,
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.status === undefined ? this.detail : `${this.detail} (HTTP ${this.status})`;
  }
}

export interface DshHost {
  readonly baseUrl: string;
  readonly version: string;
  /** One `/api/mobile/v1` call; the body is decoded JSON. */
  readonly call: <A>(
    decode: (value: unknown) => A | undefined,
    input: {
      readonly method?: string;
      readonly path: string;
      readonly body?: unknown;
    },
  ) => Effect.Effect<A, DshHostError>;
  /** The session stream, decoded into frames. */
  readonly stream: (input: {
    readonly sessionId: string;
  }) => Stream.Stream<DshStreamFrame, DshHostError>;
  readonly close: Effect.Effect<void>;
}

export interface MakeDshHostInput {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly deviceCredential: string;
  readonly port: number;
}

/**
 * Starts the mobile host and waits for its health route. The device credential
 * is required: the mobile API refuses every route without one.
 */
export const makeDshHost = Effect.fn("makeDshHost")(function* (input: MakeDshHostInput) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const parentScope = yield* Effect.scope;
  const scope = yield* Scope.make();
  yield* Scope.addFinalizer(parentScope, Scope.close(scope, Exit.void));

  if (input.deviceCredential.length === 0) {
    return yield* new DshHostError({
      detail:
        "DSH needs a paired device credential. Run `dsh-mobile-plugin-pair` and paste the credential into this instance's settings.",
    });
  }

  const port = input.port === 0 ? DSH_DEFAULT_PORT : input.port;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(input.binaryPath, [], {
        cwd: input.cwd,
        env: {
          ...input.environment,
          DSH_MOBILE_PROFILE: input.environment["DSH_MOBILE_PROFILE"] ?? "mobile",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new DshHostError({
            detail: `Failed to start \`${input.binaryPath}\`.`,
            cause,
          }),
      ),
      Effect.provideService(Scope.Scope, scope),
    );

  const announced = yield* Ref.make<{ readonly baseUrl?: string }>({});
  let stdoutTail = "";
  let stderrTail = "";

  yield* Effect.forkIn(
    child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          stdoutTail = `${stdoutTail}${chunk}`.slice(-MAX_OUTPUT_TAIL_BYTES);
          // The host prints the URL it bound; 127.0.0.1 keeps the tunnel local.
          const local = /https?:\/\/127\.0\.0\.1:(\d+)/.exec(stdoutTail)?.[1];
          const anyPort = /(?::|\bport\s+)(\d{4,5})\b/i.exec(stdoutTail)?.[1];
          const resolved = local ?? anyPort;
          if (resolved !== undefined) {
            yield* Ref.set(announced, { baseUrl: `http://127.0.0.1:${resolved}` });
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
    Ref.get(announced).pipe(
      Effect.filterOrFail(
        (current): current is { readonly baseUrl: string } => current.baseUrl !== undefined,
        () => new DshHostError({ detail: "The DSH mobile host has not reported an address yet." }),
      ),
      Effect.map((current) => current.baseUrl),
    ),
    Schedule.spaced(HEALTH_POLL_INTERVAL),
  ).pipe(
    Effect.timeout(HOST_READY_TIMEOUT),
    // A host that prints no address still serves its configured port.
    Effect.orElseSucceed(() => `http://127.0.0.1:${port}`),
  );

  const authorized = HttpClient.mapRequest(
    httpClient,
    HttpClientRequest.setHeader("X-Dsh-Device-Credential", input.deviceCredential),
  );

  const probe = Effect.retry(
    authorized.execute(HttpClientRequest.get(`${baseUrl}${DSH_API_PREFIX}/health`)).pipe(
      Effect.filterOrFail(
        (response) => response.status >= 200 && response.status < 300,
        (response) =>
          new DshHostError({
            detail: `The DSH mobile host answered ${response.status}.`,
            status: response.status,
          }),
      ),
      Effect.mapError((cause) =>
        cause._tag === "DshHostError"
          ? cause
          : new DshHostError({ detail: "The DSH mobile host is not reachable yet.", cause }),
      ),
    ),
    Schedule.spaced(HEALTH_POLL_INTERVAL),
  ).pipe(
    Effect.timeout(HOST_READY_TIMEOUT),
    Effect.catch(
      (cause) =>
        new DshHostError({
          detail: `The DSH mobile host at ${baseUrl} never became healthy.${
            stderrTail.length === 0 ? "" : ` stderr: ${stderrTail.slice(-500)}`
          }`,
          cause,
        }),
    ),
  );
  const healthResponse = yield* probe;
  const healthText = yield* healthResponse.text.pipe(Effect.orElseSucceed(() => ""));
  const health = Option.getOrUndefined(
    decodeDshHealth(Option.getOrUndefined(decodeUnknownJson(healthText))),
  );
  // The health route reports the plugin's own API version; `dsh --version` owns
  // the harness version, which the snapshot reads separately.
  const version = health?.apiVersion ?? "unknown";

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

  const call = <A>(
    decode: (value: unknown) => A | undefined,
    request: { readonly method?: string; readonly path: string; readonly body?: unknown },
  ): Effect.Effect<A, DshHostError> => {
    const url = `${baseUrl}${DSH_API_PREFIX}${request.path}`;
    const base =
      (request.method ?? "GET") === "POST"
        ? HttpClientRequest.post(url)
        : HttpClientRequest.get(url);
    const withBody =
      request.body === undefined
        ? base
        : base.pipe(HttpClientRequest.bodyText(encodeJson(request.body), "application/json"));
    return authorized
      .execute(withBody.pipe(HttpClientRequest.bearerToken(input.deviceCredential)))
      .pipe(
        Effect.mapError(
          (cause) => new DshHostError({ detail: `DSH request ${url} failed.`, cause }),
        ),
        Effect.flatMap((response) =>
          response.text.pipe(
            Effect.map((text) => ({ response, text })),
            Effect.mapError(
              (cause) => new DshHostError({ detail: `DSH request ${url} failed.`, cause }),
            ),
          ),
        ),
        Effect.flatMap(({ response, text }) => {
          if (response.status < 200 || response.status >= 300) {
            return Effect.fail(
              new DshHostError({
                detail: `DSH request ${request.method ?? "GET"} ${request.path} failed: ${text.slice(0, 400)}`,
                status: response.status,
              }),
            );
          }
          const parsed =
            text.length === 0 ? undefined : Option.getOrUndefined(decodeUnknownJson(text));
          const decoded = parsed === undefined ? undefined : decode(parsed);
          return decoded === undefined
            ? Effect.fail(
                new DshHostError({
                  detail: `DSH request ${request.method ?? "GET"} ${request.path} returned an unreadable body.`,
                  status: response.status,
                }),
              )
            : Effect.succeed(decoded);
        }),
      );
  };

  const stream = (options: {
    readonly sessionId: string;
  }): Stream.Stream<DshStreamFrame, DshHostError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const response = yield* authorized
          .execute(
            HttpClientRequest.get(
              `${baseUrl}${DSH_API_PREFIX}/session/stream?sessionId=${encodeURIComponent(options.sessionId)}`,
            ).pipe(HttpClientRequest.bearerToken(input.deviceCredential)),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new DshHostError({ detail: "Failed to open the DSH session stream.", cause }),
            ),
          );
        if (response.status < 200 || response.status >= 300) {
          return yield* new DshHostError({
            detail: `The DSH session stream answered ${response.status}.`,
            status: response.status,
          });
        }
        // The plugin serves newline-delimited frames; a partial line at a chunk
        // boundary is buffered until its terminator arrives.
        let buffered = "";
        return response.stream.pipe(
          Stream.decodeText(),
          Stream.mapError(
            (cause: unknown) =>
              new DshHostError({ detail: "The DSH session stream failed.", cause }),
          ),
          // A partial line at a chunk boundary is held until its terminator arrives.
          Stream.flatMap((chunk: string) => {
            buffered += chunk;
            const lines = buffered.split("\n");
            buffered = lines.pop() ?? "";
            return Stream.fromIterable(lines);
          }),
          Stream.map((line: string) => {
            const trimmed = line.trim();
            if (trimmed.length === 0) return undefined;
            const withoutPrefix = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
            const parsed = Option.getOrUndefined(decodeUnknownJson(withoutPrefix));
            return parsed === undefined
              ? undefined
              : Option.getOrUndefined(decodeDshStreamFrame(parsed));
          }),
          Stream.filter((frame): frame is DshStreamFrame => frame !== undefined),
        );
      }),
    );

  const host: DshHost = { baseUrl, version, call, stream, close: Scope.close(scope, Exit.void) };
  return host;
});
