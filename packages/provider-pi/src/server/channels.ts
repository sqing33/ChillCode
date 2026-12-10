// Pi and omp resolve their endpoints from their own provider config, so a
// channel becomes a provider the runtime registers when it starts. Nothing is
// written to the user's own config, so their Pi CLI keeps its providers.
import {
  type Channel,
  type ChannelId,
  type ChannelModelEntry,
  type ChannelProtocol,
  isChannelSecretReference,
  parseChannelModelSlug,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";

import {
  EMPTY_PI_MODEL_CAPABILITIES,
  piChannelThinkingLevels,
  PI_THINKING_LEVEL_LABELS,
} from "./modelCapabilities.ts";

/** Provider ids are visible in model slugs, so the prefix must stay a plain slug. */
const PI_CHANNEL_PROVIDER_PREFIX = "t3-";

export type PiChannelApi = "anthropic-messages" | "openai-completions" | "openai-responses";

/** The runtime's `api` value for a channel protocol, or none when it cannot serve it. */
export const piChannelApi = (protocol: ChannelProtocol): PiChannelApi | undefined => {
  switch (protocol) {
    case "anthropic":
      return "anthropic-messages";
    case "openai-chat":
      return "openai-completions";
    case "openai-responses":
      return "openai-responses";
    // The runtime has no Gemini-native wire format.
    case "gemini-native":
      return undefined;
  }
};

/**
 * The endpoint the runtime's client appends its own path to: Anthropic adds
 * `/v1/messages`, the OpenAI clients add `/chat/completions`.
 */
const piChannelBaseUrl = (protocol: ChannelProtocol, baseUrl: string): string => {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (protocol === "anthropic") {
    return trimmed.endsWith("/v1") ? trimmed.slice(0, -"/v1".length) : trimmed;
  }
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
};

export interface PiChannelModel {
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number | undefined;
  readonly maxOutputTokens: number | undefined;
  /** The effort levels the channel serves, in the channel's own vocabulary. */
  readonly thinkingLevels: ReadonlyArray<string>;
}

export interface PiChannelProvider {
  readonly providerId: string;
  readonly name: string;
  readonly api: PiChannelApi;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly models: ReadonlyArray<PiChannelModel>;
}

export const piChannelProviderId = (channelId: ChannelId | string): string =>
  `${PI_CHANNEL_PROVIDER_PREFIX}${channelId}`;

const channelKey = Effect.fnUntraced(function* (
  channel: Channel,
  secrets: SecretResolver.SecretResolver["Service"] | undefined,
) {
  if (!isChannelSecretReference(channel.apiKey)) return channel.apiKey;
  if (secrets === undefined) return "";
  const [secret] = yield* secrets.read([channel.apiKey]);
  // An unreadable reference contributes an empty key, matching a channel whose
  // key is missing: the upstream rejects the turn instead of another account
  // answering it.
  return secret?.trim() ?? "";
});

/**
 * The channels an instance has models from, as providers the runtime accepts.
 * A channel that is missing, disabled, or speaks a protocol the runtime does
 * not is left out together with its models.
 */
export const piChannelProviders = Effect.fn("Pi.channelProviders")(function* (input: {
  readonly channels: Readonly<Record<string, Channel>>;
  readonly entries: ReadonlyArray<ChannelModelEntry>;
  readonly secrets: SecretResolver.SecretResolver["Service"] | undefined;
}) {
  const providers: Array<PiChannelProvider> = [];
  const byChannel = new Map<string, Array<ChannelModelEntry>>();
  for (const entry of input.entries) {
    const models = byChannel.get(entry.channelId);
    if (models === undefined) byChannel.set(entry.channelId, [entry]);
    else models.push(entry);
  }
  for (const [channelId, models] of byChannel) {
    const channel = input.channels[channelId];
    if (channel === undefined || channel.enabled === false) continue;
    const api = piChannelApi(channel.protocol);
    if (api === undefined) continue;
    const apiKey = yield* channelKey(channel, input.secrets);
    const unique = new Map<string, ChannelModelEntry>();
    for (const model of models) {
      if (!unique.has(model.modelId)) unique.set(model.modelId, model);
    }
    providers.push({
      providerId: piChannelProviderId(channelId),
      name: channel.displayName,
      api,
      baseUrl: piChannelBaseUrl(channel.protocol, channel.baseUrl),
      apiKey,
      headers:
        channel.headers === undefined || Object.keys(channel.headers).length === 0
          ? undefined
          : channel.headers,
      models: [...unique.values()].map((model) => ({
        id: model.modelId,
        name: model.name ?? model.modelId,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        thinkingLevels: model.thinkingLevels ?? [],
      })),
    });
  }
  return providers;
});

/**
 * The route for a T3 channel row, whose slug is `<modelId>@<channelId>`. A
 * selection names a channel model only when the instance bound that model to
 * that channel.
 */
export const piChannelRoute = (
  model: string,
  entries: ReadonlyArray<ChannelModelEntry>,
): { readonly provider: string; readonly modelId: string } | undefined => {
  const parsed = parseChannelModelSlug(model);
  if (parsed === undefined) return undefined;
  const bound = entries.some(
    (entry) => entry.channelId === parsed.channelId && entry.modelId === parsed.modelId,
  );
  return bound
    ? { provider: piChannelProviderId(parsed.channelId), modelId: parsed.modelId }
    : undefined;
};

/** The providers as the runtime's extension reads them. */
export const piChannelProviderPayload = (providers: ReadonlyArray<PiChannelProvider>): string =>
  JSON.stringify(
    providers.map((provider) => ({
      id: provider.providerId,
      name: provider.name,
      baseUrl: provider.baseUrl,
      api: provider.api,
      apiKey: provider.apiKey,
      ...(provider.headers === undefined ? {} : { headers: provider.headers }),
      models: provider.models.map((model) => ({
        id: model.id,
        name: model.name,
        thinkingLevels: model.thinkingLevels,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
      })),
    })),
  );

/** The channel models an instance binds, as rows the model picker can pick. */
export const piChannelModels = (
  channelModels: ReadonlyArray<ChannelModelEntry>,
): ReadonlyArray<ServerProviderModel> =>
  channelModels.map((entry) => {
    const levels = piChannelThinkingLevels(entry.thinkingLevels ?? []);
    const capabilities =
      levels.length === 0
        ? EMPTY_PI_MODEL_CAPABILITIES
        : createModelCapabilities({
            optionDescriptors: [
              {
                id: "thinking",
                label: "Thinking",
                type: "select",
                role: "reasoning",
                options: levels.map((level) => ({
                  id: level,
                  label: PI_THINKING_LEVEL_LABELS[level],
                })),
              },
            ],
          });
    return {
      slug: entry.slug,
      name: entry.name ?? entry.modelId,
      channelId: entry.channelId,
      isCustom: true,
      capabilities,
    };
  });
