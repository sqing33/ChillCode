import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  ChannelId,
  SecretProviderId,
  type Channel,
  type ChannelModelEntry,
} from "@t3tools/contracts";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { parse as parseYaml } from "yaml";

import {
  minimaxChannelApi,
  minimaxChannelProviderId,
  minimaxChannelProviders,
  minimaxChannelRoute,
  minimaxDataDirPlan,
  prepareMiniMaxDataDir,
  withMiniMaxChannelProviders,
  type MiniMaxChannelProvider,
} from "./channels.ts";

const channel = (overrides: Partial<Channel> & Pick<Channel, "id">): Channel => ({
  displayName: overrides.id,
  protocol: "openai-chat",
  baseUrl: "http://nas.test/v1",
  apiKey: "sk-nas",
  enabled: true,
  ...overrides,
});

const entry = (
  overrides: Partial<ChannelModelEntry> & Pick<ChannelModelEntry, "channelId" | "modelId">,
): ChannelModelEntry => ({
  slug: `${overrides.modelId}@${overrides.channelId}`,
  ...overrides,
});

const secrets = (
  values: Readonly<Record<string, string | undefined>> = {},
): SecretResolver.SecretResolver["Service"] => ({
  read: (references) => Effect.succeed(references.map((reference) => values[reference.reference])),
  invalidate: () => Effect.void,
  label: (provider) => Effect.succeed(provider),
});

describe("minimaxChannelApi", () => {
  it("maps the protocols the app-server speaks and rejects the rest", () => {
    expect(minimaxChannelApi("anthropic")).toBe("anthropic-messages");
    expect(minimaxChannelApi("openai-chat")).toBe("openai-completions");
    expect(minimaxChannelApi("openai-responses")).toBe("openai-responses");
    expect(minimaxChannelApi("gemini-native")).toBeUndefined();
  });
});

describe("minimaxChannelProviders", () => {
  const nas = ChannelId.make("nas");
  const off = ChannelId.make("off");
  const gem = ChannelId.make("gem");
  const vault = ChannelId.make("vault");

  it.effect("keeps only enabled, supported channels and maps their models", () =>
    Effect.gen(function* () {
      const providers = yield* minimaxChannelProviders({
        channels: {
          nas: channel({ id: nas, displayName: "NAS", headers: { "x-tenant": "acme" } }),
          off: channel({ id: off, enabled: false }),
          gem: channel({ id: gem, protocol: "gemini-native" }),
          vault: channel({
            id: vault,
            protocol: "anthropic",
            apiKey: { provider: SecretProviderId.make("1password"), reference: "op://vault/key" },
          }),
        },
        entries: [
          entry({
            channelId: nas,
            modelId: "glm-5.3",
            name: "GLM",
            contextWindow: 128_000,
            maxOutputTokens: 8_000,
            thinkingLevels: ["low", "none", "high"],
          }),
          entry({ channelId: nas, modelId: "glm-5.3" }),
          entry({ channelId: off, modelId: "hidden" }),
          entry({ channelId: gem, modelId: "gemini" }),
          entry({ channelId: vault, modelId: "claude" }),
        ],
        secrets: secrets({ "op://vault/key": "sk-vault" }),
      });

      expect(providers.map((provider) => provider.providerId)).toEqual(["t3-nas", "t3-vault"]);
      const [nasProvider, vaultProvider] = providers;
      expect(nasProvider).toMatchObject({
        api: "openai-completions",
        displayName: "NAS",
        baseUrl: "http://nas.test/v1",
        apiKey: "sk-nas",
        headers: { "x-tenant": "acme" },
      });
      expect(nasProvider?.models).toHaveLength(1);
      expect(nasProvider?.models[0]).toMatchObject({
        modelId: "glm-5.3",
        name: "GLM",
        contextWindow: 128_000,
        maxOutputTokens: 8_000,
      });
      expect(vaultProvider).toMatchObject({ api: "anthropic-messages", apiKey: "sk-vault" });
    }),
  );

  it.effect("writes an empty key when a secret cannot be read", () =>
    Effect.gen(function* () {
      const providers = yield* minimaxChannelProviders({
        channels: {
          vault: channel({
            id: vault,
            apiKey: { provider: SecretProviderId.make("1password"), reference: "op://vault/key" },
          }),
        },
        entries: [entry({ channelId: vault, modelId: "claude" })],
        secrets: secrets(),
      });
      expect(providers[0]?.apiKey).toBe("");
    }),
  );
});

describe("minimaxChannelRoute", () => {
  const entries = [entry({ channelId: ChannelId.make("nas33"), modelId: "glm-5.3" })];

  it("names the injected provider for a bound channel row", () => {
    expect(minimaxChannelRoute("glm-5.3@nas33", entries)).toEqual({
      provider_id: "custom_provider:t3-nas33",
      model_id: "glm-5.3",
    });
  });

  it("leaves a model no channel bound to MiniMax's own slug grammar", () => {
    expect(minimaxChannelRoute("glm-5.3@minimax", entries)).toBeUndefined();
    expect(minimaxChannelRoute("glm-5.3:thinking@custom_provider:nas", entries)).toBeUndefined();
    expect(minimaxChannelRoute("glm-5.4@nas33", entries)).toBeUndefined();
  });
});

describe("minimaxChannelProviderId", () => {
  it("keeps the id a plain slug the model picker can carry", () => {
    expect(minimaxChannelProviderId("nas")).toBe("t3-nas");
  });
});

describe("withMiniMaxChannelProviders", () => {
  const provider: MiniMaxChannelProvider = {
    channelId: ChannelId.make("nas"),
    providerId: "t3-nas",
    displayName: "NAS",
    api: "openai-completions",
    baseUrl: "http://nas.test/v1",
    apiKey: "sk-nas",
    headers: undefined,
    models: [
      entry({
        channelId: ChannelId.make("nas"),
        modelId: "glm-5.3",
        name: "GLM",
        contextWindow: 128_000,
        maxOutputTokens: 8_000,
        thinkingLevels: ["low", "none"],
      }),
    ],
  };

  it("keeps the desktop config, replaces earlier channel rows, and adds the new ones", () => {
    const config = withMiniMaxChannelProviders(
      {
        defaultModel: "minimax/MiniMax-M4",
        custom_provider: {
          "t3-old": { name: "old" },
          mine: { name: "mine" },
        },
      },
      [provider],
    );

    const custom = config["custom_provider"] as Record<string, unknown>;
    expect(Object.keys(custom).sort()).toEqual(["mine", "t3-nas"]);
    expect(custom["mine"]).toEqual({ name: "mine" });
    expect(config["defaultModel"]).toBe("minimax/MiniMax-M4");
    expect(custom["t3-nas"]).toMatchObject({
      name: "NAS",
      api: "openai-completions",
      options: {
        baseURL: "http://nas.test/v1",
        apiKey: "sk-nas",
        authMode: "api-key",
      },
      models: {
        "glm-5.3": {
          name: "GLM",
          enabled: true,
          limit: { context: 128_000, output: 8_000 },
          reasoning: true,
          thinking: { effortOptions: ["low"] },
        },
      },
    });
  });
});

describe("minimaxDataDirPlan", () => {
  it.effect("uses a custom home as the user set it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(
        minimaxDataDirPlan({
          homePath: "/mine",
          stateDir: "/state",
          instanceId: "minimaxCode",
          hasChannelProviders: true,
          path,
        }),
      ).toEqual({ dataDir: "/mine", copyDefaultConfig: false });
    }).pipe(Effect.provide(NodePath.layer)),
  );

  it.effect("gives channel models a T3-owned directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(
        minimaxDataDirPlan({
          homePath: "",
          stateDir: "/state",
          instanceId: "minimaxCode",
          hasChannelProviders: true,
          path,
        }),
      ).toEqual({
        dataDir: path.join("/state", "minimax", "minimaxCode"),
        copyDefaultConfig: true,
      });
    }).pipe(Effect.provide(NodePath.layer)),
  );

  it.effect("leaves an instance without channels on the app-server default", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(
        minimaxDataDirPlan({
          homePath: "",
          stateDir: "/state",
          instanceId: "minimaxCode",
          hasChannelProviders: false,
          path,
        }).dataDir,
      ).toBeUndefined();
    }).pipe(Effect.provide(NodePath.layer)),
  );
});

describe("prepareMiniMaxDataDir", () => {
  it.effect("copies the desktop config, keeps it, and injects the channels", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "minimax-channels-" });
      const source = path.join(root, "desktop-config.yaml");
      const dataDir = path.join(root, "instance");
      yield* fileSystem.makeDirectory(root, { recursive: true });
      yield* fileSystem.writeFileString(
        source,
        "defaultModel: minimax/MiniMax-M4\ncustom_provider:\n  mine:\n    name: mine\n",
      );
      const provider: MiniMaxChannelProvider = {
        channelId: ChannelId.make("nas"),
        providerId: "t3-nas",
        displayName: "NAS",
        api: "openai-completions",
        baseUrl: "http://nas.test/v1",
        apiKey: "sk-nas",
        headers: undefined,
        models: [entry({ channelId: ChannelId.make("nas"), modelId: "glm-5.3" })],
      };

      yield* prepareMiniMaxDataDir({
        dataDir,
        copyFrom: source,
        shareAuthFrom: undefined,
        providers: [provider],
        fileSystem,
        path,
      });

      const written = parseYaml(
        yield* fileSystem.readFileString(path.join(dataDir, "config.yaml")),
      ) as Record<string, unknown>;
      expect(written["defaultModel"]).toBe("minimax/MiniMax-M4");
      const custom = written["custom_provider"] as Record<string, unknown>;
      expect(Object.keys(custom).sort()).toEqual(["mine", "t3-nas"]);
      // The source is only read, never written.
      expect(yield* fileSystem.readFileString(source)).toContain("mine");
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
  );

  // The app-server signs in from the directory it runs with, so a T3-owned one
  // shares the desktop store instead of starting every send with a 503.
  it.effect("links the desktop auth store into the directory it owns", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "minimax-auth-" });
      const source = path.join(root, "desktop-config.yaml");
      const authFrom = path.join(root, "desktop-auth");
      const dataDir = path.join(root, "instance");
      yield* fileSystem.makeDirectory(authFrom, { recursive: true });
      yield* fileSystem.writeFileString(source, "custom_provider:\n  mine:\n    name: mine\n");

      yield* prepareMiniMaxDataDir({
        dataDir,
        copyFrom: source,
        shareAuthFrom: authFrom,
        providers: [],
        fileSystem,
        path,
      });

      const linked = yield* fileSystem.readLink(path.join(dataDir, "auth"));
      expect(path.resolve(dataDir, linked)).toBe(authFrom);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
  );
});
