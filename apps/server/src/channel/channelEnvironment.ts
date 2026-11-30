import {
  type Channel,
  type ChannelId,
  type ChannelProtocol,
  isChannelSecretReference,
  type ProviderDriverKind,
} from "@t3tools/contracts";

const ANTHROPIC_DEFAULT_KEY_FIELD = "ANTHROPIC_AUTH_TOKEN";
const OPENAI_DEFAULT_KEY_FIELD = "OPENAI_API_KEY";
const GEMINI_DEFAULT_KEY_FIELD = "GEMINI_API_KEY";

/** The env var a channel's credential goes into when the channel does not name one. */
export const channelKeyField = (protocol: ChannelProtocol, configured: string | undefined) => {
  const trimmed = configured?.trim();
  if (trimmed && trimmed.length > 0) return trimmed;
  switch (protocol) {
    case "anthropic":
      return ANTHROPIC_DEFAULT_KEY_FIELD;
    case "gemini-native":
      return GEMINI_DEFAULT_KEY_FIELD;
    default:
      return OPENAI_DEFAULT_KEY_FIELD;
  }
};

const ANTHROPIC_BASE_URL_FIELD = "ANTHROPIC_BASE_URL";
const OPENAI_BASE_URL_FIELD = "OPENAI_BASE_URL";
const GEMINI_BASE_URL_FIELD = "GEMINI_BASE_URL";

export const channelBaseUrlField = (protocol: ChannelProtocol) => {
  switch (protocol) {
    case "anthropic":
      return ANTHROPIC_BASE_URL_FIELD;
    case "gemini-native":
      return GEMINI_BASE_URL_FIELD;
    default:
      return OPENAI_BASE_URL_FIELD;
  }
};

/**
 * A channel's endpoint and credential as env vars. An unresolved secret reference contributes
 * nothing: the registry resolves it for the provider, and writing an empty value here would make a
 * channel silently fall back to the host's own credential.
 */
export const channelEnvironment = (channel: Channel): Record<string, string> => {
  const environment: Record<string, string> = {
    [channelBaseUrlField(channel.protocol)]: channel.baseUrl,
  };
  if (typeof channel.apiKey === "string" && channel.apiKey.length > 0) {
    environment[channelKeyField(channel.protocol, channel.apiKeyField)] = channel.apiKey;
  } else if (!isChannelSecretReference(channel.apiKey)) {
    environment[channelKeyField(channel.protocol, channel.apiKeyField)] = "";
  }
  return environment;
};

/** A channel's credential, or undefined while it is an unresolved secret reference. */
export const channelApiKeyLiteral = (channel: Channel): string | undefined =>
  typeof channel.apiKey === "string" && channel.apiKey.length > 0 ? channel.apiKey : undefined;

export interface ChannelBoundModel {
  readonly slug: string;
  readonly channelId: ChannelId | undefined;
  readonly contextWindow: number | undefined;
  readonly maxOutputTokens: number | undefined;
}

export const modelChannelId = (
  models: ReadonlyArray<ChannelBoundModel>,
  slug: string,
): ChannelId | undefined => models.find((model) => model.slug === slug)?.channelId;

/** Driver kinds that reach an upstream through env vars and so can be pointed at a channel. */
export const driverSupportsChannel = (driver: ProviderDriverKind): boolean =>
  driver === "claudeAgent" || driver === "codex" || driver === "pi";

export interface ResolvedChannelBinding {
  readonly channelEnvironment: Readonly<Record<string, string>> | undefined;
  readonly modelLimits:
    | {
        readonly maxOutputTokens?: number;
        readonly contextWindow?: number;
      }
    | undefined;
}

/**
 * The channel env and per-model limits for one selected model. A model with no channel binding, or
 * bound to a channel that is missing or disabled, resolves to nothing so the instance keeps its own
 * endpoint rather than silently pointing at another upstream.
 */
export const resolveChannelBinding = (input: {
  readonly channels: Readonly<Record<string, Channel>>;
  readonly modelChannelId: ChannelId | undefined;
  readonly contextWindow: number | undefined;
  readonly maxOutputTokens: number | undefined;
}): ResolvedChannelBinding => {
  const modelLimits =
    input.contextWindow === undefined && input.maxOutputTokens === undefined
      ? undefined
      : {
          ...(input.contextWindow === undefined ? {} : { contextWindow: input.contextWindow }),
          ...(input.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: input.maxOutputTokens }),
        };
  if (input.modelChannelId === undefined) {
    return { channelEnvironment: undefined, modelLimits };
  }
  const channel = input.channels[input.modelChannelId];
  if (channel === undefined || !channel.enabled) {
    return { channelEnvironment: undefined, modelLimits };
  }
  return { channelEnvironment: channelEnvironment(channel), modelLimits };
};

/** Codex reads no endpoint env var, so a channel reaches it as `-c` config overrides. */
const CODEX_CHANNEL_PROVIDER_ID = "t3_channel";

const tomlString = (value: string) => JSON.stringify(value);

/**
 * The `-c key=value` overrides that point Codex at a channel. `requires_openai_auth=false` and an
 * explicit `env_key` keep Codex from falling back to the user's own ChatGPT login.
 */
export const channelCodexConfigOverrides = (channel: Channel): ReadonlyArray<string> => {
  const keyField = channelKeyField(channel.protocol, channel.apiKeyField);
  const wireApi = channel.protocol === "openai-chat" ? "chat" : "responses";
  const provider = [
    `name=${tomlString(channel.displayName)}`,
    `base_url=${tomlString(channel.baseUrl)}`,
    `wire_api=${tomlString(wireApi)}`,
    "requires_openai_auth=false",
    "supports_websockets=false",
    `env_key=${tomlString(keyField)}`,
  ].join(",");
  const overrides = [
    `model_provider=${tomlString(CODEX_CHANNEL_PROVIDER_ID)}`,
    `model_providers.${CODEX_CHANNEL_PROVIDER_ID}={${provider}}`,
  ];
  return overrides;
};

/** The env a channel's credential needs for Codex, which reads the key through `env_key`. */
export const channelCodexEnvironment = (channel: Channel): Record<string, string> => {
  const keyField = channelKeyField(channel.protocol, channel.apiKeyField);
  const apiKey = channelApiKeyLiteral(channel);
  return apiKey === undefined ? {} : { [keyField]: apiKey };
};
