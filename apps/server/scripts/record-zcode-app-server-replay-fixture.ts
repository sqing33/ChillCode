// Records a ZCode app-server replay transcript through the real orchestrator and
// ZCodeAdapterV2, driving the real `zcode app-server`. Run from apps/server:
//   node scripts/record-zcode-app-server-replay-fixture.ts --scenario zcode_basic_turn
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderInstanceId,
  type ProviderReplayEntry,
  type ProviderReplayTranscript,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  makeStdioJsonRpc,
  type StdioJsonRpcConnection,
  type StdioJsonRpcRequest,
  type StdioJsonRpcRequestResult,
} from "@t3tools/provider-core/server/stdioJsonRpc";
import { ZCodeSettings } from "@t3tools/provider-zcode/settings";
import {
  makeZCodeAdapterV2,
  makeZCodeConnection,
  ZCODE_DRIVER_KIND,
} from "@t3tools/provider-zcode/server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { makeCheckpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

import {
  nativeStdioFrameEntry,
  nativeStdioReplayHeader,
} from "../src/orchestration-v2/Adapters/NativeStdioReplay.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import { provideDeterministicTestRuntime } from "../src/orchestration-v2/testkit/DeterministicRuntime.ts";
import { ORCHESTRATOR_REPLAY_FIXTURES } from "../src/orchestration-v2/testkit/fixtures/index.ts";
import { materializeFixtureInput } from "../src/orchestration-v2/testkit/fixtures/shared.ts";
import { runOrchestratorV2ProviderReplayScenario } from "../src/orchestration-v2/testkit/ProviderReplayHarness.ts";

function readArgValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const scenario = readArgValue("--scenario") ?? "zcode_basic_turn";
const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find((entry) => entry.name === scenario);
const variant = fixture?.providers.find((provider) => provider.driver === ZCODE_DRIVER_KIND);
if (fixture === undefined || variant === undefined) {
  const names = ORCHESTRATOR_REPLAY_FIXTURES.filter((entry) =>
    entry.providers.some((provider) => provider.driver === ZCODE_DRIVER_KIND),
  ).map((entry) => entry.name);
  throw new Error(`Pass --scenario with a fixture that registers ZCode: ${names.join(", ")}`);
}

const zcodeBinary = process.env.T3_ZCODE_BIN ?? "zcode";
const CLOCK_TICK = Duration.millis(20);

/**
 * The replay harness runs on a TestClock, but a live app-server needs wall time.
 * This follows the wall clock and advances the test clock alongside it.
 */
const followWallClock = Effect.gen(function* () {
  while (true) {
    yield* TestClock.withLive(Effect.sleep(CLOCK_TICK));
    yield* TestClock.adjust(CLOCK_TICK);
  }
});
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeZCodeSettings = Schema.decodeSync(ZCodeSettings);

const writeTranscript = Effect.fn("writeZCodeTranscript")(function* (
  scenarioName: string,
  entries: ReadonlyArray<ProviderReplayEntry>,
  outputPath: string,
) {
  const fs = yield* Effect.promise(async () => await import("node:fs/promises"));
  const lines = [
    encodeJson(nativeStdioReplayHeader({ driver: ZCODE_DRIVER_KIND, scenario: scenarioName })),
    ...entries.map((entry) => encodeJson(entry)),
  ];
  yield* Effect.promise(() => fs.writeFile(outputPath, `${lines.join("\n")}\n`, "utf8"));
  yield* Console.log(`Wrote ${entries.length} entries to ${outputPath}`);
});

let wireRef: StdioJsonRpcConnection | undefined;
const yieldConsole = (message: string) => process.stderr.write(`${message}\n`);

const program = Effect.gen(function* () {
  const entries: Array<ProviderReplayEntry> = [];
  const workspace = yield* Effect.promise(() => makeCheckpointWorkspace(scenario));
  yield* Console.log(`[record] driving ${zcodeBinary} app-server for cwd=${workspace}`);

  const layerHost = TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  /**
   * The recorder wraps the real wire: every frame the adapter sends and every
   * frame the server returns is written before it reaches the other side.
   */
  const recordingWire = (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly onRequest: (request: StdioJsonRpcRequest) => Effect.Effect<StdioJsonRpcRequestResult>;
  }) =>
    makeStdioJsonRpc({
      command: input.command,
      args: input.args,
      cwd: input.cwd,
      env: input.environment,
      detached: false,
      // ZCode rejects any frame carrying the envelope key.
      jsonRpcEnvelope: false,
      onRequest: (request) =>
        Effect.sync(() => {
          yieldConsole(`[record] server request ${request.method}`);
          entries.push(nativeStdioFrameEntry({ direction: "received", frame: request }));
        }).pipe(
          Effect.andThen(input.onRequest(request)),
          Effect.tap((result) =>
            Effect.sync(() => {
              entries.push(
                nativeStdioFrameEntry({
                  direction: "sent",
                  frame: {
                    id: request.id,
                    ...(result.type === "result"
                      ? { result: result.result }
                      : { error: { code: result.code, message: result.message } }),
                  },
                }),
              );
            }),
          ),
        ),
    }).pipe(
      Effect.tap((c) =>
        Effect.sync(() => {
          wireRef = c;
          yieldConsole("[record] wire spawned");
        }),
      ),
      Effect.map((connection): StdioJsonRpcConnection => ({
        ...connection,
        request: (method, params) =>
          connection.request(method, params).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                entries.push(
                  nativeStdioFrameEntry({
                    direction: "sent",
                    frame: { method, params },
                  }),
                  nativeStdioFrameEntry({
                    direction: "received",
                    frame: { result },
                  }),
                );
              }),
            ),
          ),
        notify: (method, params) =>
          connection.notify(method, params).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                entries.push(
                  nativeStdioFrameEntry({
                    direction: "sent",
                    frame: { method, params },
                  }),
                );
              }),
            ),
          ),
        notifications: connection.notifications.pipe(
          Stream.tap((notification) =>
            Effect.sync(() => {
              entries.push(
                nativeStdioFrameEntry({
                  direction: "received",
                  frame: {
                    jsonrpc: "2.0",
                    method: notification.method,
                    params: notification.params,
                  },
                }),
              );
            }),
          ),
        ),
      })),
    );

  const registryLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const adapter = yield* makeZCodeAdapterV2({
        instanceId: ProviderInstanceId.make("zcode"),
        settings: decodeZCodeSettings({ enabled: true, binaryPath: zcodeBinary }),
        environment: process.env,
        makeConnection: ((input: Parameters<typeof makeZCodeConnection>[0]) => {
          yieldConsole("[record] makeConnection override called");
          return makeZCodeConnection({ ...input, makeWire: recordingWire as never });
        }) as never,
      });
      return [adapter];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerHost,
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        FetchHttpClient.layer,
      ),
    ),
  );

  const materialized = yield* materializeFixtureInput({
    scenario: fixture.name,
    fixtureInput: fixture.buildInput(),
    driver: variant.driver,
    modelSelection: variant.modelSelection,
  }).pipe(Effect.provide(IdAllocator.layer));

  const scenarioRun = Effect.gen(function* () {
    yield* followWallClock.pipe(Effect.forkScoped);
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep("3 seconds");
          const tail = yield* wireRef?.stderrTail ?? Effect.succeed("");
          if (tail.length > 0) yieldConsole(`[record] stderr: ${tail.slice(-400)}`);
        }
      }).pipe(Effect.ignore),
    );
    yield* runOrchestratorV2ProviderReplayScenario(
      {
        name: `${fixture.name}/zcode:record`,
        transcript: {
          provider: ZCODE_DRIVER_KIND,
          protocol: "t3.native-stdio",
          version: "1",
          scenario: fixture.name,
          entries: [],
        },
        commands: materialized.commands,
        steps: materialized.steps,
        projectionThreadIds: materialized.projectionThreadIds,
        runtimePolicyOverride: { ...variant.runtimePolicyOverride, cwd: workspace },
      },
      {
        driver: ZCODE_DRIVER_KIND,
        decodeTranscript: (transcript: ProviderReplayTranscript) => Effect.succeed(transcript),
        makeProviderAdapterRegistryLayer: () => registryLayer,
      },
    );
  }).pipe(Effect.scoped);

  const outputPath = new URL(
    `../src/orchestration-v2/testkit/fixtures/${scenario}/zcode_transcript.ndjson`,
    import.meta.url,
  ).pathname;
  yield* provideDeterministicTestRuntime(scenarioRun).pipe(
    Effect.onError(() =>
      Effect.gen(function* () {
        yieldConsole(
          `[record] stderr: ${(yield* wireRef?.stderrTail ?? Effect.succeed("")).slice(-800)}`,
        );
        yield* writeTranscript(fixture.name, entries, outputPath);
      }),
    ),
  );
  yield* writeTranscript(fixture.name, entries, outputPath);
});

await Effect.runPromise(
  program.pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    Effect.scoped,
    Effect.orDie,
  ),
);
