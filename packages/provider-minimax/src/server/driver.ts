// User-wide ~/.minimax state makes continuation identity use default instance grouping.
import { type ChannelModelEntry, TextGenerationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import { MiniMaxSettings } from "../settings.ts";
import { makeMiniMaxAdapterV2, type MiniMaxAdapterV2DriverEnv } from "./adapter.ts";
import {
  MiniMaxChannelSetupError,
  minimaxChannelProviders,
  minimaxDataDirPlan,
  prepareMiniMaxDataDir,
} from "./channels.ts";
import { minimaxDesktopSupportDir, readMiniMaxAuthContext } from "./auth.ts";
import {
  buildInitialMiniMaxProviderSnapshot,
  checkMiniMaxProviderStatus,
  MINIMAX_DRIVER_KIND,
} from "./status.ts";

const decodeMiniMaxSettings = Schema.decodeSync(MiniMaxSettings);

// `mcode update` owns its own installer, so T3 offers no one-click update.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: MINIMAX_DRIVER_KIND,
  packageName: "@minimax-ai/code",
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "MiniMax Code does not provide application text generation yet.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type MiniMaxDriverEnv =
  | MiniMaxAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path;

export const MiniMaxDriver: ProviderDriver<MiniMaxSettings, MiniMaxDriverEnv> = {
  driverKind: MINIMAX_DRIVER_KIND,
  metadata: {
    displayName: "MiniMax Code",
    supportsMultipleInstances: true,
  },
  configSchema: MiniMaxSettings,
  defaultConfig: (): MiniMaxSettings => decodeMiniMaxSettings({}),
  create: Effect.fn("MiniMaxDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* ProviderHost.ProviderHost;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Optional so a host that builds the registry without the secret layer
    // still starts; a channel that names a secret then runs without its key.
    const secrets = Option.getOrUndefined(
      yield* Effect.serviceOption(SecretResolver.SecretResolver),
    );
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: MINIMAX_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: MINIMAX_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
      homePath: expandHomePath(config.homePath, homeDirectory),
    } satisfies MiniMaxSettings;
    // The data directory is an environment concern the CLI reads, not a launch arg.
    const launchEnv =
      effectiveConfig.homePath.length === 0
        ? processEnv
        : { ...processEnv, MINIMAX_DATA_DIR: effectiveConfig.homePath };

    /** The instance's channel rows, read live so a turn routes a new row correctly. */
    const resolveChannelModels = () =>
      host.settings.get.pipe(
        Effect.map((settings) => settings.channelModels[instanceId] ?? []),
        Effect.orElseSucceed((): ReadonlyArray<ChannelModelEntry> => []),
      );

    /**
     * A channel model only exists for the app-server once it is written into
     * the data directory that process reads. A custom home is the user's own
     * directory; without one, channels get a directory T3 owns, seeded from the
     * desktop config so native models keep working there too.
     */
    const prepareLaunch = Effect.fn("MiniMaxDriver.prepareLaunch")(function* () {
      const serverSettings = yield* host.settings.get.pipe(Effect.orElseSucceed(() => undefined));
      const providers = yield* minimaxChannelProviders({
        channels: serverSettings?.channels ?? {},
        entries: serverSettings?.channelModels[instanceId] ?? [],
        secrets,
      });
      const plan = minimaxDataDirPlan({
        homePath: effectiveConfig.homePath,
        desktopDir: path.join(homeDirectory, ".minimax"),
        stateDir: host.paths.stateDir,
        instanceId,
        hasChannelProviders: providers.length > 0,
        path,
      });
      if (plan.dataDir === undefined || providers.length === 0) {
        return { dataDir: plan.dataDir, stamp: undefined };
      }
      const copyFrom = plan.copyDefaultConfig
        ? path.join(homeDirectory, ".minimax", "config.yaml")
        : undefined;
      const prepared = yield* prepareMiniMaxDataDir({
        dataDir: plan.dataDir,
        copyFrom,
        shareStoreFrom: plan.shareStoreFrom,
        providers,
        fileSystem,
        path,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new MiniMaxChannelSetupError({
              detail: `Could not write the MiniMax channel providers to ${plan.dataDir}.`,
              cause,
            }),
        ),
      );
      return { dataDir: plan.dataDir, stamp: prepared.stamp };
    });

    /**
     * The desktop app's credential, handed to an app-server that runs from a
     * directory of ours. That directory holds no credential of its own, and
     * the app-server files one under a key derived from the directory it runs
     * from, so it would otherwise call MiniMax's own models as signed out.
     */
    const resolveAuthContext = Effect.fn("MiniMaxDriver.resolveAuthContext")(function* () {
      if (effectiveConfig.homePath.length > 0) return undefined;
      const platform = yield* HostProcess.Platform;
      return yield* readMiniMaxAuthContext({
        desktopDir: path.join(homeDirectory, ".minimax"),
        desktopSupportDir: minimaxDesktopSupportDir(homeDirectory, platform, processEnv),
        region: effectiveConfig.region === "global" ? "en" : "cn",
        fileSystem,
        path,
      });
    });

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig, instanceId);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<MiniMaxSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialMiniMaxProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: Effect.gen(function* () {
        const launch = yield* prepareLaunch().pipe(
          Effect.catch((cause) =>
            Effect.logWarning("minimax.channel-setup-failed", { cause }).pipe(
              Effect.as({ dataDir: undefined }),
            ),
          ),
        );
        return yield* checkMiniMaxProviderStatus(effectiveConfig, launchEnv, {
          ...launch,
          channelModels: yield* resolveChannelModels(),
        });
      }).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: MINIMAX_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the MiniMax Code provider snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeMiniMaxAdapterV2({
      instanceId,
      settings: { ...effectiveConfig, enabled },
      environment: launchEnv,
      prepareLaunch,
      resolveChannelModels,
      resolveAuthContext,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: MINIMAX_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the MiniMax Code orchestration adapter.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: MINIMAX_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
