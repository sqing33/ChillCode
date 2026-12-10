import {
  ChannelId,
  type Channel,
  type ChannelModelEntry,
  ProviderDriverKind,
  channelModelSlug,
  parseChannelModelSlug,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  channelCodexConfig,
  channelEnvironment,
  channelKeyField,
  channelRequestHeaders,
  driverInjectsChannelEnvironment,
  driverSupportsChannel,
  resolveChannelBinding,
} from "./channel.ts";

const channel = (overrides: Partial<Channel> = {}): Channel => ({
  id: ChannelId.make("nas"),
  displayName: "NAS",
  protocol: "openai-chat",
  baseUrl: "https://nas.test/v1",
  apiKey: "sk-nas",
  enabled: true,
  ...overrides,
});

describe("channel model slugs", () => {
  it("keeps the same model id from two channels apart", () => {
    const nas = channelModelSlug("glm-5.3", "nas");
    const openrouter = channelModelSlug("glm-5.3", "openrouter");
    expect(nas).not.toBe(openrouter);
    expect(parseChannelModelSlug(nas)).toEqual({
      modelId: "glm-5.3",
      channelId: ChannelId.make("nas"),
    });
  });

  it("splits on the last @ so a model id may contain one", () => {
    expect(parseChannelModelSlug("vendor@model@nas")).toEqual({
      modelId: "vendor@model",
      channelId: ChannelId.make("nas"),
    });
    expect(parseChannelModelSlug("glm-5.3")).toBeUndefined();
    expect(parseChannelModelSlug("@nas")).toBeUndefined();
    expect(parseChannelModelSlug("glm-5.3@")).toBeUndefined();
  });

  it("reads a channel id the contract rejects as no binding", () => {
    expect(parseChannelModelSlug("glm-5.3@nas.home")).toBeUndefined();
    expect(parseChannelModelSlug("glm-5.3@9nas")).toBeUndefined();
  });
});

describe("driverSupportsChannel", () => {
  it("accepts the drivers that can run a channel model", () => {
    expect(driverSupportsChannel(ProviderDriverKind.make("claudeAgent"))).toBe(true);
    expect(driverSupportsChannel(ProviderDriverKind.make("codex"))).toBe(true);
    expect(driverSupportsChannel(ProviderDriverKind.make("minimaxCode"))).toBe(true);
    // Pi and omp register a channel as a provider of their own process.
    expect(driverSupportsChannel(ProviderDriverKind.make("pi"))).toBe(true);
  });

  it("rejects a driver whose endpoint comes from its own config", () => {
    expect(driverSupportsChannel(ProviderDriverKind.make("cursor"))).toBe(false);
  });
});

describe("driverInjectsChannelEnvironment", () => {
  it("keeps MiniMax out of env injection; it prepares a data directory instead", () => {
    expect(driverInjectsChannelEnvironment(ProviderDriverKind.make("claudeAgent"))).toBe(true);
    expect(driverInjectsChannelEnvironment(ProviderDriverKind.make("codex"))).toBe(true);
    expect(driverInjectsChannelEnvironment(ProviderDriverKind.make("minimaxCode"))).toBe(false);
  });
});

describe("resolveChannelBinding", () => {
  const channels = { nas: channel(), off: channel({ id: ChannelId.make("off"), enabled: false }) };

  it("injects the channel env and the model's limits", () => {
    const resolved = resolveChannelBinding({
      channels,
      modelChannelId: ChannelId.make("nas"),
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
    });
    expect(resolved.channelEnvironment).toEqual({
      OPENAI_BASE_URL: "https://nas.test/v1",
      OPENAI_API_KEY: "sk-nas",
    });
    expect(resolved.modelLimits).toEqual({ contextWindow: 200_000, maxOutputTokens: 32_000 });
  });

  it("keeps the instance's own endpoint for a missing or disabled channel", () => {
    for (const modelChannelId of [ChannelId.make("off"), ChannelId.make("gone")]) {
      expect(
        resolveChannelBinding({
          channels,
          modelChannelId,
          contextWindow: undefined,
          maxOutputTokens: undefined,
        }).channelEnvironment,
      ).toBeUndefined();
    }
  });

  it("writes no key for an unresolved secret reference", () => {
    const environment = channelEnvironment(
      channel({ apiKey: { provider: "personal", reference: "op://Private/NAS/key" } as never }),
    );
    expect(environment).toEqual({ OPENAI_BASE_URL: "https://nas.test/v1" });
  });

  it("uses the protocol's default key field unless the channel names one", () => {
    expect(channelKeyField("anthropic", undefined)).toBe("ANTHROPIC_AUTH_TOKEN");
    expect(channelKeyField("gemini-native", "  ")).toBe("GEMINI_API_KEY");
    expect(channelKeyField("openai-chat", "CUSTOM_KEY")).toBe("CUSTOM_KEY");
  });

  it("carries an anthropic channel's headers as ANTHROPIC_CUSTOM_HEADERS", () => {
    const environment = channelEnvironment(
      channel({ protocol: "anthropic", headers: { "x-tenant": "acme" } }),
    );
    expect(environment.ANTHROPIC_CUSTOM_HEADERS).toBe("x-tenant: acme");
  });

  it("injects no header variable for a driver that reads none", () => {
    expect(channelEnvironment(channel({ headers: { "x-tenant": "acme" } }))).toEqual({
      OPENAI_BASE_URL: "https://nas.test/v1",
      OPENAI_API_KEY: "sk-nas",
    });
  });
});

describe("channelRequestHeaders", () => {
  it("sends an Anthropic API key as x-api-key with the API version", () => {
    expect(
      channelRequestHeaders(
        channel({ protocol: "anthropic", apiKeyField: "ANTHROPIC_API_KEY" }),
        "sk-nas",
      ),
    ).toEqual({ "x-api-key": "sk-nas", "anthropic-version": "2023-06-01" });
  });

  it("sends an Anthropic auth token as a bearer token", () => {
    expect(
      channelRequestHeaders(
        channel({ protocol: "anthropic", apiKeyField: "ANTHROPIC_AUTH_TOKEN" }),
        "sk-admin",
      ),
    ).toEqual({ Authorization: "Bearer sk-admin", "anthropic-version": "2023-06-01" });
  });

  it("keeps other headers and replaces a matching header without regard to case", () => {
    expect(
      channelRequestHeaders(
        channel({
          protocol: "anthropic",
          apiKeyField: "ANTHROPIC_AUTH_TOKEN",
          headers: { authorization: "old", "x-tenant": "acme" },
        }),
        "sk-admin",
      ),
    ).toEqual({
      authorization: "Bearer sk-admin",
      "x-tenant": "acme",
      "anthropic-version": "2023-06-01",
    });
  });

  it("sends OpenAI keys as bearer tokens and Gemini keys in their header", () => {
    expect(channelRequestHeaders(channel(), "sk-openai")).toEqual({
      Authorization: "Bearer sk-openai",
    });
    expect(channelRequestHeaders(channel({ protocol: "gemini-native" }), "sk-gemini")).toEqual({
      "x-goog-api-key": "sk-gemini",
    });
  });
});

describe("channelCodexConfig", () => {
  it("carries the endpoint and credential as per-thread provider config", () => {
    const config = channelCodexConfig(channel({ headers: { "x-tenant": "acme" } }), {
      apiKey: "sk-nas",
    });
    expect(config.modelProvider).toBe("t3_channel");
    expect(config.threadConfig.model_provider).toBe("t3_channel");
    expect(config.threadConfig["model_providers.t3_channel"]).toEqual({
      name: "NAS",
      base_url: "https://nas.test/v1",
      wire_api: "responses",
      requires_openai_auth: false,
      supports_websockets: false,
      http_headers: { "x-tenant": "acme", Authorization: "Bearer sk-nas" },
    });
  });

  it("omits the credential header when settings hold no literal key", () => {
    const config = channelCodexConfig(channel(), { apiKey: undefined });
    const provider = config.threadConfig["model_providers.t3_channel"] as Record<string, unknown>;
    expect(provider).not.toHaveProperty("http_headers");
  });

  it("uses the channel's key field for an Anthropic endpoint", () => {
    const config = channelCodexConfig(
      channel({ protocol: "anthropic", apiKeyField: "ANTHROPIC_API_KEY" }),
      { apiKey: "sk-nas" },
    );
    expect(config.threadConfig["model_providers.t3_channel"]).toMatchObject({
      http_headers: { "x-api-key": "sk-nas", "anthropic-version": "2023-06-01" },
    });
  });

  it("keeps the channel key out of Codex when a translation proxy owns it", () => {
    const config = channelCodexConfig(
      channel({ protocol: "anthropic", apiKeyField: "ANTHROPIC_API_KEY" }),
      { apiKey: "sk-nas", baseUrl: "http://127.0.0.1:1234/v1" },
    );
    expect(config.threadConfig["model_providers.t3_channel"]).toEqual({
      name: "NAS",
      base_url: "http://127.0.0.1:1234/v1",
      wire_api: "responses",
      requires_openai_auth: false,
      supports_websockets: false,
    });
  });
});

describe("ChannelModelEntry identity", () => {
  it("binds a row to its channel through the slug", () => {
    const entry: ChannelModelEntry = {
      channelId: ChannelId.make("nas"),
      modelId: "glm-5.3",
      slug: channelModelSlug("glm-5.3", "nas"),
    };
    expect(parseChannelModelSlug(entry.slug)?.channelId).toBe(entry.channelId);
  });
});
