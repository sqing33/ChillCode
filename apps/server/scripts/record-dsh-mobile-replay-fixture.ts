// Records a DSH replay transcript through the real orchestrator and DshAdapterV2,
// driving a real `dsh-mobile-plugin` host. Run from apps/server:
//   node scripts/record-dsh-mobile-replay-fixture.ts --scenario dsh_basic_turn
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
import { DshSettings } from "@t3tools/provider-dsh/settings";
import {
  DSH_DRIVER_KIND,
  makeDshAdapterV2,
  makeDshHost,
  type DshHost,
} from "@t3tools/provider-dsh/server";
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

const scenario = readArgValue("--scenario") ?? "dsh_basic_turn";
const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find((entry) => entry.name === scenario);
const variant = fixture?.providers.find((provider) => provider.driver === DSH_DRIVER_KIND);
if (fixture === undefined || variant === undefined) {
  const names = ORCHESTRATOR_REPLAY_FIXTURES.filter((entry) =>
    entry.providers.some((provider) => provider.driver === DSH_DRIVER_KIND),
  ).map((entry) => entry.name);
  throw new Error(`Pass --scenario with a fixture that registers DSH: ${names.join(", ")}`);
}

const hostBinary = process.env.T3_DSH_HOST_BIN ?? "dsh-mobile-plugin";
const deviceCredential = process.env.T3_DSH_DEVICE_CREDENTIAL ?? "";
if (deviceCredential.length === 0) {
  throw new Error("Set T3_DSH_DEVICE_CREDENTIAL to a paired device credential.");
}
const CLOCK_TICK = Duration.millis(20);

/**
 * The replay harness runs on a TestClock, but a live host and its HTTP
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
const decodeDshSettings = Schema.decodeSync(DshSettings);

const writeTranscript = Effect.fn("writeDshTranscript")(function* (
  scenarioName: string,
  entries: ReadonlyArray<ProviderReplayEntry>,
  outputPath: string,
) {
  const fs = yield* Effect.promise(async () => await import("node:fs/promises"));
  const lines = [
    encodeJson(nativeHttpReplayHeader({ driver: DSH_DRIVER_KIND, scenario: scenarioName })),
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

  // The host takes longer to start than the orchestrator's turn-start deadline
  // allows, so it is started here and the adapter adopts it. This is also the
  // production path: T3 Code owns a long-lived DSH mobile host.
  yield* Console.log(`[record] starting ${hostBinary} for cwd=${workspace}`);
  const sharedHost = yield* makeDshHost({
    binaryPath: hostBinary,
    cwd: workspace,
    environment: process.env,
    deviceCredential,
    port: 0,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );
  yield* Console.log(`[record] host ready at ${sharedHost.baseUrl} (${sharedHost.version})`);

  const layerHost = TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  /**
   * The recorder wraps the shared host: every exchange and stream frame the
   * adapter causes is written before it reaches DSH or the adapter.
   */
  const recordingHost: DshHost = {
    ...sharedHost,
    // oxlint-disable-next-line t3code/prefer-effect-fn -- inline field, not a reusable function
    call: <A>(
      decode: (value: unknown) => A | undefined,
      input: { readonly method?: string; readonly path: string; readonly body?: unknown },
    ): Effect.Effect<A, never> =>
      Effect.gen(function* () {
        const method = input.method ?? "GET";
        const url = `${sharedHost.baseUrl}${input.path}`;
        const base = method === "POST" ? HttpClientRequest.post(url) : HttpClientRequest.get(url);
        const request = (
          input.body === undefined
            ? base
            : base.pipe(HttpClientRequest.bodyText(encodeJson(input.body), "application/json"))
        ).pipe(HttpClientRequest.setHeader("X-Dsh-Device-Credential", deviceCredential));
        const response = yield* httpClient.execute(request);
        const text = yield* response.text;
        const raw = text.length === 0 ? undefined : Option.getOrUndefined(decodeUnknownJson(text));
        const decoded = raw === undefined ? undefined : decode(raw);
        entries.push(
          nativeHttpCallEntry({
            method,
            path: input.path,
            ...(input.body === undefined ? {} : { body: input.body }),
            status: response.status,
            response: raw,
          }),
        );
        return decoded as A;
      }).pipe(Effect.orDie),
    stream: (input) =>
      sharedHost.stream(input).pipe(
        Stream.tap((frame) =>
          Effect.sync(() => {
            entries.push(nativeHttpFrameEntry({ direction: "received", frame }));
          }),
        ),
      ),
  };

  const registryLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const adapter = yield* makeDshAdapterV2({
        instanceId: ProviderInstanceId.make("dsh"),
        settings: decodeDshSettings({ enabled: true, deviceCredential }),
        environment: process.env,
        makeHost: (() => Effect.succeed(recordingHost)) as never,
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
        name: `${fixture.name}/dsh:record`,
        transcript: {
          provider: DSH_DRIVER_KIND,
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
        driver: DSH_DRIVER_KIND,
        decodeTranscript: (transcript: ProviderReplayTranscript) => Effect.succeed(transcript),
        makeProviderAdapterRegistryLayer: () => registryLayer,
      },
    );
  }).pipe(Effect.scoped);

  const outputPath = new URL(
    `../src/orchestration-v2/testkit/fixtures/${scenario}/dsh_transcript.ndjson`,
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
