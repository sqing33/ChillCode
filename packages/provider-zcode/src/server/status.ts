// ZCode provider snapshot. The probe stays passive: it runs `zcode --version`
// and never starts the app-server, which would materialize a session.
import {
  type ModelCapabilities,
  type ServerProviderModel,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";

import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  type ProviderProbeResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import type { ZCodeSettings } from "../settings.ts";

export const ZCODE_DRIVER_KIND = ProviderDriverKind.make("zcode");
/** ZCode's own sentinel for "whatever the account defaults to". */
export const ZCODE_DEFAULT_MODEL_SLUG = "default";
const ZCODE_PRESENTATION = {
  displayName: "ZCode",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

/** ZCode reports its catalog per session, so the snapshot lists the sentinel alone. */
export const zcodeModels = (settings: ZCodeSettings): ReadonlyArray<ServerProviderModel> =>
  providerModelsFromSettings(
    [
      {
        slug: ZCODE_DEFAULT_MODEL_SLUG,
        name: "Default",
        isCustom: false,
        isDefault: true,
        capabilities: EMPTY_CAPABILITIES,
      },
    ],
    settings.customModels,
    EMPTY_CAPABILITIES,
  );

const snapshot = (
  settings: ZCodeSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
): ServerProviderDraft =>
  buildServerProvider({
    driver: ZCODE_DRIVER_KIND,
    presentation: ZCODE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    probe,
    models: zcodeModels(settings),
  });

export const buildInitialZCodeProviderSnapshot = (settings: ZCodeSettings) =>
  DateTime.now.pipe(
    Effect.map((now) =>
      snapshot(settings, DateTime.formatIso(now), {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "ZCode has not been checked yet.",
      }),
    ),
  );

export const checkZCodeProviderStatus = Effect.fn("checkZCodeProviderStatus")(function* (
  settings: ZCodeSettings,
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "ZCode is disabled in T3 Code settings.",
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], {
    env: probeEnvironment,
  });
  const version = yield* spawnAndCollect(
    settings.binaryPath,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: probeEnvironment,
      stdin: "ignore",
    }),
  ).pipe(Effect.result);

  if (Result.isFailure(version)) {
    const missing = isCommandMissingCause(version.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "ZCode is not installed or not on PATH."
        : "Failed to run `zcode --version`.",
    });
  }

  return snapshot(settings, checkedAt, {
    installed: true,
    version: parseCliVersionResult(version.success),
    status: "ready",
    auth: { status: "authenticated" },
  });
});
