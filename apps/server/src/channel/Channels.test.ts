import { ChannelId, type Channel } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import * as Channels from "./Channels.ts";

const channel = (overrides: Partial<Channel> = {}): Channel => ({
  id: ChannelId.make("nas"),
  displayName: "nas",
  protocol: "anthropic",
  baseUrl: "https://nas.test",
  apiKey: "sk-nas",
  enabled: true,
  ...overrides,
});

type Recorded = {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
};

/** An HttpClient that records the request and answers with the given response. */
const clientLayer = (
  respond: (request: HttpClientRequest.HttpClientRequest) => {
    readonly status: number;
    readonly json: unknown;
  },
) => {
  const recorded: Recorded[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      recorded.push({ url: request.url, headers: { ...request.headers } });
      const { status, json } = respond(request);
      const response = new Response(JSON.stringify(json), {
        status,
        headers: { "content-type": "application/json" },
      });
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  return { recorded, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const settingsLayer = (value: Channel) =>
  Layer.succeed(
    ServerSettings.ServerSettingsService,
    ServerSettings.ServerSettingsService.of({
      getSettings: Effect.succeed({ channels: { nas: value } } as never),
    } as never),
  );

const secretsLayer = Layer.succeed(
  SecretResolver.SecretResolver,
  SecretResolver.SecretResolver.of({
    read: () => Effect.succeed([]),
    label: () => Effect.succeed("fake"),
    invalidate: () => Effect.void,
  } as never),
);

const provide = (
  value: Channel,
  respond: (request: HttpClientRequest.HttpClientRequest) => {
    readonly status: number;
    readonly json: unknown;
  },
) => {
  const { recorded, layer } = clientLayer(respond);
  return {
    recorded,
    effect: Channels.make.pipe(
      Effect.provide(Layer.mergeAll(settingsLayer(value), secretsLayer, layer)),
    ),
  };
};

const list = (value: Channel, respond: Parameters<typeof provide>[1]) =>
  Effect.gen(function* () {
    const { effect, recorded } = provide(value, respond);
    const channels = yield* effect;
    const result = yield* channels.listModels({ channelId: ChannelId.make("nas") });
    return { result, recorded };
  });

describe("Channels.listModels", () => {
  it.effect("adds /v1 to an anthropic base that names no version", () =>
    Effect.gen(function* () {
      const { result, recorded } = yield* list(channel(), () => ({
        status: 200,
        json: { data: [{ id: "glm-5.3" }], has_more: false },
      }));
      assert.equal(recorded[0]?.url, "https://nas.test/v1/models");
      assert.deepEqual(
        result.models.map((model) => model.id),
        ["glm-5.3"],
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("keeps a version the anthropic base already names", () =>
    Effect.gen(function* () {
      const { recorded } = yield* list(channel({ baseUrl: "https://nas.test/v1" }), () => ({
        status: 200,
        json: { data: [], has_more: false },
      }));
      assert.equal(recorded[0]?.url, "https://nas.test/v1/models");
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("uses an Anthropic API key as x-api-key", () =>
    Effect.gen(function* () {
      const { recorded } = yield* list(channel({ apiKeyField: "ANTHROPIC_API_KEY" }), () => ({
        status: 200,
        json: { data: [], has_more: false },
      }));
      assert.equal(recorded[0]?.headers["x-api-key"], "sk-nas");
      assert.equal(recorded[0]?.headers["anthropic-version"], "2023-06-01");
      assert.isUndefined(recorded[0]?.headers.authorization);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("uses an Anthropic auth token as a bearer token", () =>
    Effect.gen(function* () {
      const { recorded } = yield* list(channel({ apiKeyField: "ANTHROPIC_AUTH_TOKEN" }), () => ({
        status: 200,
        json: { data: [], has_more: false },
      }));
      assert.equal(recorded[0]?.headers.authorization, "Bearer sk-nas");
      assert.equal(recorded[0]?.headers["anthropic-version"], "2023-06-01");
      assert.isUndefined(recorded[0]?.headers["x-api-key"]);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("uses an openai base as written, with no version added", () =>
    Effect.gen(function* () {
      const { recorded } = yield* list(
        channel({ protocol: "openai-chat", baseUrl: "https://nas.test/v1" }),
        () => ({ status: 200, json: { data: [{ id: "glm-5.3" }] } }),
      );
      assert.equal(recorded[0]?.url, "https://nas.test/v1/models");
      assert.equal(recorded[0]?.headers.authorization, "Bearer sk-nas");
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("adds /v1beta to a gemini base and reads models/<id> names", () =>
    Effect.gen(function* () {
      const { result, recorded } = yield* list(
        channel({ protocol: "gemini-native", baseUrl: "https://g.test" }),
        () => ({
          status: 200,
          json: {
            models: [{ name: "models/gemini-3.8-flash", inputTokenLimit: 1_000_000 }],
          },
        }),
      );
      assert.equal(recorded[0]?.url, "https://g.test/v1beta/models");
      assert.deepEqual(result.models, [{ id: "gemini-3.8-flash", contextWindow: 1_000_000 }]);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("says the path has no model list when the body is not JSON", () =>
    Effect.gen(function* () {
      const htmlClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("<!doctype html><title>New API</title>", {
                status: 200,
                headers: { "content-type": "text/html" },
              }),
            ),
          ),
        ),
      );
      const channels = yield* Channels.make.pipe(
        Effect.provide(Layer.mergeAll(settingsLayer(channel()), secretsLayer, htmlClient)),
      );
      const error = yield* channels
        .listModels({ channelId: ChannelId.make("nas") })
        .pipe(Effect.flip);
      assert.include(error.detail, "has no model list at that path");
      assert.include(error.detail, "other than JSON");
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("surfaces the upstream's own message on a rejected key", () =>
    Effect.gen(function* () {
      const rejectingClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({ error: { message: "Invalid token (request id: abc)" } }),
                { status: 401, headers: { "content-type": "application/json" } },
              ),
            ),
          ),
        ),
      );
      const channels = yield* Channels.make.pipe(
        Effect.provide(Layer.mergeAll(settingsLayer(channel()), secretsLayer, rejectingClient)),
      );
      const error = yield* channels
        .listModels({ channelId: ChannelId.make("nas") })
        .pipe(Effect.flip);
      assert.include(error.detail, "rejected the API key");
      assert.include(error.detail, "Invalid token");
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("refuses a disabled channel and a channel with no key", () =>
    Effect.gen(function* () {
      const { layer } = clientLayer(() => ({ status: 200, json: { data: [] } }));
      const disabled = yield* Channels.make.pipe(
        Effect.provide(
          Layer.mergeAll(settingsLayer(channel({ enabled: false })), secretsLayer, layer),
        ),
      );
      const disabledError = yield* disabled
        .listModels({ channelId: ChannelId.make("nas") })
        .pipe(Effect.flip);
      assert.include(disabledError.detail, "is disabled");

      const keyless = yield* Channels.make.pipe(
        Effect.provide(Layer.mergeAll(settingsLayer(channel({ apiKey: "" })), secretsLayer, layer)),
      );
      const keylessError = yield* keyless
        .listModels({ channelId: ChannelId.make("nas") })
        .pipe(Effect.flip);
      assert.include(keylessError.detail, "no API key saved");
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
});
