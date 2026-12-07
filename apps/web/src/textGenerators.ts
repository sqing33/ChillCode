import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  type Channel,
  type EnvironmentId,
  type ModelCapabilities,
  type ModelSelection,
  type ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
  type TextGeneratorConfig,
  type TextGeneratorKind,
  type TextGeneratorModel,
  textGeneratorThinkingCapabilities,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg, useMessages } from "gt-react";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
  providerInstanceEntriesFor,
} from "./providerInstances";
import { m, type MessageResolver } from "./i18n/messages";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { formatEnvironmentQueryError } from "./state/query";
import { serverEnvironment } from "./state/server";

export type TextGeneratorService = "openai" | "openrouter" | "anthropic" | "custom" | "channel";

export interface TextGeneratorPreset {
  readonly id: TextGeneratorService;
  readonly label: string;
  /** Absent for a channel, whose protocol names the API shape. */
  readonly kind?: TextGeneratorKind;
  /** Empty for a custom server, whose URL the user enters. */
  readonly baseUrl?: string;
}

export const TEXT_GENERATOR_PRESETS: ReadonlyArray<TextGeneratorPreset> = [
  { id: "openai", label: "OpenAI", kind: "openaiCompatible", baseUrl: "https://api.openai.com/v1" },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openaiCompatible",
    baseUrl: "https://openrouter.ai/api/v1",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
  },
  {
    id: "custom",
    label: msg("Custom (OpenAI-compatible)"),
    kind: "openaiCompatible",
    baseUrl: "",
  },
  { id: "channel", label: msg("Channel") },
];

/**
 * The API shape a generator speaks: its own, or the one its channel's protocol speaks. Undefined
 * for a protocol only a coding agent can drive.
 */
export function textGeneratorKind(
  config: Pick<TextGeneratorConfig, "kind" | "channelId">,
  channels?: Readonly<Record<string, Channel>> | undefined,
): TextGeneratorKind | undefined {
  if (config.channelId === undefined) return config.kind;
  const protocol = channels?.[config.channelId]?.protocol;
  return protocol === "anthropic"
    ? "anthropic"
    : protocol === "openai-chat"
      ? "openaiCompatible"
      : undefined;
}

export function textGeneratorDisplayName(
  config: TextGeneratorConfig,
  resolve: MessageResolver = m,
  channels?: Readonly<Record<string, Channel>> | undefined,
): string {
  if (config.label) return config.label;
  if (config.channelId !== undefined) {
    return channels?.[config.channelId]?.displayName ?? config.channelId;
  }
  const preset = TEXT_GENERATOR_PRESETS.find(
    (candidate) => candidate.baseUrl === config.baseUrl && candidate.kind === config.kind,
  );
  if (preset) return resolve(preset.label);
  if (config.baseUrl === undefined) return resolve(msg("Text generator"));
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return config.baseUrl;
  }
}

/**
 * The service a text generator reaches, which picks its picker icon. It stands in for the driver
 * kind in picker entries only, so generators of one service share an icon and get instance badges.
 */
export function textGeneratorBrand(
  config: Pick<TextGeneratorConfig, "kind" | "baseUrl" | "channelId">,
  channels?: Readonly<Record<string, Channel>> | undefined,
) {
  if (textGeneratorKind(config, channels) === "anthropic") {
    return ProviderDriverKind.make("anthropic");
  }
  const baseUrl =
    config.channelId === undefined ? config.baseUrl : channels?.[config.channelId]?.baseUrl;
  let url: URL | null = null;
  try {
    url = baseUrl === undefined ? null : new URL(baseUrl);
  } catch {}
  const host = url?.hostname ?? "";
  if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
    return ProviderDriverKind.make("openrouter");
  }
  if (host === "api.openai.com") return ProviderDriverKind.make("openai");
  if (url?.port === "11434" || host.includes("ollama")) return ProviderDriverKind.make("ollama");
  return ProviderDriverKind.make("openaiCompatible");
}

/**
 * A new text generator id. Selections name a text generator by the same id as a provider
 * instance, so it must not match a configured instance, a driver's default instance, or
 * another text generator.
 */
export function nextTextGeneratorId(
  base: string,
  settings: Pick<ServerSettings, "providerInstances" | "textGenerators">,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId">>,
): ProviderInstanceId {
  const taken = new Set<string>([
    ...Object.keys(settings.providerInstances),
    ...Object.keys(settings.textGenerators),
    ...providers.map((provider) => provider.instanceId),
    ...providerClients.definitions.map((definition) => definition.driverKind),
  ]);
  let id = base;
  for (let suffix = 2; taken.has(id); suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return ProviderInstanceId.make(id);
}

type ModelsKey = readonly [
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  // The connection settings, so editing them asks again instead of reusing a stale list.
  kind: TextGeneratorKind | null,
  baseUrl: string | null,
  apiKey: TextGeneratorConfig["apiKey"],
  // A channel's endpoint and key live outside the config; clients see their redacted marker.
  channel: ReadonlyArray<unknown> | null,
];

const modelsKey = (
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  config: TextGeneratorConfig,
  channels: Readonly<Record<string, Channel>> | undefined,
): string => {
  const channel = config.channelId === undefined ? undefined : channels?.[config.channelId];
  return JSON.stringify([
    environmentId,
    id,
    config.kind ?? null,
    config.baseUrl ?? null,
    config.apiKey,
    channel === undefined
      ? null
      : [channel.protocol, channel.baseUrl, channel.apiKey, channel.headers ?? null],
  ] satisfies ModelsKey);
};

const refreshCountAtom = Atom.family((key: string) =>
  Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel(`text-generator-refresh:${key}`)),
);

const textGeneratorModelsAtom = Atom.family((key: string) => {
  const [environmentId, id] = JSON.parse(key) as ModelsKey;
  return Atom.make((get) => {
    // Read again after a refresh; the server's cache already holds the new list by then.
    get(refreshCountAtom(`${environmentId}:${id}`));
    return serverEnvironment.listTextGeneratorModels
      .run(get.registry, { environmentId, input: { id } })
      .pipe(
        Effect.map((result) => result.models),
        Effect.catchCause((cause) => Effect.fail(formatEnvironmentQueryError(cause))),
      );
  }).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`text-generator-models:${key}`));
});

const textGeneratorCatalogAtom = Atom.family((keys: string) =>
  Atom.make((get) =>
    (JSON.parse(keys) as ReadonlyArray<string>).map((key) => get(textGeneratorModelsAtom(key))),
  ).pipe(Atom.withLabel(`text-generator-catalog:${keys}`)),
);

/**
 * Has open pickers ask the server again. Needed after a saved key changes: clients only see the
 * redaction marker, so the cache key does not change with it.
 */
export function rereadTextGeneratorModels(environmentId: EnvironmentId, id: ProviderInstanceId) {
  const atom = refreshCountAtom(`${environmentId}:${id}`);
  appAtomRegistry.set(atom, appAtomRegistry.get(atom) + 1);
}

/**
 * Asks the API for its model list again, skipping the server's cache, then has open pickers
 * read it. Resolves to the model count, or the error to show.
 */
export async function refreshTextGeneratorModels(
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
): Promise<{ readonly count: number } | { readonly error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.listTextGeneratorModels,
    { environmentId, input: { id, refresh: true } },
    { reportFailure: false },
  );
  rereadTextGeneratorModels(environmentId, id);
  return result._tag === "Success"
    ? { count: result.value.models.length }
    : { error: formatEnvironmentQueryError(result.cause) };
}

/** Lists the models unsaved settings reach, to check them before saving. */
export async function checkTextGeneratorConfig(
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  config: TextGeneratorConfig,
): Promise<{ readonly models: ReadonlyArray<TextGeneratorModel> } | { readonly error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.listTextGeneratorModels,
    { environmentId, input: { id, config } },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? { models: result.value.models }
    : { error: formatEnvironmentQueryError(result.cause) };
}

/**
 * Has a saved generator's model answer a tiny prompt. Some APIs list models without checking the
 * key, so only this proves the key, endpoint, and model together. Resolves to the error, if any.
 */
export async function testTextGeneratorModel(
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  model: string,
): Promise<string | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.listTextGeneratorModels,
    { environmentId, input: { id, test: true, model } },
    { reportFailure: false },
  );
  return result._tag === "Success" ? null : formatEnvironmentQueryError(result.cause);
}

/** A saved text generator's model list, shared with the pickers. */
export function useTextGeneratorModels(
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  config: TextGeneratorConfig,
  channels?: Readonly<Record<string, Channel>> | undefined,
): AsyncResult.AsyncResult<ReadonlyArray<TextGeneratorModel>, string> {
  return useAtomValue(textGeneratorModelsAtom(modelsKey(environmentId, id, config, channels)));
}

/** A generator whose API shape is unknown shows no reasoning control. */
function thinkingCapabilities(kind: TextGeneratorKind | undefined): ModelCapabilities | null {
  return kind === undefined ? null : textGeneratorThinkingCapabilities(kind);
}

function toProviderModel(
  model: TextGeneratorModel,
  kind: TextGeneratorKind | undefined,
): ServerProviderModel {
  return {
    slug: model.id,
    name: model.name,
    isCustom: false,
    capabilities: thinkingCapabilities(kind),
  };
}

/** Picker stand-in for a text generator. It never leaves the settings pickers. */
function textGeneratorSnapshot(
  id: ProviderInstanceId,
  config: TextGeneratorConfig,
  result: AsyncResult.AsyncResult<ReadonlyArray<TextGeneratorModel>, string>,
  selectedModels: ReadonlyArray<string>,
  resolve: MessageResolver,
  channels: Readonly<Record<string, Channel>> | undefined,
): ServerProvider {
  const kind = textGeneratorKind(config, channels);
  const discovered = AsyncResult.isSuccess(result)
    ? result.value.map((model) => toProviderModel(model, kind))
    : [];
  const missing = [...new Set(selectedModels)]
    .filter((slug) => !discovered.some((model) => model.slug === slug))
    .map((slug): ServerProviderModel => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: thinkingCapabilities(kind),
    }));
  const failure = Option.getOrUndefined(AsyncResult.error(result));
  return {
    instanceId: id,
    driver: textGeneratorBrand(config, channels),
    displayName: textGeneratorDisplayName(config, resolve, channels),
    supportsTextGeneration: true,
    enabled: config.enabled,
    installed: true,
    version: null,
    status: failure === undefined ? "ready" : "error",
    ...(failure === undefined ? {} : { message: failure }),
    auth: { status: "unknown" },
    checkedAt: new Date(0).toISOString(),
    models: [...discovered, ...missing],
    slashCommands: [],
    skills: [],
  };
}

/**
 * The environment's text generation providers plus its enabled text generators, for the pickers
 * that may write text. Text generators replace a provider instance with the same id, as the
 * server does. Selections listed in `selections` keep their model while the list loads.
 */
export function useTextGenerationTargets(input: {
  readonly environmentId: EnvironmentId | null;
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "textGenerators" | "channels"
  >;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly selections: ReadonlyArray<ModelSelection | null | undefined>;
}): {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
} {
  const { environmentId, settings } = input;
  const resolve = useMessages();
  const generators =
    environmentId === null
      ? []
      : (
          Object.entries(settings.textGenerators) as Array<
            [ProviderInstanceId, TextGeneratorConfig]
          >
        )
          .filter(([, config]) => config.enabled)
          .map(([id, config]) => ({
            id,
            config,
            key: modelsKey(environmentId, id, config, settings.channels),
          }));
  const results = useAtomValue(
    textGeneratorCatalogAtom(JSON.stringify(generators.map((generator) => generator.key))),
  );
  const generatorProviders = generators.map(({ id, config }, index) =>
    textGeneratorSnapshot(
      id,
      config,
      results[index] ?? AsyncResult.initial(),
      input.selections.flatMap((selection) =>
        selection?.instanceId === id && selection.model ? [selection.model] : [],
      ),
      resolve,
      settings.channels,
    ),
  );
  const providers = input.providers.filter(
    (provider) => !Object.hasOwn(settings.textGenerators, provider.instanceId),
  );
  return {
    providers: [...providers, ...generatorProviders],
    // Project provider overrides do not apply to text generators, so their entries skip them.
    entries: [
      ...providerInstanceEntriesFor(providers, settings, input.projectId),
      ...deriveProviderInstanceEntries(generatorProviders),
    ],
  };
}
