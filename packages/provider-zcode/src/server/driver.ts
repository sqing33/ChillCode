// User-wide ~/.zcode state makes continuation identity use default instance grouping.
import { TextGenerationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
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

import { zcodeDataBaseDir, ZCodeSettings } from "../settings.ts";
import { makeZCodeAdapterV2Driver, type ZCodeAdapterV2DriverEnv } from "./adapter.ts";
import {
  buildInitialZCodeProviderSnapshot,
  checkZCodeProviderStatus,
  ZCODE_DRIVER_KIND,
} from "./status.ts";

const decodeZCodeSettings = Schema.decodeSync(ZCodeSettings);

// ZCode ships inside its desktop app, so T3 offers no one-click update.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: ZCODE_DRIVER_KIND,
  packageName: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "ZCode does not provide application text generation yet.",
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

export type ZCodeDriverEnv =
  | ZCodeAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner;

export const ZCodeDriver: ProviderDriver<ZCodeSettings, ZCodeDriverEnv> = {
  driverKind: ZCODE_DRIVER_KIND,
  metadata: {
    displayName: "ZCode",
    supportsMultipleInstances: true,
  },
  configSchema: ZCodeSettings,
  defaultConfig: (): ZCodeSettings => decodeZCodeSettings({}),
  create: Effect.fn("ZCodeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* ProviderHost.ProviderHost;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: ZCODE_DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: ZCODE_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
      homePath: expandHomePath(config.homePath, homeDirectory),
    } satisfies ZCodeSettings;
    // The data directory is an environment concern the CLI reads, not a launch arg.
    const dataBaseDir = zcodeDataBaseDir(effectiveConfig.homePath);
    const launchEnv =
      dataBaseDir.length === 0 ? processEnv : { ...processEnv, ZCODE_DATA_BASE_DIR: dataBaseDir };

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig, instanceId);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<ZCodeSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialZCodeProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkZCodeProviderStatus(effectiveConfig, launchEnv).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: ZCODE_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the ZCode provider snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeZCodeAdapterV2Driver()
      .create({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: effectiveConfig,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: ZCODE_DRIVER_KIND,
              instanceId,
              detail: "Failed to build the ZCode orchestration adapter.",
              cause,
            }),
        ),
      );

    return {
      instanceId,
      driverKind: ZCODE_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
      ...(host === undefined ? {} : {}),
    } satisfies ProviderInstance;
  }),
};
