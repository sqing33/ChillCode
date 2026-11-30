// Records a Kimi Code replay transcript through the real orchestrator and
// KimiAdapterV2, driving a real `kimi web` server. Run from apps/server:
//   node scripts/record-kimi-server-replay-fixture.ts --scenario kimi_basic_turn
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
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import { FetchHttpClient } from "effect/http";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { KimiSettings } from "@t3tools/provider-kimi/settings";
import {
  KIMI_DRIVER_KIND,
  makeKimiAdapterV2,
  makeKimiServer,
  type KimiServerHandle,
} from "@t3tools/provider-kimi/server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { makeCheckpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

import {
  nativeHttpCallEntry,
  nativeHttpFrameEntry,
  nativeHttpReplayHeader,
} from "../src/orchestration-v2/Adapters/NativeHttpReplay.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import { provideDeterministicTestRuntime } from "../src/orchestration-v2/testkit/DeterministicRuntime.ts";
import { ORCHESTRATOR_REPLAY_FIXTURES } from "../src/orchestration-v2/testkit/fixtures/index.ts";
import { materializeFixtureInput } from "../src/orchestration-v2/testkit/fixtures/shared.ts";
import { runOrchestratorV2ProviderReplayScenario } from "../src/orchestration-v2/testkit/ProviderReplayHarness.ts";

function readArgValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const scenario = readArgValue("--scenario") ?? "kimi_basic_turn";
const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find((entry) => entry.name === scenario);
const variant = fixture?.providers.find((provider) => provider.driver === KIMI_DRIVER_KIND);
if (fixture === undefined || variant === undefined) {
  const names = ORCHESTRATOR_REPLAY_FIXTURES.filter((entry) =>
    entry.providers.some((provider) => provider.driver === KIMI_DRIVER_KIND),
  ).map((entry) => entry.name);
  throw new Error(`Pass --scenario with a fixture that registers Kimi Code: ${names.join(", ")}`);
}

const kimiBinary = process.env.T3_KIMI_BIN ?? "kimi";
const CLOCK_TICK = Duration.millis(20);

/**
 * The replay harness runs on a TestClock, but a live Kimi server and its HTTP
 * deadlines need wall time. This follows the wall clock and advances the test
 * clock alongside it, so provider timers fire while replay steps stay deterministic.
 */
const followWallClock = Effect.gen(function* () {
  while (true) {
    yield* TestClock.withLive(Effect.sleep(CLOCK_TICK));
    yield* TestClock.adjust(CLOCK_TICK);
  }
});
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeKimiSettings = Schema.decodeSync(KimiSettings);

const writeTranscript = Effect.fn("writeKimiTranscript")(function* (
  scenarioName: string,
  entries: ReadonlyArray<ProviderReplayEntry>,
  outputPath: string,
) {
  const fs = yield* Effect.promise(async () => await import("node:fs/promises"));
  const lines = [
    encodeJson(nativeHttpReplayHeader({ driver: KIMI_DRIVER_KIND, scenario: scenarioName })),
    ...entries.map((entry) => encodeJson(entry)),
  ];
  yield* Effect.promise(() => fs.writeFile(outputPath, `${lines.join("\n")}\n`, "utf8"));
  yield* Console.log(`Wrote ${entries.length} entries to ${outputPath}`);
});

const program = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const entries: Array<ProviderReplayEntry> = [];
  const workspace = yield* Effect.promise(() => makeCheckpointWorkspace(scenario));

  // Kimi's server takes longer to start than the orchestrator's turn-start
  // deadline allows, so it is started here and the adapter adopts it. This is
  // also the production path: T3 Code reuses a running Kimi server.
  yield* Console.log(`[record] starting ${kimiBinary} web for cwd=${workspace}`);
  const sharedServer = yield* makeKimiServer({
    binaryPath: kimiBinary,
    homePath: undefined,
    port: 0,
    reuseRunningServer: false,
    environment: process.env,
    cwd: workspace,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );
  yield* Console.log(`[record] server ready at ${sharedServer.baseUrl}`);
  // The recorder makes its own calls, so it needs the token the server issued.
  const authorized = HttpClient.mapRequest(
    httpClient,
    HttpClientRequest.setHeader("Authorization", `Bearer ${sharedServer.token}`),
  );

  const layerHost = TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  /**
   * The recorder wraps the live handle: every REST exchange and socket frame the
   * adapter causes is written before it reaches Kimi or the adapter.
   */
  /**
   * The recorder wraps the shared handle: every REST exchange and socket frame
   * the adapter causes is written before it reaches Kimi or the adapter.
   */
  const recordingHandle: KimiServerHandle = {
    ...sharedServer,
    // oxlint-disable-next-line t3code/prefer-effect-fn -- inline field, not a reusable function
    data: <A>(
      decode: (value: unknown) => A | undefined,
      path: string,
      init?: { readonly method?: string; readonly body?: unknown },
    ): Effect.Effect<A, never> =>
      Effect.gen(function* () {
        const method = init?.method ?? "GET";
        const url = `${sharedServer.baseUrl}${path}`;
        const base = method === "POST" ? HttpClientRequest.post(url) : HttpClientRequest.get(url);
        const request =
          init?.body === undefined
            ? base
            : base.pipe(HttpClientRequest.bodyText(encodeJson(init.body), "application/json"));
        const response = yield* authorized.execute(request);
        const text = yield* response.text;
        const raw = text.length === 0 ? undefined : Option.getOrUndefined(decodeUnknownJson(text));
        const decoded = raw === undefined ? undefined : decode(raw);
        entries.push(
          nativeHttpCallEntry({
            method,
            path,
            ...(init?.body === undefined ? {} : { body: init.body }),
            status: response.status,
            response: raw,
          }),
        );
        return decoded as A;
      }).pipe(Effect.orDie),
    streamTranscript: (options) =>
      sharedServer.streamTranscript(options).pipe(
        Stream.tap((frame) =>
          Effect.sync(() => {
            entries.push(nativeHttpFrameEntry({ direction: "received", frame }));
          }),
        ),
      ),
    sendControl: (frame) =>
      Effect.sync(() => {
        entries.push(nativeHttpFrameEntry({ direction: "sent", frame }));
      }).pipe(Effect.andThen(sharedServer.sendControl(frame))),
  };

  const registryLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const adapter = yield* makeKimiAdapterV2({
        instanceId: ProviderInstanceId.make("kimiCode"),
        settings: decodeKimiSettings({ enabled: true }),
        environment: process.env,
        makeServer: (() => Effect.succeed(recordingHandle)) as never,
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
    yield* runOrchestratorV2ProviderReplayScenario(
      {
        name: `${fixture.name}/kimi:record`,
        transcript: {
          provider: KIMI_DRIVER_KIND,
          protocol: "t3.native-http",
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
        driver: KIMI_DRIVER_KIND,
        decodeTranscript: (transcript: ProviderReplayTranscript) => Effect.succeed(transcript),
        makeProviderAdapterRegistryLayer: () => registryLayer,
      },
    );
  }).pipe(Effect.scoped);

  const outputPath = new URL(
    `../src/orchestration-v2/testkit/fixtures/${scenario}/kimi_transcript.ndjson`,
    import.meta.url,
  ).pathname;
  yield* provideDeterministicTestRuntime(scenarioRun).pipe(
    // A run that fails still has the frames that explain why, so they are written
    // before the failure propagates.
    Effect.onError(() => writeTranscript(fixture.name, entries, outputPath)),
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
