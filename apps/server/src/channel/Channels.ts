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
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  display_name: Schema.optional(Schema.String),
  context_window: Schema.optional(Schema.Number),
  context_length: Schema.optional(Schema.Number),
  max_output_tokens: Schema.optional(Schema.Number),
  max_tokens: Schema.optional(Schema.Number),
  // Gemini lists `models/<id>` in `name` and carries no `id`.
  contextWindow: Schema.optional(Schema.Number),
  inputTokenLimit: Schema.optional(Schema.Number),
  outputTokenLimit: Schema.optional(Schema.Number),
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
  const positive = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
  // Gemini names a model `models/<id>` and has no `id`; the other protocols carry a bare `id`.
  const fromName = entry.id === undefined;
  const rawId = entry.id ?? entry.name?.replace(/^models\//, "");
  const id = rawId?.trim();
  if (id === undefined || id.length === 0) return undefined;
  // A name the id was derived from is the id itself; only a separate display name is worth keeping.
  const name = (entry.display_name ?? (fromName ? undefined : entry.name))?.trim();
  const contextWindow = positive(
    entry.context_window ?? entry.context_length ?? entry.contextWindow ?? entry.inputTokenLimit,
  );
  const maxOutputTokens = positive(
    entry.max_output_tokens ?? entry.max_tokens ?? entry.outputTokenLimit,
  );
  return {
    id,
    ...(name === undefined || name.length === 0 || name === id ? {} : { name }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  };
};

const describeStatus = (label: string, status: number, message: string | undefined) => {
  const reason =
    status === 401 || status === 403
      ? "rejected the API key"
      : status === 404
        ? "has no model list at that path"
        : status === 429
          ? "is rate-limiting requests"
          : `returned HTTP ${status}`;
  const detail = message?.trim().slice(0, 300);
  return `${label} ${reason}${detail ? `: ${detail}` : "."}`;
};

/** The message an upstream error body carries, when it has the usual shape. */
const ApiErrorBody = Schema.Struct({
  error: Schema.Union([Schema.String, Schema.Struct({ message: Schema.optional(Schema.String) })]),
});
const readApiErrorMessage = Schema.decodeUnknownOption(ApiErrorBody);

/** Why a status is not a model list, so a client can say it in its own language. */
const statusErrorCode = (status: number) => {
  if (status === 401 || status === 403) return "unauthorized" as const;
  if (status === 404) return "not-found" as const;
  if (status === 429) return "rate-limited" as const;
  return "http-error" as const;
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
          code: "unreachable",
          channelName: label,
        }),
    ),
  );
  // A body that is not JSON at all (an HTML page from a gateway's own web app) must be told apart
  // from JSON in the wrong shape, so whether the read succeeded is carried next to the value.
  const parsed = yield* response.json.pipe(
    Effect.map((body: unknown) => ({ read: true, body })),
    Effect.orElseSucceed(() => ({ read: false, body: undefined as unknown })),
  );
  if (response.status < 200 || response.status >= 300) {
    const decoded = readApiErrorMessage(parsed.body);
    const message =
      decoded._tag === "Some"
        ? typeof decoded.value.error === "string"
          ? decoded.value.error
          : decoded.value.error.message
        : undefined;
    return yield* new ChannelModelListError({
      detail: describeStatus(label, response.status, message),
      code: statusErrorCode(response.status),
      channelName: label,
      status: response.status,
      ...(message === undefined ? {} : { upstreamMessage: message }),
    });
  }
  if (!parsed.read) {
    return yield* new ChannelModelListError({
      detail: `${label} has no model list at that path: it answered with something other than JSON. Check the base URL.`,
      code: "not-json",
      channelName: label,
    });
  }
  return yield* Schema.decodeUnknownEffect(schema)(parsed.body).pipe(
    Effect.mapError(
      () =>
        new ChannelModelListError({
          detail: `${label} returned a model list T3 Code couldn't read.`,
          code: "unreadable",
          channelName: label,
        }),
    ),
  );
});

/** The version segment a protocol's endpoints live under, or none when the base URL carries it. */
const versionSegment = (protocol: Channel["protocol"], baseUrl: string) => {
  const path = (() => {
    try {
      return new URL(baseUrl).pathname.replace(/\/+$/, "");
    } catch {
      return baseUrl.replace(/^https?:\/\/[^/]+/i, "").replace(/\/+$/, "");
    }
  })();
  // OpenAI-compatible bases are written with the version already in them (`.../v1`), so they are
  // used as given; Anthropic and Gemini bases are conventionally the host, which the agent CLI and
  // the SDK append their own version to, so the model list needs it added.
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

const endpoint = (channel: Channel, path: string) =>
  `${channel.baseUrl.replace(/\/+$/, "")}${versionSegment(channel.protocol, channel.baseUrl)}${path}`;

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
        () =>
          new ChannelModelListError({
            detail: "Couldn't read this environment's settings.",
            code: "settings",
          }),
      ),
    );
    const channel = settings.channels[input.channelId];
    if (channel === undefined) {
      return yield* new ChannelModelListError({
        detail: "That channel no longer exists.",
        code: "missing",
      });
    }
    if (!channel.enabled) {
      return yield* new ChannelModelListError({
        detail: `${channel.displayName} is disabled. Enable it to fetch its models.`,
        code: "disabled",
        channelName: channel.displayName,
      });
    }
    const apiKey = isChannelSecretReference(channel.apiKey)
      ? yield* requireSettingsSecret(secrets, channel.apiKey).pipe(
          Effect.mapError(
            (cause) =>
              new ChannelModelListError({
                detail: cause.message,
                code: "secret",
                channelName: channel.displayName,
              }),
          ),
        )
      : channel.apiKey;
    if (apiKey.trim().length === 0) {
      return yield* new ChannelModelListError({
        detail: `${channel.displayName} has no API key saved, so its upstream would reject the request.`,
        code: "no-key",
        channelName: channel.displayName,
      });
    }
    const models = yield* listModels(channel, apiKey).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.timeoutOrElse({
        duration: LIST_MODELS_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new ChannelModelListError({
              detail: `${channel.displayName} took too long to respond.`,
              code: "timeout",
              channelName: channel.displayName,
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
