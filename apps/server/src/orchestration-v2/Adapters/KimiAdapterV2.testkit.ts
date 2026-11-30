import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderReplayTranscript } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { KimiSettings } from "@t3tools/provider-kimi/settings";
import {
  KIMI_DRIVER_KIND,
  makeKimiAdapterV2,
  type KimiServerHandle,
} from "@t3tools/provider-kimi/server";
import type { KimiSocketFrame } from "@t3tools/provider-kimi/server";
import type { ProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type { OrchestratorV2ProviderReplayHarness } from "../testkit/ProviderReplayHarness.ts";
import { makeNativeHttpReplaySource, NativeHttpReplayError } from "./NativeHttpReplay.ts";

const KIMI_REPLAY_SETTINGS = Schema.decodeSync(KimiSettings)({ enabled: true });

export class KimiReplayTranscriptDecodeError extends Schema.TaggedError<KimiReplayTranscriptDecodeError>()(
  "KimiReplayTranscriptDecodeError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * A replay handle for Kimi Code. The transcript answers the adapter's REST calls
 * and replays the transcript socket's frames, so a replay proves the adapter's
 * own field mapping without a Kimi server.
 */
const makeKimiReplayServer = (transcript: ProviderReplayTranscript): KimiServerHandle => {
  const source = makeNativeHttpReplaySource({
    driver: KIMI_DRIVER_KIND,
    transcript,
  });
  return {
    baseUrl: "http://kimi.replay",
    wsUrl: "ws://kimi.replay",
    adopted: false,
    version: "replay",
    token: "replay",
    data: (decode, path, init) =>
      source
        .call(decode, {
          method: init?.method ?? "GET",
          path,
          ...(init?.body === undefined ? {} : { body: init.body }),
        })
        .pipe(
          Effect.mapError(
            (cause: NativeHttpReplayError) =>
              ({
                _tag: "KimiServerError",
                detail: cause.detail,
              }) as never,
          ),
        ),
    streamTranscript: () =>
      source.frames.pipe(
        Stream.map((frame) => frame as KimiSocketFrame),
        Stream.mapError(
          (cause: NativeHttpReplayError) =>
            ({
              _tag: "KimiServerError",
              detail: cause.detail,
            }) as never,
        ),
      ),
    sendControl: (frame) => source.send(frame),
    close: Effect.void,
  };
};

function layerKimiProviderAdapterRegistryReplay(
  transcript: ProviderReplayTranscript,
  options: { readonly replayGate?: ProviderReplayGate } = {},
) {
  const layerHost = TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const handle = makeKimiReplayServer(transcript);
      const adapter = yield* makeKimiAdapterV2({
        instanceId: ProviderInstanceId.make("kimiCode"),
        settings: KIMI_REPLAY_SETTINGS,
        environment: {},
        makeServer: (() => Effect.succeed(handle)) as never,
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

export const KimiOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  ProviderReplayTranscript,
  KimiReplayTranscriptDecodeError | NativeHttpReplayError
> = {
  driver: KIMI_DRIVER_KIND,
  decodeTranscript: (transcript) => {
    if (transcript.provider !== KIMI_DRIVER_KIND) {
      return Effect.fail(
        new KimiReplayTranscriptDecodeError({
          detail: `Expected a ${KIMI_DRIVER_KIND} transcript, got ${transcript.provider}.`,
        }),
      );
    }
    return Effect.succeed(transcript);
  },
  makeProviderAdapterRegistryLayer: layerKimiProviderAdapterRegistryReplay,
};
