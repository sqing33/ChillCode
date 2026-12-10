// MiniMax Code has no endpoint environment variable: its providers live in
// `config.yaml` under the data directory, which catalog refreshes rewrite. T3
// materialises each channel as a `custom_provider` in a directory it owns, and
// links that directory's session store to the desktop app's.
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
import * as Option from "effect/Option";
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

/**
 * Identifies the provider rows T3 owns inside a config. The app-server rewrites
 * the file it runs from, so this — not the bytes — is what says whether a
 * running process would read the same channel models as the current settings.
 */
export const minimaxChannelRowsStamp = (config: Record<string, unknown>): string => {
  const custom = isRecord(config.custom_provider) ? config.custom_provider : {};
  const rows: Record<string, unknown> = {};
  for (const key of Object.keys(custom).sort()) {
    if (key.startsWith(MINIMAX_CHANNEL_PROVIDER_PREFIX)) rows[key] = custom[key];
  }
  return JSON.stringify(rows);
};

export interface MiniMaxDataDirPlan {
  /** The data directory to launch with, or undefined to use the app-server's own. */
  readonly dataDir: string | undefined;
  /** True when the directory is T3-owned and should start from the desktop app's config. */
  readonly copyDefaultConfig: boolean;
  /** The desktop directory whose session store this one shares, when it shares one. */
  readonly shareStoreFrom: string | undefined;
}

/**
 * A custom home wins as the user set it. Without one, channel models need a
 * directory T3 can write, so they get one under the server's state directory;
 * an instance without channels keeps sharing `~/.minimax`.
 */
export const minimaxDataDirPlan = (input: {
  readonly homePath: string;
  readonly desktopDir: string;
  readonly stateDir: string;
  readonly instanceId: string;
  readonly hasChannelProviders: boolean;
  readonly path: Path.Path;
}): MiniMaxDataDirPlan => {
  if (input.homePath.length > 0) {
    return { dataDir: input.homePath, copyDefaultConfig: false, shareStoreFrom: undefined };
  }
  if (!input.hasChannelProviders) {
    return { dataDir: undefined, copyDefaultConfig: false, shareStoreFrom: undefined };
  }
  return {
    dataDir: input.path.join(input.stateDir, "minimax", input.instanceId),
    copyDefaultConfig: true,
    shareStoreFrom: input.desktopDir,
  };
};

/** The parts of a data directory that hold threads, so only these are shared. */
const SHARED_STORE_PARTS = ["sqlite", "sessions"] as const;

/**
 * Point this directory's session store at the desktop app's, so a thread lives
 * once and both apps read it. `v2` stays a real directory: the app-server
 * refuses a symlinked one. A part that already holds its own store is kept
 * beside the link as `<part>.pre-share` rather than deleted.
 */
export const shareMiniMaxStore = Effect.fn("MiniMax.shareStore")(function* (input: {
  readonly dataDir: string;
  readonly shareStoreFrom: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const { fileSystem, path } = input;
  const v2 = path.join(input.dataDir, "v2");
  yield* fileSystem.makeDirectory(path.join(v2, "migration"), { recursive: true });
  // Probe first: on a platform that cannot make links, moving this directory's
  // own store aside would leave the instance with no store and no share.
  const probe = path.join(v2, ".share-probe");
  yield* fileSystem.symlink(input.shareStoreFrom, probe);
  yield* fileSystem.remove(probe);
  for (const part of SHARED_STORE_PARTS) {
    const link = path.join(v2, part);
    const target = path.join(input.shareStoreFrom, "v2", part);
    if (!(yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false)))) continue;
    const existing = yield* fileSystem.readLink(link).pipe(Effect.option);
    if (Option.isSome(existing)) {
      if (existing.value === target) continue;
      yield* fileSystem.remove(link);
    } else if (yield* fileSystem.exists(link).pipe(Effect.orElseSucceed(() => false))) {
      const kept = `${link}.pre-share`;
      if (yield* fileSystem.exists(kept).pipe(Effect.orElseSucceed(() => false))) continue;
      yield* fileSystem.rename(link, kept);
    }
    yield* fileSystem.symlink(target, link);
  }
  // The store records its own identity; a copy says this directory already
  // migrated it, which keeps a shared 2 GB store from being re-migrated.
  const receipt = path.join(input.shareStoreFrom, "v2", "migration", "layout-receipt.json");
  const recorded = yield* fileSystem.readFileString(receipt).pipe(Effect.option);
  if (Option.isSome(recorded)) {
    const copy = path.join(v2, "migration", "layout-receipt.json");
    const current = yield* fileSystem.readFileString(copy).pipe(Effect.option);
    if (Option.isNone(current) || current.value !== recorded.value) {
      yield* fileSystem.writeFileString(copy, recorded.value);
    }
  }
});

export interface MiniMaxPreparedDataDir {
  readonly configPath: string;
  /**
   * The channel rows the file now holds. A caller compares it with the rows its
   * running app-server started from: the process reads the file once, so a
   * mismatch means it would reject a model the settings now offer.
   */
  readonly stamp: string;
}

/**
 * Write the channel providers into the data directory's `config.yaml`, seeding
 * it from the desktop app's config the first time. The file is replaced
 * atomically because two sessions of one instance can prepare at once, and it
 * is left alone when the channel rows already match.
 */
export const prepareMiniMaxDataDir = Effect.fn("MiniMax.prepareDataDir")(function* (input: {
  readonly dataDir: string;
  readonly copyFrom: string | undefined;
  /** The desktop directory to share a session store with, when this one does. */
  readonly shareStoreFrom?: string | undefined;
  readonly providers: ReadonlyArray<MiniMaxChannelProvider>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  yield* input.fileSystem.makeDirectory(input.dataDir, { recursive: true });
  if (input.shareStoreFrom !== undefined) {
    yield* shareMiniMaxStore({
      dataDir: input.dataDir,
      shareStoreFrom: input.shareStoreFrom,
      fileSystem: input.fileSystem,
      path: input.path,
    }).pipe(
      // An unshared directory still serves channel models; it just keeps its
      // own threads, which is what every platform did before sharing existed.
      Effect.catch((cause) => Effect.logWarning("minimax.store-share-failed", { cause })),
    );
  }
  const configPath = input.path.join(input.dataDir, "config.yaml");
  // The desktop config only seeds this directory. Afterwards the app-server
  // owns the file and rewrites the fields it derives (region URLs, caches), so
  // a repeat call reads what is there instead of copying over it.
  const current = yield* input.fileSystem
    .readFileString(configPath)
    .pipe(Effect.orElseSucceed(() => undefined));
  const seed =
    current !== undefined || input.copyFrom === undefined
      ? current
      : yield* input.fileSystem
          .readFileString(input.copyFrom)
          .pipe(Effect.orElseSucceed(() => undefined));
  const config = withMiniMaxChannelProviders(parseConfig(seed), input.providers);
  const stamp = minimaxChannelRowsStamp(config);
  if (current === undefined || minimaxChannelRowsStamp(parseConfig(current)) !== stamp) {
    const temporaryPath = `${configPath}.${temporaryConfigWrite++}.tmp`;
    yield* input.fileSystem.writeFileString(temporaryPath, stringifyYaml(config));
    yield* input.fileSystem.rename(temporaryPath, configPath);
  }
  return { configPath, stamp } satisfies MiniMaxPreparedDataDir;
});
