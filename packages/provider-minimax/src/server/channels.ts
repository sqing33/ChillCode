// MiniMax Code has no endpoint environment variable: its providers live in
// `config.yaml` under the app-server's data directory. T3 channels therefore
// reach it by materialising each channel as a `custom_provider` in a data
// directory T3 owns, so `~/.minimax` is never read or written for this.
import {
  type Channel,
  type ChannelId,
  type ChannelModelEntry,
  type ChannelProtocol,
  isChannelSecretReference,
  parseChannelModelSlug,
} from "@t3tools/contracts";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

/** A channel could not be materialised into the data directory the app-server reads. */
export class MiniMaxChannelSetupError extends Schema.TaggedError<MiniMaxChannelSetupError>()(
  "MiniMaxChannelSetupError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** Provider ids are visible in model slugs, so the prefix must stay a plain slug. */
export const MINIMAX_CHANNEL_PROVIDER_PREFIX = "t3-";

/** The `provider_id` the app-server reports for a channel T3 injected. */
export const MINIMAX_CHANNEL_PROVIDER_ID_PREFIX = `custom_provider:${MINIMAX_CHANNEL_PROVIDER_PREFIX}`;

export const isMiniMaxChannelProviderId = (providerId: string | undefined): boolean =>
  providerId !== undefined && providerId.startsWith(MINIMAX_CHANNEL_PROVIDER_ID_PREFIX);

/**
 * The route for a T3 channel row, whose slug is `<modelId>@<channelId>`. A
 * selection names a channel model only when the instance bound that model to
 * that channel; anything else keeps MiniMax's own slug grammar.
 */
export const minimaxChannelRoute = (
  model: string,
  entries: ReadonlyArray<ChannelModelEntry>,
): { readonly provider_id: string; readonly model_id: string } | undefined => {
  const parsed = parseChannelModelSlug(model);
  if (parsed === undefined) return undefined;
  const bound = entries.some(
    (entry) => entry.channelId === parsed.channelId && entry.modelId === parsed.modelId,
  );
  return bound
    ? {
        provider_id: `${MINIMAX_CHANNEL_PROVIDER_ID_PREFIX}${parsed.channelId}`,
        model_id: parsed.modelId,
      }
    : undefined;
};

export type MiniMaxChannelApi = "anthropic-messages" | "openai-completions" | "openai-responses";

/** The app-server's `api` value for a channel protocol, or none when it cannot serve it. */
export const minimaxChannelApi = (protocol: ChannelProtocol): MiniMaxChannelApi | undefined => {
  switch (protocol) {
    case "anthropic":
      return "anthropic-messages";
    case "openai-chat":
      return "openai-completions";
    case "openai-responses":
      return "openai-responses";
    // The app-server has no Gemini-native wire format.
    case "gemini-native":
      return undefined;
  }
};

export interface MiniMaxChannelProvider {
  readonly channelId: ChannelId;
  readonly providerId: string;
  readonly displayName: string;
  readonly api: MiniMaxChannelApi;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly models: ReadonlyArray<ChannelModelEntry>;
}

export const minimaxChannelProviderId = (channelId: ChannelId | string): string =>
  `${MINIMAX_CHANNEL_PROVIDER_PREFIX}${channelId}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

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
 * The channels an instance has models from, as providers the app-server accepts.
 * A channel that is missing, disabled, or speaks a protocol the app-server does
 * not is left out together with its models.
 */
export const minimaxChannelProviders = Effect.fn("MiniMax.channelProviders")(function* (input: {
  readonly channels: Readonly<Record<string, Channel>>;
  readonly entries: ReadonlyArray<ChannelModelEntry>;
  readonly secrets: SecretResolver.SecretResolver["Service"] | undefined;
}) {
  const byChannel = new Map<ChannelId, ChannelModelEntry[]>();
  for (const entry of input.entries) {
    const models = byChannel.get(entry.channelId) ?? [];
    models.push(entry);
    byChannel.set(entry.channelId, models);
  }
  const providers: MiniMaxChannelProvider[] = [];
  for (const [channelId, models] of byChannel) {
    const channel = input.channels[channelId];
    if (channel === undefined || !channel.enabled) continue;
    const api = minimaxChannelApi(channel.protocol);
    if (api === undefined) continue;
    const apiKey = yield* channelKey(channel, input.secrets);
    // The same model id twice is one provider row; the picker already keeps the
    // entries distinct by channel, so a duplicate here cannot add information.
    const unique = new Map<string, ChannelModelEntry>();
    for (const model of models) {
      if (!unique.has(model.modelId)) unique.set(model.modelId, model);
    }
    providers.push({
      channelId,
      providerId: minimaxChannelProviderId(channelId),
      displayName: channel.displayName,
      api,
      baseUrl: channel.baseUrl,
      apiKey,
      headers:
        channel.headers === undefined || Object.keys(channel.headers).length === 0
          ? undefined
          : channel.headers,
      models: [...unique.values()],
    });
  }
  return providers;
});

const channelEffortOptions = (levels: ChannelModelEntry["thinkingLevels"]): string[] =>
  // `none` is T3's "no reasoning" preset, not an app-server effort name.
  (levels ?? []).filter((level) => level !== "none");

const providerConfig = (provider: MiniMaxChannelProvider): Record<string, unknown> => ({
  name: provider.displayName,
  kind: "custom",
  enabled: true,
  api: provider.api,
  options: {
    baseURL: provider.baseUrl,
    apiKey: provider.apiKey,
    authMode: "api-key",
    ...(provider.headers === undefined ? {} : { headers: provider.headers }),
  },
  models: Object.fromEntries(
    provider.models.map((model) => {
      const efforts = channelEffortOptions(model.thinkingLevels);
      const limit =
        model.contextWindow === undefined && model.maxOutputTokens === undefined
          ? undefined
          : {
              ...(model.contextWindow === undefined ? {} : { context: model.contextWindow }),
              ...(model.maxOutputTokens === undefined ? {} : { output: model.maxOutputTokens }),
            };
      return [
        model.modelId,
        {
          name: model.name ?? model.modelId,
          enabled: true,
          ...(limit === undefined ? {} : { limit }),
          ...(efforts.length === 0
            ? {}
            : { reasoning: true, thinking: { effortOptions: efforts } }),
        },
      ];
    }),
  ),
});

const parseConfig = (text: string | undefined): Record<string, unknown> => {
  if (text === undefined || text.trim().length === 0) return {};
  try {
    const parsed = parseYaml(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

// A temp name only has to be unique among the instances one server prepares.
let temporaryConfigWrite = 0;

/** Lay the channel providers over a config, replacing any earlier channel rows. */
export const withMiniMaxChannelProviders = (
  config: Record<string, unknown>,
  providers: ReadonlyArray<MiniMaxChannelProvider>,
): Record<string, unknown> => {
  const custom = isRecord(config.custom_provider) ? { ...config.custom_provider } : {};
  for (const key of Object.keys(custom)) {
    if (key.startsWith(MINIMAX_CHANNEL_PROVIDER_PREFIX)) delete custom[key];
  }
  for (const provider of providers) custom[provider.providerId] = providerConfig(provider);
  return { ...config, custom_provider: custom };
};

export interface MiniMaxDataDirPlan {
  /** The data directory to launch with, or undefined to use the app-server's own. */
  readonly dataDir: string | undefined;
  /** True when the directory is T3-owned and should start from the desktop app's config. */
  readonly copyDefaultConfig: boolean;
}

/**
 * A custom home wins as the user set it. Without one, channel models need a
 * directory T3 can write, so they get one under the server's state directory;
 * an instance without channels keeps sharing `~/.minimax`.
 */
export const minimaxDataDirPlan = (input: {
  readonly homePath: string;
  readonly stateDir: string;
  readonly instanceId: string;
  readonly hasChannelProviders: boolean;
  readonly path: Path.Path;
}): MiniMaxDataDirPlan => {
  if (input.homePath.length > 0) return { dataDir: input.homePath, copyDefaultConfig: false };
  if (!input.hasChannelProviders) return { dataDir: undefined, copyDefaultConfig: false };
  return {
    dataDir: input.path.join(input.stateDir, "minimax", input.instanceId),
    copyDefaultConfig: true,
  };
};

/**
 * Write the channel providers into `config.yaml` and link the desktop app's
 * `auth` store: the app-server signs in from the directory it runs with, so a
 * T3-owned directory without that link starts logged out.
 */
export const prepareMiniMaxDataDir = Effect.fn("MiniMax.prepareDataDir")(function* (input: {
  readonly dataDir: string;
  readonly copyFrom: string | undefined;
  readonly shareAuthFrom: string | undefined;
  readonly providers: ReadonlyArray<MiniMaxChannelProvider>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  yield* input.fileSystem.makeDirectory(input.dataDir, { recursive: true });
  const configPath = input.path.join(input.dataDir, "config.yaml");
  const existing =
    input.copyFrom === undefined
      ? yield* input.fileSystem
          .readFileString(configPath)
          .pipe(Effect.orElseSucceed(() => undefined))
      : yield* input.fileSystem
          .readFileString(input.copyFrom)
          .pipe(Effect.orElseSucceed(() => undefined));
  const config = withMiniMaxChannelProviders(parseConfig(existing), input.providers);
  const temporaryPath = `${configPath}.${temporaryConfigWrite++}.tmp`;
  yield* input.fileSystem.writeFileString(temporaryPath, stringifyYaml(config));
  yield* input.fileSystem.rename(temporaryPath, configPath);
  yield* shareDesktopAuthStore(input);
  return configPath;
});

/** Where the app-server keeps a signed-in record inside its `auth` directory. */
const AUTH_STORE_PATHS = ["prod", "staging"].flatMap((buildEnv) =>
  ["cn", "global"].map((region) => [buildEnv, region, "mcode-public", "auth-state.json"] as const),
);

/**
 * Replace an `auth` directory that holds no sign-in record with a link to the
 * desktop app's store. A store that already has one is left alone: it is either
 * the desktop's own directory or a chain T3 itself refreshes.
 */
const shareDesktopAuthStore = Effect.fnUntraced(function* (input: {
  readonly dataDir: string;
  readonly shareAuthFrom: string | undefined;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  if (input.shareAuthFrom === undefined) return;
  const present = yield* input.fileSystem
    .exists(input.shareAuthFrom)
    .pipe(Effect.orElseSucceed(() => false));
  if (!present) return;
  const linkPath = input.path.join(input.dataDir, "auth");
  const linkExists = yield* input.fileSystem
    .exists(linkPath)
    .pipe(Effect.orElseSucceed(() => true));
  if (linkExists) {
    const signedIn = yield* Effect.forEach(AUTH_STORE_PATHS, (segments) =>
      input.fileSystem
        .exists(input.path.join(linkPath, ...segments))
        .pipe(Effect.orElseSucceed(() => false)),
    ).pipe(Effect.map((found) => found.some(Boolean)));
    if (signedIn) return;
    yield* input.fileSystem
      .remove(linkPath, { recursive: true, force: true })
      .pipe(Effect.orElseSucceed(() => undefined));
  }
  yield* input.fileSystem
    .symlink(input.shareAuthFrom, linkPath)
    .pipe(Effect.orElseSucceed(() => undefined));
});
