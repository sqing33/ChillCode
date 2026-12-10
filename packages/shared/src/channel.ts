import {
  type Channel,
  type ChannelId,
  type ChannelModelEntry,
  type ChannelProtocol,
  type ProviderDriverKind,
  isChannelSecretReference,
  parseChannelModelSlug,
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

const ANTHROPIC_VERSION = "2023-06-01";

const findHeaderName = (headers: Readonly<Record<string, string>>, name: string) =>
  Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());

const setHeader = (headers: Record<string, string>, name: string, value: string) => {
  const existing = findHeaderName(headers, name);
  headers[existing ?? name] = value;
};

/** The HTTP headers a channel's key field names, independent of the client speaking to it. */
export const channelRequestHeaders = (
  channel: Pick<Channel, "apiKeyField" | "headers" | "protocol">,
  apiKey: string | undefined,
): Record<string, string> => {
  const headers = { ...channel.headers };
  if (
    channel.protocol === "anthropic" &&
    findHeaderName(headers, "anthropic-version") === undefined
  ) {
    headers["anthropic-version"] = ANTHROPIC_VERSION;
  }
  if (apiKey === undefined || apiKey.length === 0) return headers;
  switch (channelKeyField(channel.protocol, channel.apiKeyField)) {
    case "ANTHROPIC_API_KEY":
      setHeader(headers, "x-api-key", apiKey);
      break;
    case "ANTHROPIC_AUTH_TOKEN":
      setHeader(headers, "Authorization", `Bearer ${apiKey}`);
      break;
    case "GEMINI_API_KEY":
      setHeader(headers, "x-goog-api-key", apiKey);
      break;
    default:
      setHeader(headers, "Authorization", `Bearer ${apiKey}`);
      break;
  }
  return headers;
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
 * channel silently fall back to the host's own credential. Claude Code reads extra request headers
 * from `ANTHROPIC_CUSTOM_HEADERS`, one `Name: value` per line; no other injected driver reads one.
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
  const headerLines = Object.entries(channel.headers ?? {}).map(
    ([name, value]) => `${name.trim()}: ${value}`,
  );
  if (channel.protocol === "anthropic" && headerLines.length > 0) {
    environment.ANTHROPIC_CUSTOM_HEADERS = headerLines.join("\n");
  }
  return environment;
};

/** A channel's credential, or undefined while it is an unresolved secret reference. */
export const channelApiKeyLiteral = (channel: Channel): string | undefined =>
  typeof channel.apiKey === "string" && channel.apiKey.length > 0 ? channel.apiKey : undefined;

/** The version segment a protocol's endpoints live under, or none when the base URL carries it. */
export const channelVersionSegment = (protocol: ChannelProtocol, baseUrl: string) => {
  const path = (() => {
    try {
      return new URL(baseUrl).pathname.replace(/\/+$/, "");
    } catch {
      return baseUrl.replace(/^https?:\/\/[^/]+/i, "").replace(/\/+$/, "");
    }
  })();
  // OpenAI-compatible bases are written with the version already in them (`.../v1`), so they are
  // used as given; Anthropic and Gemini bases are conventionally the host, which the agent CLI and
  // the SDK append their own version to, so their endpoints need it added.
  if (path.endsWith("/v1") || path.endsWith("/v1beta")) return "";
  switch (protocol) {
    case "anthropic":
      return "/v1";
    case "gemini-native":
      return "/v1beta";
    default:
      return "";
  }
};

/** The URL one of a channel's API paths is reached at. */
export const channelEndpoint = (channel: Channel, path: string): string =>
  `${channel.baseUrl.replace(/\/+$/, "")}${channelVersionSegment(channel.protocol, channel.baseUrl)}${path}`;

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

/**
 * Drivers that can run a channel model. Pi is excluded: it resolves a base URL
 * from its own config, so a channel would mean writing that config. MiniMax
 * Code runs its channel providers from a T3-owned data directory instead.
 */
export const driverSupportsChannel = (driver: ProviderDriverKind): boolean =>
  driver === "claudeAgent" || driver === "codex" || driver === "minimaxCode";

/**
 * Driver kinds that read a channel from their process environment. MiniMax
 * Code resolves providers from its data directory instead, so a selection must
 * not be handed to it as env vars; its adapter prepares the provider itself.
 */
export const driverInjectsChannelEnvironment = (driver: ProviderDriverKind): boolean =>
  driver === "claudeAgent" || driver === "codex";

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

/**
 * Codex reads no endpoint env var, so a channel reaches it as per-thread config overrides. Codex
 * 0.172 rejects `wire_api = "chat"`, and a thread keeps the provider it opened with, so a channel
 * model binds when its thread is created.
 */
const CODEX_CHANNEL_PROVIDER_ID = "t3_channel";

export interface CodexChannelConfig {
  /** Per-thread `config` entries merged into `thread/start` and `thread/resume`. */
  readonly threadConfig: Readonly<Record<string, unknown>>;
  /** The `modelProvider` a channel model names, so Codex resolves the provider from the thread. */
  readonly modelProvider: string;
}

export const channelCodexConfig = (
  channel: Channel,
  options: {
    readonly apiKey: string | undefined;
    /** A loopback translation proxy base URL; undefined keeps the channel's own endpoint. */
    readonly baseUrl?: string | undefined;
  },
): CodexChannelConfig => {
  const httpHeaders =
    options.baseUrl === undefined ? channelRequestHeaders(channel, options.apiKey) : {};
  const provider: Record<string, unknown> = {
    name: channel.displayName,
    base_url: options.baseUrl ?? channel.baseUrl,
    wire_api: "responses",
    requires_openai_auth: false,
    supports_websockets: false,
    ...(Object.keys(httpHeaders).length === 0 ? {} : { http_headers: httpHeaders }),
  };
  return {
    threadConfig: {
      model_provider: CODEX_CHANNEL_PROVIDER_ID,
      [`model_providers.${CODEX_CHANNEL_PROVIDER_ID}`]: provider,
    },
    modelProvider: CODEX_CHANNEL_PROVIDER_ID,
  };
};

/** The channel-bound row a model selection names, or undefined when the model is the agent's own. */
export const channelModelForSlug = (
  models: ReadonlyArray<ChannelModelEntry>,
  slug: string,
): ChannelModelEntry | undefined => {
  const parsed = parseChannelModelSlug(slug);
  if (parsed === undefined) return undefined;
  return models.find(
    (model) => model.channelId === parsed.channelId && model.modelId === parsed.modelId,
  );
};
