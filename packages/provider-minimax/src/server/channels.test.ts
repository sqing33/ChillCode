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
  minimaxChannelRowsStamp,
  minimaxDataDirPlan,
  prepareMiniMaxDataDir,
  shareMiniMaxStore,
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
          desktopDir: "/home/.minimax",
          stateDir: "/state",
          instanceId: "minimaxCode",
          hasChannelProviders: true,
          path,
        }),
      ).toEqual({
        dataDir: "/mine",
        copyDefaultConfig: false,
        shareStoreFrom: undefined,
      });
    }).pipe(Effect.provide(NodePath.layer)),
  );

  it.effect("gives channel models a T3-owned directory that shares the desktop store", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(
        minimaxDataDirPlan({
          homePath: "",
          desktopDir: "/home/.minimax",
          stateDir: "/state",
          instanceId: "minimaxCode",
          hasChannelProviders: true,
          path,
        }),
      ).toEqual({
        dataDir: path.join("/state", "minimax", "minimaxCode"),
        copyDefaultConfig: true,
        shareStoreFrom: "/home/.minimax",
      });
    }).pipe(Effect.provide(NodePath.layer)),
  );

  it.effect("leaves an instance without channels on the app-server default", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(
        minimaxDataDirPlan({
          homePath: "",
          desktopDir: "/home/.minimax",
          stateDir: "/state",
          instanceId: "minimaxCode",
          hasChannelProviders: false,
          path,
        }).dataDir,
      ).toBeUndefined();
    }).pipe(Effect.provide(NodePath.layer)),
  );
});

describe("shareMiniMaxStore", () => {
  const store = (root: string, path: Path.Path) => ({
    dataDir: path.join(root, "instance"),
    shareStoreFrom: path.join(root, "desktop"),
  });

  it.effect("links the store and copies the receipt that marks it migrated", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "minimax-share-" });
      const { dataDir, shareStoreFrom } = store(root, path);
      yield* fileSystem.makeDirectory(path.join(shareStoreFrom, "v2", "sqlite"), {
        recursive: true,
      });
      yield* fileSystem.makeDirectory(path.join(shareStoreFrom, "v2", "sessions"), {
        recursive: true,
      });
      yield* fileSystem.makeDirectory(path.join(shareStoreFrom, "v2", "migration"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(shareStoreFrom, "v2", "migration", "layout-receipt.json"),
        '{"schemaVersion":3}',
      );
      yield* fileSystem.makeDirectory(dataDir, { recursive: true });

      yield* shareMiniMaxStore({ dataDir, shareStoreFrom, fileSystem, path });

      for (const part of ["sqlite", "sessions"]) {
        expect(yield* fileSystem.readLink(path.join(dataDir, "v2", part))).toBe(
          path.join(shareStoreFrom, "v2", part),
        );
      }
      // `v2` itself stays a real directory: the app-server refuses a symlinked one.
      expect((yield* fileSystem.lstat(path.join(dataDir, "v2"))).type).toBe("Directory");
      expect(
        yield* fileSystem.readFileString(
          path.join(dataDir, "v2", "migration", "layout-receipt.json"),
        ),
      ).toBe('{"schemaVersion":3}');
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
  );

  it.effect("keeps a store it filled before sharing, and stays idempotent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "minimax-share-" });
      const { dataDir, shareStoreFrom } = store(root, path);
      yield* fileSystem.makeDirectory(path.join(shareStoreFrom, "v2", "sqlite"), {
        recursive: true,
      });
      yield* fileSystem.makeDirectory(path.join(dataDir, "v2", "sqlite"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(dataDir, "v2", "sqlite", "own.db"), "mine");

      yield* shareMiniMaxStore({ dataDir, shareStoreFrom, fileSystem, path });
      yield* shareMiniMaxStore({ dataDir, shareStoreFrom, fileSystem, path });

      expect(
        yield* fileSystem.readFileString(path.join(dataDir, "v2", "sqlite.pre-share", "own.db")),
      ).toBe("mine");
      expect(yield* fileSystem.readLink(path.join(dataDir, "v2", "sqlite"))).toBe(
        path.join(shareStoreFrom, "v2", "sqlite"),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
  );
});

describe("prepareMiniMaxDataDir", () => {
  const provider = (...modelIds: string[]): MiniMaxChannelProvider => ({
    channelId: ChannelId.make("nas"),
    providerId: "t3-nas",
    displayName: "NAS",
    api: "openai-completions",
    baseUrl: "http://nas.test/v1",
    apiKey: "sk-nas",
    headers: undefined,
    models: modelIds.map((modelId) => entry({ channelId: ChannelId.make("nas"), modelId })),
  });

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
      const channelProvider: MiniMaxChannelProvider = {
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
        providers: [channelProvider],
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

  it.effect("keeps what the app-server wrote, and stamps the channel rows", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "minimax-channels-" });
      const source = path.join(root, "desktop-config.yaml");
      const dataDir = path.join(root, "instance");
      yield* fileSystem.makeDirectory(root, { recursive: true });
      yield* fileSystem.writeFileString(source, "region: desktop\n");
      const configPath = path.join(dataDir, "config.yaml");

      const first = yield* prepareMiniMaxDataDir({
        dataDir,
        copyFrom: source,
        providers: [provider("glm-5.3")],
        fileSystem,
        path,
      });
      // The app-server derives its own fields into the file it runs from; a
      // later preparation must not copy the desktop config over them.
      yield* fileSystem.writeFileString(
        configPath,
        (yield* fileSystem.readFileString(configPath)).replace(
          "region: desktop",
          "region: resolved",
        ),
      );
      const same = yield* prepareMiniMaxDataDir({
        dataDir,
        copyFrom: source,
        providers: [provider("glm-5.3")],
        fileSystem,
        path,
      });
      expect(same.stamp).toBe(first.stamp);
      expect(yield* fileSystem.readFileString(configPath)).toContain("region: resolved");

      const changed = yield* prepareMiniMaxDataDir({
        dataDir,
        copyFrom: source,
        providers: [provider("glm-5.3", "MiniMax-M4")],
        fileSystem,
        path,
      });
      expect(changed.stamp).not.toBe(first.stamp);
      const custom = (
        parseYaml(yield* fileSystem.readFileString(configPath)) as Record<string, unknown>
      )["custom_provider"] as Record<string, { models: Record<string, unknown> }>;
      expect(Object.keys(custom["t3-nas"]?.models ?? {}).sort()).toEqual(["MiniMax-M4", "glm-5.3"]);
      // Still the app-server's own file, not a fresh copy of the desktop one.
      expect(yield* fileSystem.readFileString(configPath)).toContain("region: resolved");
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
  );

  it("stamps only the provider rows T3 owns", () => {
    const config = {
      custom_provider: {
        mine: { name: "mine", models: { a: {} } },
        "t3-nas": { name: "NAS", models: { b: {} } },
      },
    };
    const stamp = minimaxChannelRowsStamp(config);
    // A provider the user added in the desktop app is not a channel row, so it
    // must not read as a row the running app-server is missing.
    expect(
      minimaxChannelRowsStamp({ custom_provider: { ...config.custom_provider, added: {} } }),
    ).toBe(stamp);
    expect(
      minimaxChannelRowsStamp({
        custom_provider: { ...config.custom_provider, "t3-nas": { models: { b: {}, c: {} } } },
      }),
    ).not.toBe(stamp);
  });
});
