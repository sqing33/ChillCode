import { expect, it } from "@effect/vitest";
import { ChannelId, type Channel, type ChannelModelEntry } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  piChannelApi,
  piChannelModels,
  piChannelProviderId,
  piChannelProviders,
  piChannelRoute,
} from "./channels.ts";

const NAS_CHANNEL_ID = ChannelId.make("nas");

const channel = (overrides: Partial<Channel> = {}): Channel => ({
  id: NAS_CHANNEL_ID,
  displayName: "nas",
  protocol: "openai-chat",
  baseUrl: "https://example.test/v1",
  apiKey: "sk-test",
  enabled: true,
  ...overrides,
});

const entry = (overrides: Partial<ChannelModelEntry> = {}): ChannelModelEntry => ({
  channelId: NAS_CHANNEL_ID,
  modelId: "fast-model",
  slug: "fast-model@nas",
  thinkingLevels: ["none", "low", "medium", "high"],
  ...overrides,
});

const providers = (
  channels: Readonly<Record<string, Channel>>,
  entries: ReadonlyArray<ChannelModelEntry>,
) => piChannelProviders({ channels, entries, secrets: undefined });

it.effect("materializes a channel as a provider the runtime can register", () =>
  Effect.gen(function* () {
    const result = yield* providers({ nas: channel() }, [entry()]);
    expect(result).toEqual([
      {
        providerId: "t3-nas",
        name: "nas",
        api: "openai-completions",
        baseUrl: "https://example.test/v1",
        apiKey: "sk-test",
        headers: undefined,
        models: [
          {
            id: "fast-model",
            name: "fast-model",
            contextWindow: undefined,
            maxOutputTokens: undefined,
            thinkingLevels: ["none", "low", "medium", "high"],
          },
        ],
      },
    ]);
  }),
);

it.effect("leaves out a channel the runtime cannot serve", () =>
  Effect.gen(function* () {
    const result = yield* providers({ nas: channel({ protocol: "gemini-native" }) }, [entry()]);
    expect(result).toEqual([]);
  }),
);

it.effect("gives the Anthropic client the host and the OpenAI clients the version", () =>
  Effect.gen(function* () {
    expect(piChannelApi("anthropic")).toBe("anthropic-messages");
    expect(piChannelApi("openai-chat")).toBe("openai-completions");
    expect(piChannelApi("openai-responses")).toBe("openai-responses");
    expect(piChannelApi("gemini-native")).toBeUndefined();

    const anthropic = yield* providers(
      { nas: channel({ protocol: "anthropic", baseUrl: "https://example.test" }) },
      [entry()],
    );
    const openai = yield* providers({ nas: channel({ baseUrl: "https://example.test" }) }, [
      entry(),
    ]);
    expect(anthropic[0]?.baseUrl).toBe("https://example.test");
    expect(openai[0]?.baseUrl).toBe("https://example.test/v1");
  }),
);

it("routes a channel model to the provider it registered", () => {
  expect(piChannelRoute("fast-model@nas", [entry()])).toEqual({
    provider: piChannelProviderId("nas"),
    modelId: "fast-model",
  });
  expect(piChannelRoute("fast-model@other", [entry()])).toBeUndefined();
  expect(piChannelRoute("nas/fast-model", [entry()])).toBeUndefined();
});

it("offers a channel model in Pi's own thinking vocabulary", () => {
  const [model] = piChannelModels([entry({ thinkingLevels: ["none", "low", "high"] })]);
  expect(model?.slug).toBe("fast-model@nas");
  expect(model?.channelId).toBe("nas");
  const descriptor = model?.capabilities?.optionDescriptors?.[0];
  expect(descriptor?.id).toBe("thinking");
  expect(
    descriptor?.type === "select" ? descriptor.options.map((option) => option.id) : undefined,
  ).toEqual(["off", "low", "high"]);
});
