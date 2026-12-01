import {
  ChannelId,
  type Channel,
  type ChannelModelEntry,
  ProviderDriverKind,
  ProviderInstanceId,
  channelModelSlug,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import * as ServerSettings from "../serverSettings.ts";
import * as ChannelBindings from "./ChannelBindings.ts";

const channel = (overrides: Partial<Channel> = {}): Channel => ({
  id: ChannelId.make("nas"),
  displayName: "NAS",
  protocol: "openai-chat",
  baseUrl: "https://nas.test/v1",
  apiKey: "sk-nas",
  enabled: true,
  ...overrides,
});

const model: ChannelModelEntry = {
  channelId: ChannelId.make("nas"),
  modelId: "glm-5.3",
  slug: channelModelSlug("glm-5.3", "nas"),
  contextWindow: 200_000,
  maxOutputTokens: 32_000,
};

const instanceId = ProviderInstanceId.make("codex");

const layer = (settings: {
  readonly channels: Record<string, Channel>;
  readonly channelModels: Record<string, ReadonlyArray<ChannelModelEntry>>;
  readonly driver?: string;
  readonly secret?: string | undefined;
}) =>
  Layer.effect(ChannelBindings.ChannelBindings, ChannelBindings.make).pipe(
    Layer.provide(
      Layer.succeed(
        SecretResolver.SecretResolver,
        SecretResolver.SecretResolver.of({
          read: () => Effect.succeed(settings.secret === undefined ? [] : [settings.secret]),
          label: () => Effect.succeed("fake"),
          invalidate: () => Effect.void,
        } as never),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        ServerSettings.ServerSettingsService,
        ServerSettings.ServerSettingsService.of({
          getSettings: Effect.succeed({
            providerInstances: {
              [instanceId]: { driver: ProviderDriverKind.make(settings.driver ?? "codex") },
            },
            channels: settings.channels,
            channelModels: settings.channelModels,
          } as never),
        } as never),
      ),
    ),
  );

describe("ChannelBindings.forSelection", () => {
  it.effect("resolves a channel model's endpoint, credential and agent model id", () =>
    Effect.gen(function* () {
      const bindings = yield* ChannelBindings.ChannelBindings;
      const binding = yield* bindings.forSelection({
        instanceId,
        model: channelModelSlug("glm-5.3", "nas"),
      });
      assert.deepEqual(binding?.environment, {
        OPENAI_BASE_URL: "https://nas.test/v1",
        OPENAI_API_KEY: "sk-nas",
      });
      assert.equal(binding?.agentModelId, "glm-5.3");
      assert.equal(binding?.apiKey, "sk-nas");
      assert.deepEqual(binding?.model, model);
    }).pipe(
      Effect.provide(
        layer({ channels: { nas: channel() }, channelModels: { [instanceId]: [model] } }),
      ),
    ),
  );

  it.effect("ignores a model the agent reports itself", () =>
    Effect.gen(function* () {
      const bindings = yield* ChannelBindings.ChannelBindings;
      assert.isUndefined(yield* bindings.forSelection({ instanceId, model: "gpt-6.2-astra" }));
    }).pipe(
      Effect.provide(
        layer({ channels: { nas: channel() }, channelModels: { [instanceId]: [model] } }),
      ),
    ),
  );

  it.effect("keeps the instance's endpoint when the channel is disabled or gone", () =>
    Effect.gen(function* () {
      const bindings = yield* ChannelBindings.ChannelBindings;
      assert.isUndefined(
        yield* bindings.forSelection({
          instanceId,
          model: channelModelSlug("glm-5.3", "nas"),
        }),
      );
      assert.isUndefined(
        yield* bindings.forSelection({
          instanceId,
          model: channelModelSlug("glm-5.3", "gone"),
        }),
      );
    }).pipe(
      Effect.provide(
        layer({
          channels: { nas: channel({ enabled: false }) },
          channelModels: { [instanceId]: [model] },
        }),
      ),
    ),
  );

  it.effect("resolves nothing for a driver that cannot be pointed at a channel", () =>
    Effect.gen(function* () {
      const bindings = yield* ChannelBindings.ChannelBindings;
      assert.isUndefined(
        yield* bindings.forSelection({
          instanceId,
          model: channelModelSlug("glm-5.3", "nas"),
        }),
      );
    }).pipe(
      Effect.provide(
        layer({
          channels: { nas: channel() },
          channelModels: { [instanceId]: [model] },
          driver: "pi",
        }),
      ),
    ),
  );

  it.effect("resolves nothing for a row the instance no longer lists", () =>
    Effect.gen(function* () {
      const bindings = yield* ChannelBindings.ChannelBindings;
      assert.isUndefined(
        yield* bindings.forSelection({
          instanceId,
          model: channelModelSlug("glm-5.3", "nas"),
        }),
      );
    }).pipe(Effect.provide(layer({ channels: { nas: channel() }, channelModels: {} }))),
  );

  it.effect("reads a secret reference the channel names", () =>
    Effect.gen(function* () {
      const bindings = yield* ChannelBindings.ChannelBindings;
      const binding = yield* bindings.forSelection({
        instanceId,
        model: channelModelSlug("glm-5.3", "nas"),
      });
      assert.deepEqual(binding?.environment, {
        OPENAI_BASE_URL: "https://nas.test/v1",
        OPENAI_API_KEY: "sk-from-provider",
      });
      assert.equal(binding?.apiKey, "sk-from-provider");
    }).pipe(
      Effect.provide(
        layer({
          channels: {
            nas: channel({
              apiKey: { provider: "personal", reference: "op://Private/NAS/key" } as never,
            }),
          },
          channelModels: { [instanceId]: [model] },
          secret: "sk-from-provider",
        }),
      ),
    ),
  );

  it.effect("keeps the endpoint without a key when the referenced secret cannot be read", () =>
    Effect.gen(function* () {
      const bindings = yield* ChannelBindings.ChannelBindings;
      const binding = yield* bindings.forSelection({
        instanceId,
        model: channelModelSlug("glm-5.3", "nas"),
      });
      assert.deepEqual(binding?.environment, { OPENAI_BASE_URL: "https://nas.test/v1" });
      assert.isUndefined(binding?.apiKey);
    }).pipe(
      Effect.provide(
        layer({
          channels: {
            nas: channel({
              apiKey: { provider: "personal", reference: "op://Private/NAS/key" } as never,
            }),
          },
          channelModels: { [instanceId]: [model] },
        }),
      ),
    ),
  );

  it.effect("reads a slug whose channel id the contract rejects as no binding", () =>
    Effect.gen(function* () {
      const bindings = yield* ChannelBindings.ChannelBindings;
      assert.isUndefined(yield* bindings.forSelection({ instanceId, model: "glm-5.3@nas.home" }));
    }).pipe(
      Effect.provide(
        layer({ channels: { nas: channel() }, channelModels: { [instanceId]: [model] } }),
      ),
    ),
  );

  it.effect("binds a default instance that settings never stored", () =>
    Effect.gen(function* () {
      const bindings = yield* ChannelBindings.ChannelBindings;
      const binding = yield* bindings.forSelection({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: channelModelSlug("glm-5.3", "nas"),
      });
      assert.equal(binding?.agentModelId, "glm-5.3");
      assert.equal(binding?.apiKey, "sk-nas");
    }).pipe(
      Effect.provide(
        Layer.effect(ChannelBindings.ChannelBindings, ChannelBindings.make).pipe(
          Layer.provide(
            Layer.succeed(
              SecretResolver.SecretResolver,
              SecretResolver.SecretResolver.of({
                read: () => Effect.succeed([]),
                label: () => Effect.succeed("fake"),
                invalidate: () => Effect.void,
              } as never),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ServerSettings.ServerSettingsService,
              ServerSettings.ServerSettingsService.of({
                getSettings: Effect.succeed({
                  providerInstances: {},
                  channels: { nas: channel() },
                  channelModels: { [ProviderInstanceId.make("claudeAgent")]: [model] },
                } as never),
              } as never),
            ),
          ),
        ),
      ),
    ),
  );
});
