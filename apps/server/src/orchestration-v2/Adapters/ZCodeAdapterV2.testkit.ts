import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderReplayTranscript } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { StdioJsonRpcRequestResult } from "@t3tools/provider-core/server/stdioJsonRpc";
import { ZCodeSettings } from "@t3tools/provider-zcode/settings";
import {
  makeZCodeAdapterV2,
  makeZCodeConnection,
  ZCODE_DRIVER_KIND,
} from "@t3tools/provider-zcode/server";
import type { ProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type { OrchestratorV2ProviderReplayHarness } from "../testkit/ProviderReplayHarness.ts";
import { makeNativeStdioReplayConnection, NativeStdioReplayError } from "./NativeStdioReplay.ts";

const ZCODE_REPLAY_SETTINGS = Schema.decodeSync(ZCodeSettings)({ enabled: true });

export class ZCodeReplayTranscriptDecodeError extends Schema.TaggedError<ZCodeReplayTranscriptDecodeError>()(
  "ZCodeReplayTranscriptDecodeError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * A replay connection for ZCode. The transcript answers the adapter's requests
 * and replays the recorded server frames, while ZCode's own client-bound
 * request handling stays in place, so a replay proves the adapter's frame
 * mapping without a `zcode app-server` process.
 */
const makeZCodeReplayConnection = (transcript: ProviderReplayTranscript) =>
  makeZCodeConnection({
    binaryPath: "zcode",
    cwd: process.cwd(),
    environment: {},
    responder: {
      runtimePreferences: () => Effect.succeed({}),
      permission: () => Effect.succeed({ type: "result" as const, result: { decision: "cancel" } }),
      userInput: () => Effect.succeed({ type: "result" as const, result: { answers: {} } }),
    },
    // ZCode's own client-bound request handling stays in place; the replay wire
    // hands each request to it and consumes the recorded reply that follows.
    makeWire: (wire) =>
      Effect.succeed(
        makeNativeStdioReplayConnection({
          driver: ZCODE_DRIVER_KIND,
          transcript,
          onRequest: (request) =>
            wire.onRequest(request) as Effect.Effect<StdioJsonRpcRequestResult>,
        }),
      ),
  });

function layerZCodeProviderAdapterRegistryReplay(
  transcript: ProviderReplayTranscript,
  options: { readonly replayGate?: ProviderReplayGate } = {},
) {
  const layerHost = TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const sessionScope = yield* Scope.make();
      const adapter = yield* makeZCodeAdapterV2({
        instanceId: ProviderInstanceId.make("zcode"),
        settings: ZCODE_REPLAY_SETTINGS,
        environment: {},
        makeConnection: (() =>
          makeZCodeReplayConnection(transcript).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            // The adapter owns the session scope; the connection must close with it.
            Effect.provideService(Scope.Scope, sessionScope),
          )) as never,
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
    Layer.merge(
      Layer.effectDiscard(
        Effect.addFinalizer(() => Effect.sync(() => options.replayGate?.releaseAll())),
      ),
    ),
  );
}

export const ZCodeOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  ProviderReplayTranscript,
  ZCodeReplayTranscriptDecodeError | NativeStdioReplayError
> = {
  driver: ZCODE_DRIVER_KIND,
  decodeTranscript: (transcript) => {
    if (transcript.provider !== ZCODE_DRIVER_KIND) {
      return Effect.fail(
        new ZCodeReplayTranscriptDecodeError({
          detail: `Expected a ${ZCODE_DRIVER_KIND} transcript, got ${transcript.provider}.`,
        }),
      );
    }
    return Effect.succeed(transcript);
  },
  makeProviderAdapterRegistryLayer: layerZCodeProviderAdapterRegistryReplay,
};
