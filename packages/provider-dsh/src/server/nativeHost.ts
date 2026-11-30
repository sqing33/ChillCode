// Owns the DSH host booted with T3 Code's own plugin mounted.
//
// The mobile plugin's API needs a paired device credential and confines
// sessions to registered workspaces. T3 runs on the same machine and drives the
// host's own `sessionController` through `t3-dsh-host`, so neither applies.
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

import { DshHostError, type DshHost } from "./host.ts";
import type { DshStreamFrame } from "./protocol.ts";

/** DSH's own web port, which the `web` profile binds and the plugin hangs off. */
const DSH_WEB_PORT = 3080;

const HOST_READY_TIMEOUT = "120 seconds";
const HEALTH_POLL_INTERVAL = "500 millis";
const MAX_OUTPUT_TAIL_BYTES = 32 * 1024;

const T3_PREFIX = "/api/t3/v1";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** The plugin's patch layer, which mounts it by absolute path into the profile. */
const patchOverlay = (pluginEntry: string) =>
  `- insert:\n    - id: t3-dsh-host\n      name: '${pluginEntry}'\n`;

export interface MakeDshNativeHostInput {
  readonly binaryPath: string;
  readonly pluginEntry: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly port: number;
}

/**
 * Boots `dsh --profile web` with the T3 plugin mounted and waits for its health
 * route. The web profile is what provides the host's web server, which the
 * plugin's routes hang off.
 */
export const makeDshNativeHost = Effect.fn("makeDshNativeHost")(function* (
  input: MakeDshNativeHostInput,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const parentScope = yield* Effect.scope;
  const scope = yield* Scope.make();
  yield* Scope.addFinalizer(parentScope, Scope.close(scope, Exit.void));

  const { mkdtemp, writeFile, rm } = yield* Effect.promise(
    async () => await import("node:fs/promises"),
  );
  const { join, dirname } = yield* Effect.promise(async () => await import("node:path"));
  const { tmpdir } = yield* Effect.promise(async () => await import("node:os"));

  const overlayDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "t3-dsh-")));
  const overlayPath = join(overlayDir, "t3-dsh-host.yml");
  yield* Effect.promise(() => writeFile(overlayPath, patchOverlay(input.pluginEntry), "utf8"));

  const port = input.port === 0 ? DSH_WEB_PORT : input.port;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        input.binaryPath,
        // `--patch` is a launcher flag: anything after `--no-open` reaches the app
        // instead, which would drop the overlay and leave the plugin unmounted.
        ["--profile", "web", "--patch", overlayPath],
        {
          cwd: input.cwd,
          env: { ...input.environment },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          detached: true,
        },
      ),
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

  let stderrTail = "";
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

  const baseUrl = `http://127.0.0.1:${port}`;

  const probe = Effect.retry(
    httpClient.execute(HttpClientRequest.get(`${baseUrl}${T3_PREFIX}/health`)).pipe(
      Effect.filterOrFail(
        (response) => response.status >= 200 && response.status < 300,
        (response) =>
          new DshHostError({
            detail: `The DSH host answered ${response.status}.`,
            status: response.status,
          }),
      ),
      Effect.mapError((cause) =>
        cause._tag === "DshHostError"
          ? cause
          : new DshHostError({ detail: "The DSH host is not reachable yet.", cause }),
      ),
    ),
    Schedule.spaced(HEALTH_POLL_INTERVAL),
  ).pipe(
    Effect.timeout(HOST_READY_TIMEOUT),
    Effect.catch(
      (cause) =>
        new DshHostError({
          detail: `The DSH host at ${baseUrl} never became healthy.${
            stderrTail.length === 0 ? "" : ` stderr: ${stderrTail.slice(-2000)}`
          }`,
          cause,
        }),
    ),
  );
  yield* probe;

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
      yield* Effect.promise(() => rm(dirname(overlayPath), { recursive: true, force: true })).pipe(
        Effect.ignore,
      );
    }).pipe(Effect.ignore),
  );

  const nextId = yield* Ref.make(1);

  const call = <A>(
    decode: (value: unknown) => A | undefined,
    request: { readonly method?: string; readonly path: string; readonly body?: unknown },
  ): Effect.Effect<A, DshHostError> => {
    const url = `${baseUrl}${T3_PREFIX}${request.path}`;
    const base =
      (request.method ?? "GET") === "POST"
        ? HttpClientRequest.post(url)
        : HttpClientRequest.get(url);
    const withBody =
      request.body === undefined
        ? base
        : base.pipe(HttpClientRequest.bodyText(encodeJson(request.body), "application/json"));
    return httpClient.execute(withBody).pipe(
      Effect.mapError((cause) => new DshHostError({ detail: `DSH request ${url} failed.`, cause })),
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
        const response = yield* httpClient
          .execute(
            HttpClientRequest.get(
              `${baseUrl}${T3_PREFIX}/session/stream?sessionId=${encodeURIComponent(options.sessionId)}`,
            ),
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
        let buffered = "";
        return response.stream.pipe(
          Stream.decodeText(),
          Stream.mapError(
            (cause: unknown) =>
              new DshHostError({ detail: "The DSH session stream failed.", cause }),
          ),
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
              : ({
                  type: String((parsed as Record<string, unknown>)["type"] ?? "event"),
                  ...(parsed as Record<string, unknown>),
                } as DshStreamFrame);
          }),
          Stream.filter((frame): frame is DshStreamFrame => frame !== undefined),
        );
      }),
    );

  // The plugin's routes need the host to be ready before the first call.
  yield* Ref.update(nextId, (value) => value + 1);

  const host: DshHost = {
    baseUrl,
    version: "t3-native",
    call,
    stream,
    close: Scope.close(scope, Exit.void),
  };
  return host;
});
