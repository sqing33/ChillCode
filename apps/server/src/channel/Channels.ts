import {
  type Channel,
  ChannelModelListError,
  type ChannelModelListing,
  type ListChannelModelsInput,
  isChannelSecretReference,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";

const LIST_MODELS_TIMEOUT = "25 seconds";
const MAX_MODEL_PAGES = 10;
const MAX_MODELS = 2_000;

const ModelEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  display_name: Schema.optional(Schema.String),
  context_window: Schema.optional(Schema.Number),
  context_length: Schema.optional(Schema.Number),
  max_output_tokens: Schema.optional(Schema.Number),
  max_tokens: Schema.optional(Schema.Number),
});

const OpenAiModelList = Schema.Struct({ data: Schema.Array(ModelEntry) });
const AnthropicModelPage = Schema.Struct({
  data: Schema.Array(ModelEntry),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});
const GeminiModelList = Schema.Struct({
  models: Schema.optional(Schema.Array(ModelEntry)),
});

type ListedModel = {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
};

const listedModel = (entry: typeof ModelEntry.Type): ListedModel | undefined => {
  const id = entry.id.trim();
  if (id.length === 0) return undefined;
  const positive = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
  const name = (entry.name ?? entry.display_name)?.trim();
  const contextWindow = positive(entry.context_window ?? entry.context_length);
  const maxOutputTokens = positive(entry.max_output_tokens ?? entry.max_tokens);
  return {
    id,
    ...(name === undefined || name.length === 0 || name === id ? {} : { name }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  };
};

const describeStatus = (label: string, status: number) => {
  const reason =
    status === 401 || status === 403
      ? "rejected the API key"
      : status === 404
        ? "has no model list at that path"
        : status === 429
          ? "is rate-limiting requests"
          : `returned HTTP ${status}`;
  return `${label} ${reason}.`;
};

/** Sends the request and decodes a 2xx JSON body; anything else becomes a readable error. */
const sendJson = Effect.fn("Channels.sendJson")(function* <S extends Schema.Top>(
  label: string,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
) {
  const http = yield* HttpClient.HttpClient;
  const response: HttpClientResponse.HttpClientResponse = yield* http.execute(request).pipe(
    // A redirect could carry the key to another origin.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(
      () =>
        new ChannelModelListError({
          detail: `Couldn't reach ${label}. Check the base URL and your connection.`,
        }),
    ),
  );
  const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
  if (response.status < 200 || response.status >= 300) {
    return yield* new ChannelModelListError({ detail: describeStatus(label, response.status) });
  }
  return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      () =>
        new ChannelModelListError({
          detail: `${label} returned a model list T3 Code couldn't read.`,
        }),
    ),
  );
});

const endpoint = (channel: Channel, path: string) =>
  `${channel.baseUrl.replace(/\/+$/, "")}${path}`;

/** The request a protocol's model-list endpoint expects, carrying the channel's credential. */
const modelsRequest = (
  channel: Channel,
  apiKey: string,
  path: string,
): HttpClientRequest.HttpClientRequest => {
  const base = HttpClientRequest.get(endpoint(channel, path));
  const withHeaders = Object.entries(channel.headers ?? {}).reduce(
    (request, [name, value]) => HttpClientRequest.setHeader(request, name, value),
    base,
  );
  if (apiKey.length === 0) return withHeaders;
  switch (channel.protocol) {
    case "anthropic":
      return HttpClientRequest.setHeader(
        HttpClientRequest.setHeader(withHeaders, "x-api-key", apiKey),
        "anthropic-version",
        "2023-06-01",
      );
    case "gemini-native":
      return HttpClientRequest.setHeader(withHeaders, "x-goog-api-key", apiKey);
    default:
      return HttpClientRequest.bearerToken(withHeaders, apiKey);
  }
};

const listModels = Effect.fn("Channels.listModels")(function* (channel: Channel, apiKey: string) {
  const label = channel.displayName;
  const collected = new Map<string, ListedModel>();
  const add = (entries: ReadonlyArray<typeof ModelEntry.Type>) => {
    for (const entry of entries) {
      const model = listedModel(entry);
      if (model !== undefined && !collected.has(model.id)) collected.set(model.id, model);
    }
  };

  if (channel.protocol === "anthropic") {
    let after: string | undefined;
    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const request = modelsRequest(channel, apiKey, "/models").pipe(
        HttpClientRequest.setUrlParam("limit", "1000"),
      );
      const result = yield* sendJson(
        label,
        after === undefined ? request : HttpClientRequest.setUrlParam(request, "after_id", after),
        AnthropicModelPage,
      );
      add(result.data);
      if (result.has_more !== true || !result.last_id || result.last_id === after) break;
      after = result.last_id;
    }
  } else if (channel.protocol === "gemini-native") {
    const result = yield* sendJson(
      label,
      modelsRequest(channel, apiKey, "/models"),
      GeminiModelList,
    );
    add(result.models ?? []);
  } else {
    const result = yield* sendJson(
      label,
      modelsRequest(channel, apiKey, "/models"),
      OpenAiModelList,
    );
    add(result.data);
  }

  return [...collected.values()]
    .sort((left, right) => left.id.localeCompare(right.id))
    .slice(0, MAX_MODELS);
});

/** Fetches the model list a channel's upstream offers. Never returns the channel's key. */
export class Channels extends Context.Service<
  Channels,
  {
    readonly listModels: (
      input: ListChannelModelsInput,
    ) => Effect.Effect<ChannelModelListing, ChannelModelListError>;
  }
>()("t3/channel/Channels") {}

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;

  const listChannelModels = Effect.fn("Channels.listChannelModels")(function* (
    input: ListChannelModelsInput,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        () => new ChannelModelListError({ detail: "Couldn't read this environment's settings." }),
      ),
    );
    const channel = settings.channels[input.channelId];
    if (channel === undefined) {
      return yield* new ChannelModelListError({ detail: "That channel no longer exists." });
    }
    const apiKey = isChannelSecretReference(channel.apiKey)
      ? yield* requireSettingsSecret(secrets, channel.apiKey).pipe(
          Effect.mapError((cause) => new ChannelModelListError({ detail: cause.message })),
        )
      : channel.apiKey;
    const models = yield* listModels(channel, apiKey).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.timeoutOrElse({
        duration: LIST_MODELS_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new ChannelModelListError({
              detail: `${channel.displayName} took too long to respond.`,
            }),
          ),
      }),
    );
    const fetchedAt = yield* DateTime.now;
    return {
      channelId: input.channelId,
      models,
      fetchedAt: DateTime.formatIso(fetchedAt),
    } satisfies ChannelModelListing;
  });

  return Channels.of({ listModels: listChannelModels });
});

export const layer = Layer.effect(Channels, make).pipe(
  Layer.provide([SecretResolverLayer.layer, FetchHttpClient.layer]),
);
