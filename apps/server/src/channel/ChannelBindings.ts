import {
  type Channel,
  type ChannelModelEntry,
  type ProviderDriverKind,
  ProviderInstanceId,
  parseChannelModelSlug,
  isChannelSecretReference,
} from "@t3tools/contracts";
import {
  channelApiKeyLiteral,
  channelEnvironment,
  driverInjectsChannelEnvironment,
} from "@t3tools/shared/channel";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";

// A driver's default instance is named after the driver, so its id says which driver it is.
const CLAUDE_AGENT_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");

/** What a selected model needs from its channel, resolved at turn time from live settings. */
export interface ChannelTurnBinding {
  readonly channel: Channel;
  readonly model: ChannelModelEntry;
  /** Env vars for a driver that reaches the upstream through its process environment. */
  readonly environment: Readonly<Record<string, string>>;
  /** The model id the agent itself must be given, without the channel suffix. */
  readonly agentModelId: string;
  /** The channel's credential, when settings hold it as a literal. */
  readonly apiKey: string | undefined;
}

export class ChannelBindings extends Context.Service<
  ChannelBindings,
  {
    /**
     * The binding a model selection names on this instance, or undefined when the model is the
     * agent's own. A selection naming a channel model whose channel is missing or disabled also
     * resolves to undefined, so the instance keeps its own endpoint rather than silently using
     * another upstream.
     */
    readonly forSelection: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
    }) => Effect.Effect<ChannelTurnBinding | undefined>;
  }
>()("t3/channel/ChannelBindings") {}

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;

  const forSelection = Effect.fn("ChannelBindings.forSelection")(function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  }) {
    const parsed = parseChannelModelSlug(input.model);
    if (parsed === undefined) return undefined;
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (settings === undefined) return undefined;
    // A default instance is absent from `providerInstances` until the user edits it, so an absent
    // one takes its driver from its id, which is the driver's own kind.
    const stored = settings.providerInstances[input.instanceId];
    const driver =
      stored?.driver ??
      (input.instanceId === CLAUDE_AGENT_INSTANCE_ID || input.instanceId === CODEX_INSTANCE_ID
        ? (input.instanceId as unknown as ProviderDriverKind)
        : undefined);
    if (driver === undefined || !driverInjectsChannelEnvironment(driver)) return undefined;
    const model = (settings.channelModels[input.instanceId] ?? []).find(
      (entry) => entry.channelId === parsed.channelId && entry.modelId === parsed.modelId,
    );
    const saved = settings.channels[parsed.channelId];
    if (model === undefined || saved === undefined || !saved.enabled) return undefined;
    // A reference names a secret the user manages; read it here. An unreadable one leaves the
    // endpoint injected without a key, so the upstream rejects the turn instead of another
    // endpoint answering it.
    const apiKey = isChannelSecretReference(saved.apiKey)
      ? yield* requireSettingsSecret(secrets, saved.apiKey).pipe(
          Effect.orElseSucceed((): string | undefined => undefined),
        )
      : channelApiKeyLiteral(saved);
    const channel: Channel = apiKey === undefined ? saved : { ...saved, apiKey };
    return {
      channel,
      model,
      environment: channelEnvironment(channel),
      agentModelId: parsed.modelId,
      apiKey: channelApiKeyLiteral(channel),
    } satisfies ChannelTurnBinding;
  });

  return ChannelBindings.of({ forSelection });
});

export const layer = Layer.effect(ChannelBindings, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

/**
 * The given binding service, or a stand-in that resolves nothing, for hosts that build an adapter
 * without channel support. A selection that names a channel model then logs per turn rather than
 * silently reaching the instance's own endpoint.
 */
export const resolve = Effect.fn("ChannelBindings.resolve")(function* (
  provided: ChannelBindings["Service"] | undefined,
) {
  const service = provided ?? Option.getOrUndefined(yield* Effect.serviceOption(ChannelBindings));
  if (service !== undefined) return service;
  return ChannelBindings.of({
    forSelection: Effect.fn("ChannelBindings.unavailable")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
    }) {
      if (parseChannelModelSlug(input.model) === undefined) return undefined;
      yield* Effect.logWarning("orchestration-v2.channel-bindings-unavailable", {
        instanceId: input.instanceId,
      });
      return undefined;
    }),
  });
});
