import { it } from "@effect/vitest";
import {
  type Channel,
  ChannelId,
  type ManagedPolicySummary,
  ProviderDriverKind,
  ProviderInstanceId,
  type TextGeneratorConfig,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as TextGenerators from "./TextGenerators.ts";

const ID = ProviderInstanceId.make("router");

const layer = (generator: Partial<TextGeneratorConfig>, policy?: ManagedPolicySummary) =>
  Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
          },
        },
        policy,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
  );

const request = {
  operation: "generateThreadTitle",
  cwd: "/unused",
  prompt: "Name this thread.",
  outputSchema: Schema.Struct({ title: Schema.String }),
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

const CHANNEL_ID = ChannelId.make("nas33");

/** A generator that names a channel instead of an endpoint and key of its own. */
const channelLayer = (channel: Partial<Channel>, generator: Partial<TextGeneratorConfig> = {}) =>
  Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provideMerge(
      ServerSettings.layerTest({
        channels: {
          [CHANNEL_ID]: {
            id: CHANNEL_ID,
            displayName: "nas33",
            protocol: "openai-chat",
            baseUrl: "http://192.168.1.100:16487/v1",
            apiKey: "channel-key",
            enabled: true,
            ...channel,
          },
        },
        textGenerators: { [ID]: { channelId: CHANNEL_ID, enabled: true, ...generator } },
      }),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
  );

const withThinking = (value: string) => ({
  ...request,
  modelSelection: { ...request.modelSelection, options: [{ id: "thinkingLevel", value }] },
});

it.effect.each([
  {
    kind: "openaiCompatible",
    path: "/v1/chat/completions",
    auth: ["authorization", "Bearer secret"],
    reply: { choices: [{ finish_reason: "stop", message: { content: '{"title":"Fix login"}' } }] },
  },
  {
    kind: "anthropic",
    path: "/v1/messages",
    auth: ["x-api-key", "secret"],
    reply: { stop_reason: "end_turn", content: [{ type: "text", text: '{"title":"Fix login"}' }] },
  },
] as const)("$kind generates structured text with its API's request shape", (api) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(api.path);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get(api.auth[0])).toBe(api.auth[1]);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("some/model");
      expect(body.messages).toEqual([{ role: "user", content: "Name this thread." }]);
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind, apiKey: "secret" })),
    );
    const run = yield* generators.runner(ID);
    expect(run).toBeDefined();
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
    expect(yield* generators.runner(ProviderInstanceId.make("codex"))).toBeUndefined();

    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 }),
    );
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toMatch(/rejected the API key: Incorrect API key provided$/);
  }),
);

it.effect("a turned-off text generator fails instead of calling its API", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ enabled: false, label: "OpenRouter" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toBe("OpenRouter is off. Turn it on in Settings → Providers.");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("lists models once per config, following Anthropic pagination, until refreshed", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe("/v1/models");
      return parsed.searchParams.get("after_id") === "claude-b"
        ? Response.json({ data: [{ id: "claude-a" }], has_more: false })
        : Response.json({
            data: [{ id: "claude-b", display_name: "Claude B" }],
            has_more: true,
            last_id: "claude-b",
          });
    });
    const program = Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators;
      const settings = yield* ServerSettings.ServerSettingsService;
      const list = (refresh?: boolean) =>
        generators
          .listModels({ id: ID, ...(refresh ? { refresh } : {}) })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

      expect((yield* list()).models).toEqual([
        { id: "claude-a", name: "claude-a" },
        { id: "claude-b", name: "Claude B" },
      ]);
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(2);

      yield* list(true);
      expect(upstream).toHaveBeenCalledTimes(4);

      yield* settings.updateSettings({
        textGenerators: {
          [ID]: {
            kind: "anthropic",
            baseUrl: "https://api.test/v1",
            apiKey: "rotated",
            enabled: true,
          },
        },
      });
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(6);
    });
    yield* program.pipe(Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })));
  }),
);

it.effect("checks unsaved settings, keeping the saved key behind a redaction marker", () =>
  Effect.gen(function* () {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return String(url).endsWith("/chat/completions")
        ? Response.json({
            model: JSON.parse(String(init?.body)).model,
            choices: [{ finish_reason: "stop", message: { content: "OK" } }],
          })
        : Response.json({ data: [{ id: "model-a" }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "saved-key" })),
    );
    const list = (id: string, config: Partial<TextGeneratorConfig>) =>
      generators
        .listModels({
          id: ProviderInstanceId.make(id),
          config: {
            kind: "openaiCompatible",
            baseUrl: "https://new.test/v1",
            apiKey: "",
            enabled: true,
            ...config,
          },
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect((yield* list("draft", { apiKey: "typed-key" })).models).toEqual([
      { id: "model-a", name: "model-a" },
    ]);
    yield* list(ID, { apiKey: SECRET_REDACTED, baseUrl: "https://api.test/v1" });
    // The saved key goes only to the endpoint it was saved for.
    yield* list(ID, { apiKey: SECRET_REDACTED });
    expect(seen).toEqual([
      { url: "https://new.test/v1/models", auth: "Bearer typed-key" },
      { url: "https://api.test/v1/models", auth: "Bearer saved-key" },
      { url: "https://new.test/v1/models", auth: null },
    ]);

    // Listing alone proves nothing about the key on some APIs; a test asks the model itself.
    const tested = yield* generators
      .listModels({ id: ID, test: true, model: "chosen/model" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe("chosen/model");
    expect(seen.at(-1)).toEqual({
      url: "https://api.test/v1/chat/completions",
      auth: "Bearer saved-key",
    });

    // An allow-list names agent drivers only, so no unsaved config may reach an API either.
    const managed = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(
        layer(
          { apiKey: "saved-key" },
          {
            organization: "Example Corp",
            lockedSettings: [],
            limits: {
              providers: {
                allowedDrivers: [ProviderDriverKind.make("codex")],
                lockedInstanceFields: {},
              },
            },
          },
        ),
      ),
    );
    const requestsBefore = seen.length;
    const refused = yield* managed
      .listModels({
        id: ProviderInstanceId.make("draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://new.test/v1",
          apiKey: "k",
          enabled: true,
        },
        test: true,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
    expect(refused.detail).toContain("policy");
    expect(seen).toHaveLength(requestsBefore);
  }),
);

it.effect(
  "a channel-backed generator reaches the channel's endpoint with its key and headers",
  () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async (url, init) => {
        expect(String(url)).toBe("http://192.168.1.100:16487/v1/chat/completions");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer channel-key");
        expect(headers.get("x-team")).toBe("nas");
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: '{"title":"Fix login"}' } }],
        });
      });
      const generators = yield* TextGenerators.TextGenerators.pipe(
        Effect.provide(channelLayer({ headers: { "x-team": "nas" } })),
      );
      const run = yield* generators.runner(ID);
      expect(
        yield* run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).toEqual({ title: "Fix login" });
    }),
);

it.effect(
  "a channel's protocol picks the API shape, adding the version an Anthropic base lacks",
  () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async (url, init) => {
        expect(new URL(String(url)).pathname).toBe("/v1/messages");
        expect(new Headers(init?.headers).get("x-api-key")).toBe("channel-key");
        return Response.json({
          stop_reason: "end_turn",
          content: [{ type: "text", text: '{"title":"Fix login"}' }],
        });
      });
      const generators = yield* TextGenerators.TextGenerators.pipe(
        Effect.provide(
          channelLayer({ protocol: "anthropic", baseUrl: "http://192.168.1.100:16487" }),
        ),
      );
      const run = yield* generators.runner(ID);
      expect(
        yield* run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).toEqual({ title: "Fix login" });
    }),
);

it.effect("a channel only a coding agent can drive fails with a readable reason", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(channelLayer({ protocol: "openai-responses" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toContain("openai-responses");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect(
  "sends an OpenAI-compatible thinking level as reasoning_effort, and nothing for none",
  () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const upstream = vi.fn<typeof fetch>(async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: '{"title":"Fix login"}' } }],
        });
      });
      const generators = yield* TextGenerators.TextGenerators.pipe(
        Effect.provide(layer({ kind: "openaiCompatible", apiKey: "secret" })),
      );
      const run = yield* generators.runner(ID);
      const send = (value: string) =>
        run!(withThinking(value)).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

      yield* send("high");
      yield* send("none");
      // A level only another API shape takes must not reach this API.
      yield* send("max");
      expect(bodies[0]?.reasoning_effort).toBe("high");
      expect(bodies[1]).not.toHaveProperty("reasoning_effort");
      expect(bodies[2]).not.toHaveProperty("reasoning_effort");
    }),
);

it.effect("gives Anthropic a thinking budget with room for the reply above it", () =>
  Effect.gen(function* () {
    const bodies: Array<Record<string, unknown>> = [];
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        stop_reason: "end_turn",
        content: [{ type: "text", text: '{"title":"Fix login"}' }],
      });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })),
    );
    const run = yield* generators.runner(ID);
    const send = (value: string) =>
      run!(withThinking(value)).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    yield* send("medium");
    yield* send("none");
    expect(bodies[0]?.thinking).toEqual({ type: "enabled", budget_tokens: 8_192 });
    expect(bodies[0]?.max_tokens).toBe(16_384);
    expect(bodies[1]).not.toHaveProperty("thinking");
    expect(bodies[1]?.max_tokens).toBe(8_192);
  }),
);
