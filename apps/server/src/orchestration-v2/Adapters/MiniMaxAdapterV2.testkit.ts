import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderReplayTranscript } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { MiniMaxSettings } from "@t3tools/provider-minimax/settings";
import {
  makeMiniMaxAdapterV2,
  makeMiniMaxConnection,
  MINIMAX_DRIVER_KIND,
} from "@t3tools/provider-minimax/server";
import type { ProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type { OrchestratorV2ProviderReplayHarness } from "../testkit/ProviderReplayHarness.ts";
import { makeNativeStdioReplayConnection, NativeStdioReplayError } from "./NativeStdioReplay.ts";

const MINIMAX_REPLAY_SETTINGS = Schema.decodeSync(MiniMaxSettings)({ enabled: true });

export class MiniMaxReplayTranscriptDecodeError extends Schema.TaggedError<MiniMaxReplayTranscriptDecodeError>()(
  "MiniMaxReplayTranscriptDecodeError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * A replay connection for MiniMax Code. The transcript answers the adapter's
 * requests and replays the recorded server frames, while the adapter's own
 * handshake, frame decoding and tunnel handling stay in place.
 */
const makeMiniMaxReplayConnection = (transcript: ProviderReplayTranscript) =>
  makeMiniMaxConnection({
    binaryPath: "mcode",
    cwd: process.cwd(),
    environment: {},
    region: "cn",
    makeWire: (wire) =>
      Effect.succeed(
        makeNativeStdioReplayConnection({
          driver: MINIMAX_DRIVER_KIND,
          transcript,
          onRequest: (request) => wire.onRequest(request),
        }),
      ),
  });

function layerMiniMaxProviderAdapterRegistryReplay(
  transcript: ProviderReplayTranscript,
  options: { readonly replayGate?: ProviderReplayGate } = {},
) {
  const layerHost = TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const adapter = yield* makeMiniMaxAdapterV2({
        instanceId: ProviderInstanceId.make("minimaxCode"),
        settings: MINIMAX_REPLAY_SETTINGS,
        environment: {},
        makeConnection: (() =>
          makeMiniMaxReplayConnection(transcript).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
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

export const MiniMaxOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  ProviderReplayTranscript,
  MiniMaxReplayTranscriptDecodeError | NativeStdioReplayError
> = {
  driver: MINIMAX_DRIVER_KIND,
  decodeTranscript: (transcript) => {
    if (transcript.provider !== MINIMAX_DRIVER_KIND) {
      return Effect.fail(
        new MiniMaxReplayTranscriptDecodeError({
          detail: `Expected a ${MINIMAX_DRIVER_KIND} transcript, got ${transcript.provider}.`,
        }),
      );
    }
    return Effect.succeed(transcript);
  },
  makeProviderAdapterRegistryLayer: layerMiniMaxProviderAdapterRegistryReplay,
};
