import {
  type Channel,
  isChannelSecretReference,
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerSettings as ServerSettingsValue,
  TEXT_GENERATOR_THINKING_LEVELS,
  TEXT_GENERATOR_THINKING_OPTION_ID,
  TextGenerationError,
  type TextGeneratorConfig,
  TextGeneratorError,
  type TextGeneratorKind,
  type TextGeneratorModel,
  type TextGeneratorThinkingLevel,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { channelVersionSegment } from "@t3tools/shared/channel";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import {
  TEXT_GENERATOR_DRIVERS,
  type TextGeneratorConnection,
  TextGeneratorRequestError,
} from "./textGeneratorDrivers.ts";

/** Text generators configured in settings: model APIs that generate text but cannot run agents. */
export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    /** The runner for a text generator id, or undefined when the id names no text generator. */
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    readonly listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, TextGeneratorError>;
  }
>()("t3/textGeneration/TextGenerators") {}

interface CachedModels {
  readonly config: TextGeneratorConfig;
  /** What the channel behind a config looked like, so editing it asks the API again. */
  readonly channel: string;
  readonly models: ReadonlyArray<TextGeneratorModel>;
}

/** Where a generator reaches its API, and which API shape it speaks. */
interface ResolvedGenerator {
  readonly kind: TextGeneratorKind;
  readonly connection: TextGeneratorConnection;
}

/** The API shape a channel's protocol speaks, or undefined when only a coding agent can drive it. */
const kindForProtocol = (channel: Channel): TextGeneratorKind | undefined =>
  channel.protocol === "anthropic"
    ? "anthropic"
    : channel.protocol === "openai-chat"
      ? "openaiCompatible"
      : undefined;

const hostLabel = (baseUrl: string | undefined) => {
  if (baseUrl === undefined) return "The model API";
  try {
    return new URL(baseUrl).host;
  } catch {
    return "The model API";
  }
};

/** A level this API shape takes; a level picked for another shape is left out of the request. */
const thinkingLevel = (
  selection: ModelSelection,
  kind: TextGeneratorKind,
): TextGeneratorThinkingLevel | undefined => {
  const value = getModelSelectionStringOptionValue(selection, TEXT_GENERATOR_THINKING_OPTION_ID);
  return TEXT_GENERATOR_THINKING_LEVELS[kind].find((level) => level === value);
};

const channelFingerprint = (channel: Channel | undefined) =>
  channel === undefined
    ? "missing"
    : JSON.stringify([channel.protocol, channel.baseUrl, channel.apiKey, channel.headers ?? null]);

/** @public */
export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const modelCache = yield* Ref.make(new Map<ProviderInstanceId, CachedModels>());
  // Settings already drop saved generators under an allow-list; this stops unsaved ones too.
  const allowListed =
    settingsService.managedPolicy?.limits?.providers?.allowedDrivers !== undefined;

  const readSettings = settingsService.getSettings.pipe(
    Effect.mapError(
      () => new TextGeneratorRequestError({ detail: "Couldn't read this environment's settings." }),
    ),
  );

  const readConfig = Effect.fn("TextGenerators.readConfig")(function* (id: ProviderInstanceId) {
    return textGeneratorForSelection(yield* readSettings, id);
  });

  const secret = (value: TextGeneratorConfig["apiKey"]) =>
    requireSettingsSecret(secrets, value).pipe(
      Effect.mapError((cause) => new TextGeneratorRequestError({ detail: cause.message, cause })),
    );

  /** The generator's name for messages: its label, else the channel, else the host it reaches. */
  const generatorName = Effect.fn("TextGenerators.name")(function* (config: TextGeneratorConfig) {
    if (config.label) return config.label;
    if (config.channelId === undefined) return hostLabel(config.baseUrl);
    const settings = yield* readSettings;
    return settings.channels[config.channelId]?.displayName ?? "The channel";
  });

  const resolveWith = Effect.fn("TextGenerators.resolve")(function* (
    settings: ServerSettingsValue,
    config: TextGeneratorConfig,
  ) {
    if (config.channelId === undefined) {
      if (config.kind === undefined || config.baseUrl === undefined) {
        return yield* new TextGeneratorRequestError({
          detail:
            "This text generator has no endpoint. Give it a base URL, or point it at a channel.",
        });
      }
      return {
        kind: config.kind,
        connection: {
          baseUrl: config.baseUrl,
          apiKey: yield* secret(config.apiKey),
          label: config.label ?? hostLabel(config.baseUrl),
        },
      } satisfies ResolvedGenerator;
    }
    const channel = settings.channels[config.channelId];
    if (channel === undefined) {
      return yield* new TextGeneratorRequestError({
        detail: "That channel no longer exists. Pick another one in Settings → Providers.",
      });
    }
    const kind = kindForProtocol(channel);
    if (kind === undefined) {
      return yield* new TextGeneratorRequestError({
        detail: `${channel.displayName} speaks ${channel.protocol}, which only a coding agent can drive. Use an openai-chat or anthropic channel for text generation.`,
      });
    }
    if (!channel.enabled) {
      return yield* new TextGeneratorRequestError({
        detail: `${channel.displayName} is off. Turn it on in Settings → Providers.`,
      });
    }
    return {
      kind,
      connection: {
        // Anthropic and Gemini bases are written as the host; the driver appends its own paths.
        baseUrl: `${channel.baseUrl.replace(/\/+$/, "")}${channelVersionSegment(channel.protocol, channel.baseUrl)}`,
        apiKey: isChannelSecretReference(channel.apiKey)
          ? yield* secret(channel.apiKey)
          : channel.apiKey,
        label: config.label ?? channel.displayName,
        headers: channel.headers,
      },
    } satisfies ResolvedGenerator;
  });

  const resolve = Effect.fn("TextGenerators.resolveConfig")(function* (
    config: TextGeneratorConfig,
  ) {
    return yield* resolveWith(yield* readSettings, config);
  });

  const toTextGenerationError =
    (operation: TextGenerationOperations.Operation) => (error: TextGeneratorRequestError) =>
      new TextGenerationError({ operation, detail: error.detail, cause: error });

  const runnerFor =
    (config: TextGeneratorConfig): TextGenerationOperations.Runner =>
    (request) =>
      resolve(config).pipe(
        Effect.mapError(toTextGenerationError(request.operation)),
        Effect.flatMap(({ kind, connection }) =>
          TEXT_GENERATOR_DRIVERS[kind]
            .generate(
              connection,
              request.modelSelection.model,
              request.prompt,
              thinkingLevel(request.modelSelection, kind),
            )
            .pipe(
              Effect.provideService(HttpClient.HttpClient, http),
              Effect.mapError(toTextGenerationError(request.operation)),
              Effect.flatMap((text) =>
                TextGenerationOperations.decodeJsonReply(request, connection.label, text),
              ),
            ),
        ),
      );

  const runner = Effect.fn("TextGenerators.runner")(function* (id: ProviderInstanceId) {
    const config = yield* readConfig(id).pipe(Effect.orElseSucceed(() => undefined));
    if (config === undefined) return undefined;
    const label = yield* generatorName(config).pipe(Effect.orElseSucceed(() => "The model API"));
    if (!config.enabled) {
      return ((request) =>
        Effect.fail(
          new TextGenerationError({
            operation: request.operation,
            detail: `${label} is off. Turn it on in Settings → Providers.`,
          }),
        )) satisfies TextGenerationOperations.Runner;
    }
    return TextGenerationOperations.withoutInvestigation(label, runnerFor(config));
  });

  const listModels = Effect.fn("TextGenerators.listModels")(
    function* (input: ListTextGeneratorModelsInput) {
      if (allowListed) {
        return yield* new TextGeneratorRequestError({
          detail: "Your organization's provider policy turns off text generators.",
        });
      }
      const settings = yield* readSettings;
      const saved = textGeneratorForSelection(settings, input.id);
      const config =
        input.config === undefined
          ? saved
          : input.config.apiKey === SECRET_REDACTED
            ? // The saved key goes only to the endpoint it was saved for.
              {
                ...input.config,
                apiKey:
                  saved !== undefined &&
                  saved.channelId === input.config.channelId &&
                  saved.baseUrl === input.config.baseUrl
                    ? saved.apiKey
                    : "",
              }
            : input.config;
      if (config === undefined) {
        return yield* new TextGeneratorRequestError({
          detail: "That text generator no longer exists.",
        });
      }
      // Checking unsaved settings, or testing, must reach the API rather than trust the cache.
      const fresh = input.config !== undefined || input.test === true;
      // A channel's endpoint and key live outside the config, so the cache follows the channel too.
      const channel =
        config.channelId === undefined
          ? ""
          : channelFingerprint(settings.channels[config.channelId]);
      const cached = (yield* Ref.get(modelCache)).get(input.id);
      // Keyed on the whole config so a changed URL or key never serves another API's list.
      if (
        !fresh &&
        input.refresh !== true &&
        cached !== undefined &&
        Equal.equals(cached.config, config) &&
        cached.channel === channel
      ) {
        return { models: cached.models };
      }
      const { kind, connection } = yield* resolveWith(settings, config);
      const driver = TEXT_GENERATOR_DRIVERS[kind];
      const models = yield* driver
        .listModels(connection)
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      if (input.test === true) {
        // An explicit test sends one tiny request: some APIs list models without checking the key.
        const model =
          input.model ??
          (models.find((candidate) => /haiku|mini|flash|nano/i.test(candidate.id)) ?? models[0])
            ?.id;
        if (model === undefined) {
          return yield* new TextGeneratorRequestError({
            detail: `${connection.label} lists no models to test with.`,
          });
        }
        yield* driver
          .generate(connection, model, "Reply with OK.")
          .pipe(Effect.provideService(HttpClient.HttpClient, http));
        return { models, testedModel: model };
      }
      yield* Ref.update(modelCache, (current) =>
        new Map(current).set(input.id, { config, channel, models }),
      );
      return { models };
    },
    Effect.mapError((error) => new TextGeneratorError({ detail: error.detail })),
  );

  return TextGenerators.of({ runner, listModels });
});

export const layer = Layer.effect(TextGenerators, make).pipe(
  Layer.provide([SecretResolverLayer.layer, FetchHttpClient.layer]),
);
